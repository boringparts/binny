// Enriches GitHub Releases Atom entries using the shared GitHub Release API reader.
import type {
  ManualRunAbortCause,
  SourceAccessClient,
} from "@binny/source-adapter-sdk";
import {
  defaultGitHubApiBaseUrl,
  fetchGitHubReleaseByTag,
  GitHubReleaseApiError,
  parseGitHubReleaseAtomTarget,
  parseGitHubReleasesFeedUrl,
  type GitHubReleaseRecord,
} from "@binny/source-adapter-sdk/github-releases";

import {
  FeedRequestError,
  normalizeMediaUrl,
  prepareMarkdownBody,
  type FeedDefinition,
  type ParsedFeedItem,
  type PreparedFeedItem,
} from "./feed.ts";

export interface GitHubReleaseExtension {
  readonly repository: string;
  readonly owner: string;
  readonly repo: string;
  readonly releaseId: number;
  readonly tagName: string;
  readonly releaseName: string | null;
  readonly prerelease: boolean;
  readonly draft: boolean;
  readonly htmlUrl: string;
  readonly publishedAt: string | null;
  readonly atomUpdatedAt: string | null;
  readonly assetCount: number;
  readonly assetNames: string[];
}

export interface GitHubReleaseTarget {
  readonly owner: string;
  readonly repo: string;
  readonly repository: string;
  readonly tagName: string;
  readonly releaseUrl: string;
  readonly apiBaseUrls: readonly string[];
}

export interface EnrichedGitHubRelease {
  readonly release: GitHubReleaseRecord;
  readonly title: string | null;
  readonly sourceRef: string;
  readonly sourcePublishedAt: ParsedFeedItem["sourcePublishedAt"];
  readonly sourceModifiedAt: ParsedFeedItem["sourceModifiedAt"];
  readonly prepared: PreparedFeedItem;
  readonly extension: GitHubReleaseExtension;
}

function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/u, "");
}

function isGitHubHost(rawUrl: string | null | undefined): boolean {
  if (rawUrl === null || rawUrl === undefined) return false;
  try {
    const hostname = new URL(rawUrl).hostname.toLowerCase();
    return hostname === "github.com" || hostname.endsWith(".github.com");
  } catch {
    return false;
  }
}

function resolveApiBaseUrls(
  feed: FeedDefinition,
  defaultApiBaseUrl?: string,
): readonly string[] {
  const configured = feed.githubApiBaseUrl ?? defaultApiBaseUrl;
  if (configured !== undefined) {
    return [normalizeBaseUrl(configured)];
  }
  if (isGitHubHost(feed.url)) {
    return [defaultGitHubApiBaseUrl];
  }
  // For local/controlled replay feeds without explicit githubApiBaseUrl, try same-origin
  // `/repos/...` first and then the `/api` convention used by parseGitHubReleasesFeedUrl.
  const candidates: string[] = [];
  try {
    const parsedFeed = new URL(feed.url);
    const parsedHelper = parseGitHubReleasesFeedUrl(feed.url);
    if (parsedHelper !== undefined) {
      const apiUrl = normalizeBaseUrl(parsedHelper.apiBaseUrl);
      const rootPrefix = apiUrl.endsWith("/api")
        ? apiUrl.slice(0, -"/api".length)
        : parsedFeed.origin;
      candidates.push(normalizeBaseUrl(rootPrefix));
      if (apiUrl !== normalizeBaseUrl(rootPrefix)) {
        candidates.push(apiUrl);
      }
    } else {
      candidates.push(parsedFeed.origin);
    }
  } catch {
    return [defaultGitHubApiBaseUrl];
  }
  return candidates;
}

/** Resolves GitHub Release repository/tag metadata when an Atom entry represents a GitHub Release. */
export function resolveGitHubReleaseTarget(
  feed: FeedDefinition,
  item: ParsedFeedItem,
  defaultApiBaseUrl?: string,
): GitHubReleaseTarget | undefined {
  const parsed = parseGitHubReleaseAtomTarget({
    entryUrl: item.url,
    entryId: item.id,
    feedUrl: feed.url,
  });
  if (parsed === undefined) return undefined;

  const hasGitHubAtomId = /^tag:github\.com,2008:Repository\/\d+\/.+$/iu.test(
    item.id?.trim() ?? "",
  );
  const hasGitHubFeedUrl =
    isGitHubHost(feed.url) ||
    parseGitHubReleasesFeedUrl(feed.url) !== undefined;
  const hasGitHubEntryUrl = isGitHubHost(item.url);
  const hasExplicitApiBase =
    feed.githubApiBaseUrl !== undefined || defaultApiBaseUrl !== undefined;

  if (
    !(
      hasGitHubAtomId ||
      hasGitHubFeedUrl ||
      hasGitHubEntryUrl ||
      hasExplicitApiBase
    )
  ) {
    return undefined;
  }

  return {
    owner: parsed.owner,
    repo: parsed.repo,
    repository: parsed.repository,
    tagName: parsed.tagName,
    releaseUrl: parsed.releaseUrl,
    apiBaseUrls: resolveApiBaseUrls(feed, defaultApiBaseUrl),
  };
}

