// Shared GitHub Releases Atom target parsing and official Release API helpers.
import type { ManualRunAbortCause, SourceTime } from "@binny/contracts";
import { z } from "zod";

import {
  defaultSourceRequestTimeoutMs,
  fetchSourceResponse,
  readFailureDiagnosticContext,
  SourceRequestError,
  type FetchedSourceResponse,
} from "./abort-diagnostics.ts";
import type { SourceAccessClient } from "./source-access.ts";
import { sourceTimeFrom } from "./source-time.ts";

export const defaultGitHubApiBaseUrl = "https://api.github.com";
const defaultGitHubUserAgent = "Binny-GitHubReleases/1.0";
const defaultMaxRetryAfterMs = 15_000;

const repositorySlugSegmentPattern = /^[A-Za-z0-9._-]+$/u;

export interface GitHubRepositorySlug {
  readonly owner: string;
  readonly repo: string;
  readonly repository: string;
}

export interface GitHubReleaseAtomTarget extends GitHubRepositorySlug {
  readonly tagName: string;
  readonly releaseUrl: string;
}

export interface GitHubReleaseAsset {
  readonly id: number;
  readonly name: string;
  readonly label: string | null;
  readonly contentType: string;
  readonly size: number;
  readonly state: string | null;
  readonly downloadCount: number | null;
  readonly browserDownloadUrl: string;
  readonly createdAt: string | null;
  readonly updatedAt: string | null;
}

export interface GitHubReleaseRecord {
  readonly releaseId: number;
  readonly tagName: string;
  readonly name: string | null;
  readonly title: string;
  readonly body: string;
  readonly draft: boolean;
  readonly prerelease: boolean;
  readonly htmlUrl: string;
  readonly publishedAtRaw: string | null;
  readonly sourcePublishedAt: SourceTime | null;
  readonly createdAtRaw: string | null;
  readonly authorLogin: string | null;
  readonly assets: readonly GitHubReleaseAsset[];
}

export const gitHubReleaseAssetApiSchema = z.object({
  id: z.number().int().positive(),
  name: z.string().min(1),
  label: z.string().nullable().optional(),
  content_type: z.string().min(1).default("application/octet-stream"),
  size: z.number().int().nonnegative(),
  state: z.string().nullable().optional(),
  download_count: z.number().int().nonnegative().nullable().optional(),
  browser_download_url: z.string().min(1),
  created_at: z.string().nullable().optional(),
  updated_at: z.string().nullable().optional(),
});

export const gitHubReleaseApiSchema = z.object({
  id: z.number().int().positive(),
  tag_name: z.string().min(1),
  name: z.string().nullable().optional(),
  body: z.string().nullable().optional(),
  draft: z.boolean().default(false),
  prerelease: z.boolean().default(false),
  published_at: z.string().nullable().optional(),
  created_at: z.string().nullable().optional(),
  html_url: z.string().min(1),
  author: z
    .object({
      login: z.string().min(1).optional(),
    })
    .nullable()
    .optional(),
  assets: z.array(gitHubReleaseAssetApiSchema).default([]),
});

export type GitHubReleaseApiPayload = z.input<typeof gitHubReleaseApiSchema>;

function decodeTagSegment(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** Validates and splits an `owner/repo` GitHub repository slug. */
export function parseGitHubRepositorySlug(
  value: string,
): GitHubRepositorySlug | undefined {
  const trimmed = value.trim().replace(/^\/+|\/+$/gu, "");
  const parts = trimmed.split("/");
  if (parts.length !== 2) return undefined;
  const owner = parts[0];
  const repo = parts[1];
  if (
    owner === undefined ||
    repo === undefined ||
    owner.length === 0 ||
    repo.length === 0 ||
    !repositorySlugSegmentPattern.test(owner) ||
    !repositorySlugSegmentPattern.test(repo)
  ) {
    return undefined;
  }
  return {
    owner,
    repo,
    repository: `${owner}/${repo}`,
  };
}

function parseRepositoryFromFeedUrl(feedUrl: string | undefined):
  | {
      readonly slug: GitHubRepositorySlug;
      readonly basePrefix: string;
      readonly origin: string;
    }
  | undefined {
  if (feedUrl === undefined) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(feedUrl);
  } catch {
    return undefined;
  }
  const match = /^(.*)\/([^/]+)\/([^/]+)\/releases(?:\.atom)?\/?$/u.exec(
    parsed.pathname,
  );
  if (match === null) return undefined;
  const slug = parseGitHubRepositorySlug(`${match[2]}/${match[3]}`);
  if (slug === undefined) return undefined;
  return {
    slug,
    basePrefix: match[1] ?? "",
    origin: parsed.origin,
  };
}

function parseTagFromAtomEntryId(
  entryId: string | undefined,
): string | undefined {
  if (entryId === undefined) return undefined;
  const match = /^tag:github\.com,2008:Repository\/\d+\/(.+)$/u.exec(
    entryId.trim(),
  );
  const tag = match?.[1]?.trim();
  return tag !== undefined && tag.length > 0 ? tag : undefined;
}

/**
 * Extracts repository owner/repo and tag name from a GitHub Releases Atom
 * entry URL or Atom tag URI (when combined with the repository feed URL).
 */
export function parseGitHubReleaseAtomTarget(input: {
  readonly entryUrl?: string | null | undefined;
  readonly entryId?: string | null | undefined;
  readonly feedUrl?: string | null | undefined;
}): GitHubReleaseAtomTarget | undefined {
  const feedUrl = input.feedUrl ?? undefined;
  const entryUrl = input.entryUrl ?? undefined;
  const entryId = input.entryId ?? undefined;

  if (entryUrl !== undefined && entryUrl.trim().length > 0) {
    try {
      const resolved =
        feedUrl !== undefined ? new URL(entryUrl, feedUrl) : new URL(entryUrl);
      const match = /\/([^/]+)\/([^/]+)\/releases\/tag\/(.+)$/u.exec(
        resolved.pathname,
      );
      if (match !== null) {
        const slug = parseGitHubRepositorySlug(`${match[1]}/${match[2]}`);
        const rawTag = match[3]?.replace(/\/+$/u, "");
        if (slug !== undefined && rawTag !== undefined && rawTag.length > 0) {
          return {
            ...slug,
            tagName: decodeTagSegment(rawTag),
            releaseUrl: resolved.toString(),
          };
        }
      }
    } catch {
      // Fall through to feedUrl + Atom entryId fallback.
    }
  }

  const fromFeed = parseRepositoryFromFeedUrl(feedUrl);
  const tagFromId = parseTagFromAtomEntryId(entryId);
  if (fromFeed !== undefined && tagFromId !== undefined) {
    const encodedTag = tagFromId
      .split("/")
      .map((segment) => encodeURIComponent(segment))
      .join("/");
    return {
      ...fromFeed.slug,
      tagName: tagFromId,
      releaseUrl: `${fromFeed.origin}${fromFeed.basePrefix}/${fromFeed.slug.repository}/releases/tag/${encodedTag}`,
    };
  }

  return undefined;
}

/** Normalizes an official GitHub Release REST payload while preserving raw Markdown body and release precision. */
export function normalizeGitHubRelease(payload: unknown): GitHubReleaseRecord {
  const parsed = gitHubReleaseApiSchema.parse(payload);
  const publishedAtRaw = parsed.published_at ?? null;
  const sourcePublishedAt =
    publishedAtRaw === null ? null : sourceTimeFrom(publishedAtRaw);
  const name = parsed.name ?? null;
  const trimmedName = name?.trim();
  const title =
    trimmedName !== undefined && trimmedName.length > 0
      ? trimmedName
      : parsed.tag_name;

  return {
    releaseId: parsed.id,
    tagName: parsed.tag_name,
    name,
    title,
    // Keep empty or link-only maintainer notes verbatim; never coerce to null/missing.
    body: parsed.body ?? "",
    draft: parsed.draft,
    prerelease: parsed.prerelease,
    htmlUrl: parsed.html_url,
    publishedAtRaw,
    sourcePublishedAt,
    createdAtRaw: parsed.created_at ?? null,
    authorLogin: parsed.author?.login ?? null,
    assets: parsed.assets.map((asset) => ({
      id: asset.id,
      name: asset.name,
      label: asset.label ?? null,
      contentType: asset.content_type,
      size: asset.size,
      state: asset.state ?? null,
      downloadCount: asset.download_count ?? null,
      browserDownloadUrl: asset.browser_download_url,
      createdAt: asset.created_at ?? null,
      updatedAt: asset.updated_at ?? null,
    })),
  };
}