function sanitizePostgresText(value: string): string {
  return value.replaceAll("\u0000", "");
}

function toFeedRequestError(
  error: unknown,
  fallbackTarget: string,
  repository: string,
  tagName: string,
): FeedRequestError {
  if (error instanceof GitHubReleaseApiError) {
    return new FeedRequestError(
      `Could not read GitHub release details (${repository} tag ${tagName}): ${error.message}`,
      error.statusCode,
      error,
      {
        stage: error.stage,
        target: error.target,
        abortCause: error.abortCause,
      },
    );
  }
  return new FeedRequestError(
    `Could not read GitHub release details (${repository} tag ${tagName}): ${error instanceof Error ? error.message : String(error)}`,
    undefined,
    error,
    {
      stage: "fetching-release",
      target: fallbackTarget,
    },
  );
}

/** Fetches the official GitHub Release for an Atom entry across configured/inferred API bases. */
export async function fetchGitHubReleaseForEntry(input: {
  readonly feed: FeedDefinition;
  readonly item: ParsedFeedItem;
  readonly target: GitHubReleaseTarget;
  readonly fallbackSourceRef: string;
  readonly atomPrepared: PreparedFeedItem;
  readonly signal: AbortSignal;
  readonly sourceAccess?:
    | {
        readonly client: SourceAccessClient;
        readonly groupId: string;
      }
    | undefined;
}): Promise<EnrichedGitHubRelease> {
  let lastNotFoundUrl = input.target.releaseUrl;
  let lastNotFoundMessage = `GitHub Release API returned HTTP 404 for ${input.target.repository} tag ${input.target.tagName}.`;
  let resolvedRelease: GitHubReleaseRecord | undefined;

  for (const apiBaseUrl of input.target.apiBaseUrls) {
    if (input.signal.aborted) throw input.signal.reason;
    try {
      const response = await fetchGitHubReleaseByTag({
        owner: input.target.owner,
        repo: input.target.repo,
        tagName: input.target.tagName,
        apiBaseUrl,
        signal: input.signal,
        ...(input.sourceAccess === undefined
          ? {}
          : { sourceAccess: input.sourceAccess }),
      });
      if (response.status === "ok") {
        resolvedRelease = response.release;
        break;
      }
      lastNotFoundUrl = response.url;
      lastNotFoundMessage = response.message;
    } catch (error) {
      if (input.signal.aborted) throw error;
      throw toFeedRequestError(
        error,
        input.target.releaseUrl,
        input.target.repository,
        input.target.tagName,
      );
    }
  }

  if (resolvedRelease === undefined) {
    throw new FeedRequestError(
      `GitHub release details are missing (${input.target.repository} tag ${input.target.tagName}): ${lastNotFoundMessage}`,
      404,
      undefined,
      {
        stage: "fetching-release",
        target: lastNotFoundUrl,
      },
    );
  }

  const releaseSourceRef =
    normalizeMediaUrl(resolvedRelease.htmlUrl, input.feed.url) ??
    input.fallbackSourceRef;
  const sanitizedBody = sanitizePostgresText(resolvedRelease.body);
  const prepared =
    sanitizedBody.trim().length > 0
      ? prepareMarkdownBody(sanitizedBody, releaseSourceRef, input.item)
      : input.atomPrepared.isComplete
        ? input.atomPrepared
        : prepareMarkdownBody("", releaseSourceRef, input.item);

  return {
    release: resolvedRelease,
    title: resolvedRelease.title || input.item.title?.trim() || null,
    sourceRef: releaseSourceRef,
    sourcePublishedAt:
      resolvedRelease.sourcePublishedAt ?? input.item.sourcePublishedAt,
    sourceModifiedAt: input.item.sourceModifiedAt,
    prepared,
    extension: {
      repository: input.target.repository,
      owner: input.target.owner,
      repo: input.target.repo,
      releaseId: resolvedRelease.releaseId,
      tagName: resolvedRelease.tagName,
      releaseName: resolvedRelease.name,
      prerelease: resolvedRelease.prerelease,
      draft: resolvedRelease.draft,
      htmlUrl: resolvedRelease.htmlUrl,
      publishedAt: resolvedRelease.publishedAtRaw,
      atomUpdatedAt: input.item.rawModified ?? null,
      assetCount: resolvedRelease.assets.length,
      assetNames: resolvedRelease.assets.map((asset) => asset.name),
    },
  };
}

export function isProbablyGitHubReleaseFeedUrl(feedUrl: string): boolean {
  return (
    isGitHubHost(feedUrl) || parseGitHubReleasesFeedUrl(feedUrl) !== undefined
  );
}

export function extractFailureDiagnostics(error: unknown): {
  readonly stage?: string | undefined;
  readonly target?: string | undefined;
  readonly abortCause?: ManualRunAbortCause | undefined;
} {
  if (error instanceof FeedRequestError) {
    return {
      stage: error.stage,
      target: error.target,
      abortCause: error.abortCause,
    };
  }
  return {};
}