export interface GitHubReleasesFeedTarget extends GitHubRepositorySlug {
  readonly apiBaseUrl: string;
}

/** Recognizes a GitHub Releases Atom feed URL and infers its repository slug and default API base URL. */
export function parseGitHubReleasesFeedUrl(
  feedUrl: string,
): GitHubReleasesFeedTarget | undefined {
  let parsed: URL;
  try {
    parsed = new URL(feedUrl);
  } catch {
    return undefined;
  }
  const match = /^(.*)\/([^/]+)\/([^/]+)\/releases\.atom\/?$/u.exec(
    parsed.pathname,
  );
  if (match === null) return undefined;
  const slug = parseGitHubRepositorySlug(`${match[2]}/${match[3]}`);
  if (slug === undefined) return undefined;
  const apiBaseUrl =
    parsed.hostname.toLowerCase() === "github.com"
      ? defaultGitHubApiBaseUrl
      : `${parsed.origin}${match[1] ?? ""}/api`;
  return {
    ...slug,
    apiBaseUrl,
  };
}

export class GitHubReleaseApiError extends SourceRequestError {
  readonly repository: string;
  readonly tagName: string | undefined;
  readonly retryAfter: string | undefined;

  constructor(
    message: string,
    context: {
      readonly repository: string;
      readonly tagName?: string | undefined;
      readonly stage: string;
      readonly target: string;
      readonly statusCode?: number | undefined;
      readonly retryAfter?: string | undefined;
      readonly abortCause?: ManualRunAbortCause | undefined;
      readonly cause?: unknown;
    },
  ) {
    super(message, {
      stage: context.stage,
      target: context.target,
      ...(context.statusCode === undefined
        ? {}
        : { statusCode: context.statusCode }),
      ...(context.abortCause === undefined
        ? {}
        : { abortCause: context.abortCause }),
      ...(context.cause === undefined ? {} : { cause: context.cause }),
    });
    this.name = "GitHubReleaseApiError";
    this.repository = context.repository;
    this.tagName = context.tagName;
    this.retryAfter = context.retryAfter;
  }
}

export interface GitHubReleaseRequestOptions {
  readonly owner: string;
  readonly repo: string;
  readonly apiBaseUrl?: string | undefined;
  readonly authorization?: string | undefined;
  readonly userAgent?: string | undefined;
  readonly signal: AbortSignal;
  readonly timeoutMs?: number | undefined;
  readonly maxRetryAfterMs?: number | undefined;
  readonly sourceAccess?:
    | {
        readonly client: SourceAccessClient;
        readonly groupId: string;
      }
    | undefined;
}

export type FetchGitHubReleaseByTagResult =
  | {
      readonly status: "ok";
      readonly url: string;
      readonly release: GitHubReleaseRecord;
    }
  | {
      readonly status: "not_found";
      readonly statusCode: 404;
      readonly url: string;
      readonly message: string;
    };

function normalizeApiBaseUrl(apiBaseUrl: string | undefined): string {
  const base = (apiBaseUrl ?? defaultGitHubApiBaseUrl).trim();
  return base.replace(/\/+$/u, "");
}

function encodeGitHubTagPath(tagName: string): string {
  return tagName
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function parseRetryAfterMs(headerValue: string | null): number | undefined {
  if (headerValue === null) return undefined;
  const trimmed = headerValue.trim();
  if (trimmed.length === 0) return undefined;
  if (/^\d+$/u.test(trimmed)) {
    const seconds = Number(trimmed);
    return Number.isFinite(seconds) && seconds >= 0
      ? seconds * 1000
      : undefined;
  }
  const timestamp = Date.parse(trimmed);
  if (Number.isNaN(timestamp)) return undefined;
  return Math.max(0, timestamp - Date.now());
}

async function sleepWithAbort(
  delayMs: number,
  signal: AbortSignal,
): Promise<void> {
  if (delayMs <= 0) return;
  if (signal.aborted) throw signal.reason;
  await new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve();
    }, delayMs);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

function isRateLimitRetryable(response: FetchedSourceResponse): boolean {
  if (response.status === 429 || response.status === 503) return true;
  if (response.status === 403) {
    if (response.headers.get("retry-after") !== null) return true;
    if (response.headers.get("x-ratelimit-remaining") === "0") return true;
  }
  return false;
}

async function requestGitHubApiJson(input: {
  readonly url: string;
  readonly repository: string;
  readonly tagName?: string | undefined;
  readonly stage: string;
  readonly options: GitHubReleaseRequestOptions;
}): Promise<{
  readonly status: number;
  readonly body: unknown;
  readonly retryAfter?: string | undefined;
}> {
  const headers: Record<string, string> = {
    accept: "application/vnd.github+json",
    "x-github-api-version": "2022-11-28",
    "user-agent": input.options.userAgent ?? defaultGitHubUserAgent,
    ...(input.options.authorization === undefined
      ? {}
      : { authorization: input.options.authorization }),
  };
  const timeoutMs = input.options.timeoutMs ?? defaultSourceRequestTimeoutMs;
  const maxRetryAfterMs =
    input.options.maxRetryAfterMs ?? defaultMaxRetryAfterMs;

  const performAttempt = async (): Promise<FetchedSourceResponse> => {
    const runFetch = () =>
      fetchSourceResponse({
        url: input.url,
        signal: input.options.signal,
        stage: input.stage,
        timeoutMs,
        headers,
      });
    if (input.options.sourceAccess === undefined) {
      return await runFetch();
    }
    const origin = new URL(input.url).origin;
    return await input.options.sourceAccess.client.withAdmission(
      {
        groupId: input.options.sourceAccess.groupId,
        source: "site",
        origin,
      },
      runFetch,
    );
  };

  const observeRateLimit = async (
    response: FetchedSourceResponse,
  ): Promise<void> => {
    if (
      input.options.sourceAccess === undefined ||
      (response.status !== 429 && response.status !== 503)
    ) {
      return;
    }
    const retryAfter = response.headers.get("retry-after") ?? undefined;
    const origin = new URL(input.url).origin;
    await input.options.sourceAccess.client.observeResponse(
      {
        groupId: input.options.sourceAccess.groupId,
        source: "site",
        origin,
      },
      {
        status: response.status,
        ...(retryAfter === undefined ? {} : { retryAfter }),
      },
    );
  };

  let response: FetchedSourceResponse;
  try {
    response = await performAttempt();
  } catch (error) {
    if (input.options.signal.aborted) {
      throw input.options.signal.reason ?? error;
    }
    const diagnostics = readFailureDiagnosticContext(error);
    throw new GitHubReleaseApiError(
      error instanceof Error ? error.message : String(error),
      {
        repository: input.repository,
        tagName: input.tagName,
        stage: diagnostics.stage ?? input.stage,
        target: diagnostics.target ?? input.url,
        abortCause: diagnostics.abortCause,
        cause: error,
      },
    );
  }

  if (isRateLimitRetryable(response)) {
    await observeRateLimit(response);
    const retryAfterHeader = response.headers.get("retry-after");
    const retryDelayMs = parseRetryAfterMs(retryAfterHeader);
    if (retryDelayMs !== undefined && retryDelayMs <= maxRetryAfterMs) {
      await response.cancelBody();
      await sleepWithAbort(retryDelayMs, input.options.signal);
      try {
        response = await performAttempt();
      } catch (error) {
        if (input.options.signal.aborted) {
          throw input.options.signal.reason ?? error;
        }
        const diagnostics = readFailureDiagnosticContext(error);
        throw new GitHubReleaseApiError(
          error instanceof Error ? error.message : String(error),
          {
            repository: input.repository,
            tagName: input.tagName,
            stage: diagnostics.stage ?? input.stage,
            target: diagnostics.target ?? input.url,
            abortCause: diagnostics.abortCause,
            cause: error,
          },
        );
      }
      if (isRateLimitRetryable(response)) {
        await observeRateLimit(response);
      }
    }
  }

  const retryAfter = response.headers.get("retry-after") ?? undefined;
  if (response.status === 404) {
    await response.cancelBody();
    return { status: 404, body: undefined, retryAfter };
  }

  if (!response.ok) {
    await response.cancelBody();
    throw new GitHubReleaseApiError(
      `GitHub Release API returned HTTP ${response.status} for ${input.repository}${input.tagName === undefined ? "" : ` tag ${input.tagName}`}.`,
      {
        repository: input.repository,
        tagName: input.tagName,
        stage: input.stage,
        target: input.url,
        statusCode: response.status,
        retryAfter,
      },
    );
  }

  try {
    const body = await response.json();
    return { status: response.status, body, retryAfter };
  } catch (error) {
    if (input.options.signal.aborted) {
      throw input.options.signal.reason ?? error;
    }
    const diagnostics = readFailureDiagnosticContext(error);
    throw new GitHubReleaseApiError(
      `Failed to parse GitHub Release API JSON for ${input.repository}${input.tagName === undefined ? "" : ` tag ${input.tagName}`}: ${error instanceof Error ? error.message : String(error)}`,
      {
        repository: input.repository,
        tagName: input.tagName,
        stage: diagnostics.stage ?? input.stage,
        target: diagnostics.target ?? input.url,
        abortCause: diagnostics.abortCause,
        cause: error,
      },
    );
  }
}

/** Fetches and normalizes a single official GitHub Release object by tag name. */
export async function fetchGitHubReleaseByTag(
  options: GitHubReleaseRequestOptions & {
    readonly tagName: string;
  },
): Promise<FetchGitHubReleaseByTagResult> {
  const repository = `${options.owner}/${options.repo}`;
  const baseUrl = normalizeApiBaseUrl(options.apiBaseUrl);
  const url = `${baseUrl}/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/releases/tags/${encodeGitHubTagPath(options.tagName)}`;
  const response = await requestGitHubApiJson({
    url,
    repository,
    tagName: options.tagName,
    stage: "fetching-release",
    options,
  });

  if (response.status === 404) {
    return {
      status: "not_found",
      statusCode: 404,
      url,
      message: `GitHub Release API returned HTTP 404 for ${repository} tag ${options.tagName}.`,
    };
  }

  try {
    return {
      status: "ok",
      url,
      release: normalizeGitHubRelease(response.body),
    };
  } catch (error) {
    throw new GitHubReleaseApiError(
      `Invalid GitHub Release payload for ${repository} tag ${options.tagName}: ${error instanceof Error ? error.message : String(error)}`,
      {
        repository,
        tagName: options.tagName,
        stage: "parsing-release",
        target: url,
        cause: error,
      },
    );
  }
}

/** Fetches and normalizes one page of official GitHub Releases (`/repos/:owner/:repo/releases`). */
export async function fetchGitHubReleasesPage(
  options: GitHubReleaseRequestOptions & {
    readonly perPage?: number | undefined;
    readonly page?: number | undefined;
  },
): Promise<readonly GitHubReleaseRecord[]> {
  const repository = `${options.owner}/${options.repo}`;
  const baseUrl = normalizeApiBaseUrl(options.apiBaseUrl);
  const perPage = options.perPage ?? 30;
  const page = options.page ?? 1;
  const url = `${baseUrl}/repos/${encodeURIComponent(options.owner)}/${encodeURIComponent(options.repo)}/releases?per_page=${String(perPage)}&page=${String(page)}`;
  const response = await requestGitHubApiJson({
    url,
    repository,
    stage: "fetching-releases-page",
    options,
  });

  if (response.status === 404) {
    throw new GitHubReleaseApiError(
      `GitHub Releases list endpoint returned HTTP 404 for ${repository}.`,
      {
        repository,
        stage: "fetching-releases-page",
        target: url,
        statusCode: 404,
      },
    );
  }

  try {
    const items = z.array(gitHubReleaseApiSchema).parse(response.body);
    return items.map((item) => normalizeGitHubRelease(item));
  } catch (error) {
    throw new GitHubReleaseApiError(
      `Invalid GitHub Releases list payload for ${repository} page ${String(page)}: ${error instanceof Error ? error.message : String(error)}`,
      {
        repository,
        stage: "parsing-releases-page",
        target: url,
        cause: error,
      },
    );
  }
}
