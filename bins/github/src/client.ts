import {
  classifyAbortCause,
  resolveSourceAccessGroupId,
  validateMediaResponse,
  type CleanContentMediaCandidate,
  type ManualRunAbortCause,
  type SourceAccessClient,
  type SourceAccessKind,
} from "@boringparts/binny-sdk";

import type { GitHubBinConfig } from "./config.ts";

const maximumMediaBytes = 32 * 1024 * 1024;
const maximumResponseExcerpt = 320;
const requestTimeoutMs = 30_000;
const maximumRetryDelayMs = 3_600_000;

export type GitHubAuth =
  | { readonly mode: "anonymous" }
  | {
      readonly mode: "token";
      readonly rawToken: string;
      readonly authorizationHeader: string;
    };

export class GitHubAuthError extends Error {
  readonly code = "github_auth_configuration_invalid";

  constructor() {
    super("The GITHUB_TOKEN environment value is not a valid access token.");
    this.name = "GitHubAuthError";
  }
}

/**
 * Resolves the runtime-issued GitHub access token. The value never enters
 * persistent configuration; blank values explicitly fall back to anonymous access.
 */
export function resolveGitHubToken(
  environment: NodeJS.ProcessEnv = process.env,
): GitHubAuth {
  const raw = environment.GITHUB_TOKEN?.trim() ?? "";
  if (raw.length === 0) return { mode: "anonymous" };

  const prefixed = /^(Bearer|token)\b\s*(.*)$/iu.exec(raw);
  const token = (prefixed?.[2] ?? raw).trim();
  if (token.length === 0) return { mode: "anonymous" };
  if (!/^[\x21-\x7E]+$/u.test(token) || token.length > 1024) {
    throw new GitHubAuthError();
  }
  const keyword = prefixed?.[1]?.toLowerCase() === "token" ? "token" : "Bearer";
  return {
    mode: "token",
    rawToken: token,
    authorizationHeader: `${keyword} ${token}`,
  };
}

/** Removes a resolved token from any diagnostic message before it leaves the client. */
export function sanitizeGitHubMessage(
  message: string,
  rawToken: string | undefined,
): string {
  if (rawToken === undefined || rawToken.length === 0) return message;
  return message
    .split(rawToken)
    .join("[REDACTED]")
    .split(encodeURIComponent(rawToken))
    .join("[REDACTED]");
}

export class GitHubRequestError extends Error {
  readonly status: number | undefined;
  readonly stage: string;
  readonly target: string | undefined;
  readonly abortCause: ManualRunAbortCause | undefined;

  constructor(
    message: string,
    options: {
      readonly status?: number | undefined;
      readonly stage: string;
      readonly target?: string | undefined;
      readonly abortCause?: ManualRunAbortCause | undefined;
      readonly cause?: unknown;
    },
  ) {
    super(
      message,
      options.cause === undefined ? undefined : { cause: options.cause },
    );
    this.name = "GitHubRequestError";
    this.status = options.status;
    this.stage = options.stage;
    this.target = options.target;
    this.abortCause = options.abortCause;
  }
}

export type GitHubJsonResponse = {
  readonly status: number;
  readonly headers: Headers;
  readonly text: string;
  readonly data: unknown;
};

type RequestOptions = {
  readonly accept?: string | undefined;
  readonly allowStatuses?: readonly number[] | undefined;
  readonly stage?: string | undefined;
};

type Admission = {
  readonly groupId: string;
  readonly source: SourceAccessKind;
  readonly origin: string;
};

export type GitHubClient = {
  readonly config: GitHubBinConfig;
  readonly authMode: GitHubAuth["mode"];
  apiUrl(path: string): string;
  rawFileUrl(owner: string, repo: string, ref: string, path: string): string;
  webRepositoryUrl(owner: string, repo: string): string;
  sanitize(message: string): string;
  requestJson(
    path: string,
    options?: RequestOptions,
  ): Promise<GitHubJsonResponse>;
  requestText(
    path: string,
    options?: RequestOptions,
  ): Promise<GitHubJsonResponse>;
  requestRawText(
    url: string,
    options?: RequestOptions,
  ): Promise<GitHubJsonResponse>;
  fetchMedia(
    candidate: CleanContentMediaCandidate,
  ): Promise<{ readonly body: Blob; readonly mediaType: string }>;
};

function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/u, "")}/${path.replace(/^\/+/u, "")}`;
}

function encodePath(value: string): string {
  return value
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function retryDelayMs(headers: Headers, now: number): number | undefined {
  const retryAfter = headers.get("retry-after");
  if (retryAfter !== null) {
    const trimmed = retryAfter.trim();
    if (/^\d+$/u.test(trimmed)) {
      return Math.min(Number(trimmed) * 1000, maximumRetryDelayMs);
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed)) {
      return Math.min(Math.max(0, parsed - now), maximumRetryDelayMs);
    }
    return undefined;
  }
  if (headers.get("x-ratelimit-remaining") === "0") {
    const reset = Number(headers.get("x-ratelimit-reset"));
    if (Number.isFinite(reset)) {
      return Math.min(Math.max(0, reset * 1000 - now), maximumRetryDelayMs);
    }
  }
  return undefined;
}

function isRateLimitedResponse(response: Response): boolean {
  if (response.status === 429 || response.status === 503) return true;
  if (response.status !== 403) return false;
  return (
    response.headers.get("x-ratelimit-remaining") === "0" ||
    response.headers.get("retry-after") !== null
  );
}

function responseExcerpt(text: string): string {
  const normalized = text.replace(/\s+/gu, " ").trim();
  if (normalized.length === 0) return "";
  return normalized.length > maximumResponseExcerpt
    ? `${normalized.slice(0, maximumResponseExcerpt)}...`
    : normalized;
}

/** Creates an authenticated, rate-limit-aware GitHub REST and raw client. */
export function createGitHubClient(input: {
  readonly config: GitHubBinConfig;
  readonly signal: AbortSignal;
  readonly sourceAccess?: SourceAccessClient | undefined;
  readonly environment?: NodeJS.ProcessEnv | undefined;
}): GitHubClient {
  const auth = resolveGitHubToken(input.environment ?? process.env);
  const rawToken = auth.mode === "token" ? auth.rawToken : undefined;
  const apiOrigin = new URL(input.config.apiBaseUrl).origin;
  const rawOrigin = new URL(input.config.rawBaseUrl).origin;

  const sanitize = (message: string): string =>
    sanitizeGitHubMessage(message, rawToken);

  const error = (
    message: string,
    options: {
      readonly status?: number;
      readonly stage: string;
      readonly target?: string;
      readonly abortCause?: ManualRunAbortCause;
      readonly cause?: unknown;
    },
  ) =>
    new GitHubRequestError(sanitize(message), {
      ...options,
      ...(options.cause === undefined ? {} : { cause: options.cause }),
    });

  const admissionFor = (
    url: string,
    source: SourceAccessKind,
  ): Admission | undefined => {
    if (input.sourceAccess === undefined) return undefined;
    const groupId = resolveSourceAccessGroupId(input.config, source, [
      "github",
    ]);
    if (groupId === undefined) return undefined;
    return { groupId, source, origin: new URL(url).origin };
  };

  const wait = (delayMs: number): Promise<void> => {
    if (delayMs <= 0) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const abort = () => {
        clearTimeout(timer);
        reject(
          input.signal.reason ?? new DOMException("Canceled", "AbortError"),
        );
      };
      const timer = setTimeout(() => {
        input.signal.removeEventListener("abort", abort);
        resolve();
      }, delayMs);
      input.signal.addEventListener("abort", abort, { once: true });
    });
  };

  const requestResponse = async (
    url: string,
    source: SourceAccessKind,
    accept: string,
    stage: string,
  ): Promise<Response> => {
    const origin = new URL(url).origin;
    // Third-party image hosts share the request path but not GitHub's
    // credentials, cooldown group, or API version header.
    const isGitHubOrigin = origin === apiOrigin || origin === rawOrigin;
    const admission = isGitHubOrigin ? admissionFor(url, source) : undefined;
    const headers: Record<string, string> = {
      accept,
      "user-agent": "binny-github/0.1.0",
    };
    if (isGitHubOrigin) {
      headers["x-github-api-version"] = "2022-11-28";
      if (auth.mode === "token") {
        headers.authorization = auth.authorizationHeader;
      }
    }

    for (let attempt = 0; ; attempt += 1) {
      if (input.signal.aborted) throw input.signal.reason;
      const timeoutSignal = AbortSignal.timeout(requestTimeoutMs);
      const signal = AbortSignal.any([input.signal, timeoutSignal]);
      const perform = async () => {
        try {
          return await fetch(url, { method: "GET", headers, signal });
        } catch (cause) {
          const abortCause = classifyAbortCause({
            error: cause,
            signal: input.signal,
            timeoutSignal,
          });
          if (
            abortCause === "user_cancelled" ||
            abortCause === "action_budget_exhausted"
          ) {
            throw input.signal.reason ?? cause;
          }
          const message =
            abortCause === "source_request_timeout"
              ? `GitHub request timed out after ${String(requestTimeoutMs)}ms.`
              : "GitHub request failed.";
          throw error(message, {
            stage,
            target: url,
            ...(abortCause === undefined ? {} : { abortCause }),
            cause,
          });
        }
      };
      const response =
        admission === undefined
          ? await perform()
          : await input.sourceAccess!.withAdmission(admission, perform);

      if (!isRateLimitedResponse(response)) return response;

      const delayMs = retryDelayMs(response.headers, Date.now());
      const observeStatus: 429 | 503 = response.status === 503 ? 503 : 429;
      if (admission !== undefined) {
        await input.sourceAccess
          ?.observeResponse(admission, {
            status: observeStatus,
            ...(delayMs === undefined
              ? {}
              : { retryAfter: String(Math.ceil(delayMs / 1000)) }),
          })
          .catch(() => undefined);
      }
      await response.body?.cancel();
      if (
        delayMs !== undefined &&
        delayMs <= input.config.maxRetryAfterMs &&
        attempt === 0
      ) {
        await wait(delayMs);
        continue;
      }
      throw error(
        delayMs === undefined
          ? `GitHub request was rate limited with HTTP ${String(response.status)} and no usable retry window.`
          : `GitHub rate limit remained active after observing HTTP ${String(response.status)}; retry after ${String(Math.ceil(delayMs / 1000))}s exceeds the run budget.`,
        { status: response.status, stage, target: url },
      );
    }
  };

  const requestJson = async (
    path: string,
    options: RequestOptions = {},
  ): Promise<GitHubJsonResponse> => {
    const url = joinUrl(input.config.apiBaseUrl, path);
    const stage = options.stage ?? "reading-github-api";
    const response = await requestResponse(
      url,
      "site",
      options.accept ?? "application/vnd.github+json",
      stage,
    );
    const text = await response.text();
    if (options.allowStatuses?.includes(response.status) === true) {
      return {
        status: response.status,
        headers: response.headers,
        text,
        data: undefined,
      };
    }
    if (!response.ok) {
      const excerpt = responseExcerpt(sanitize(text));
      throw error(
        `GitHub API request to ${url} failed with HTTP ${String(response.status)}${excerpt.length === 0 ? "." : `: ${excerpt}`}`,
        { status: response.status, stage, target: url },
      );
    }
    if (text.trim().length === 0) {
      return {
        status: response.status,
        headers: response.headers,
        text,
        data: undefined,
      };
    }
    try {
      return {
        status: response.status,
        headers: response.headers,
        text,
        data: JSON.parse(text) as unknown,
      };
    } catch (cause) {
      throw error(`GitHub returned invalid JSON from ${url}.`, {
        status: response.status,
        stage,
        target: url,
        cause,
      });
    }
  };

  const requestText = async (
    path: string,
    options: RequestOptions = {},
  ): Promise<GitHubJsonResponse> => {
    const url = joinUrl(input.config.apiBaseUrl, path);
    const stage = options.stage ?? "reading-github-api";
    const response = await requestResponse(
      url,
      "site",
      options.accept ?? "application/vnd.github.raw+json",
      stage,
    );
    const text = await response.text();
    if (options.allowStatuses?.includes(response.status) === true) {
      return {
        status: response.status,
        headers: response.headers,
        text,
        data: undefined,
      };
    }
    if (!response.ok) {
      const excerpt = responseExcerpt(sanitize(text));
      throw error(
        `GitHub API request to ${url} failed with HTTP ${String(response.status)}${excerpt.length === 0 ? "." : `: ${excerpt}`}`,
        { status: response.status, stage, target: url },
      );
    }
    return {
      status: response.status,
      headers: response.headers,
      text,
      data: undefined,
    };
  };

  const requestRawText = async (
    url: string,
    options: RequestOptions = {},
  ): Promise<GitHubJsonResponse> => {
    const stage = options.stage ?? "reading-github-raw";
    const response = await requestResponse(url, "site", "*/*", stage);
    const text = await response.text();
    if (options.allowStatuses?.includes(response.status) === true) {
      return {
        status: response.status,
        headers: response.headers,
        text,
        data: undefined,
      };
    }
    if (!response.ok) {
      const excerpt = responseExcerpt(sanitize(text));
      throw error(
        `GitHub raw request to ${url} failed with HTTP ${String(response.status)}${excerpt.length === 0 ? "." : `: ${excerpt}`}`,
        { status: response.status, stage, target: url },
      );
    }
    return {
      status: response.status,
      headers: response.headers,
      text,
      data: undefined,
    };
  };

  const fetchMedia = async (
    candidate: CleanContentMediaCandidate,
  ): Promise<{ readonly body: Blob; readonly mediaType: string }> => {
    const response = await requestResponse(
      candidate.url,
      "media",
      "*/*",
      "downloading-media",
    );
    if (response.status !== 200) {
      await response.body?.cancel();
      throw error(`Media source returned HTTP ${String(response.status)}.`, {
        status: response.status,
        stage: "downloading-media",
        target: candidate.url,
      });
    }
    if (response.body === null) {
      throw error("Media response has no byte content.", {
        status: response.status,
        stage: "downloading-media",
        target: candidate.url,
      });
    }
    const contentLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > maximumMediaBytes) {
      await response.body.cancel();
      throw error(
        `The media exceeds ${String(Math.floor(maximumMediaBytes / 1024 / 1024))} MiB and was excluded from the archive.`,
        { status: 413, stage: "downloading-media", target: candidate.url },
      );
    }

    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    try {
      while (true) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > maximumMediaBytes) {
          await reader.cancel();
          throw error(
            `The media exceeds ${String(Math.floor(maximumMediaBytes / 1024 / 1024))} MiB and was excluded from the archive.`,
            { status: 413, stage: "downloading-media", target: candidate.url },
          );
        }
        chunks.push(chunk.value);
      }
    } finally {
      reader.releaseLock();
    }

    const bytes = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
    const headerMediaType = response.headers
      .get("content-type")
      ?.split(";", 1)[0]
      ?.trim();
    const mediaType =
      headerMediaType !== undefined &&
      /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/u.test(headerMediaType)
        ? headerMediaType
        : (candidate.mediaType ?? "application/octet-stream");
    let bodyText: string | undefined;
    const lowerMedia = mediaType.toLowerCase();
    if (
      lowerMedia.includes("html") ||
      lowerMedia.includes("json") ||
      lowerMedia.startsWith("text/") ||
      bytes.byteLength < 4096
    ) {
      bodyText = new TextDecoder("utf-8", { fatal: false }).decode(
        bytes.subarray(0, 4096),
      );
    }
    const validation = validateMediaResponse(candidate, mediaType, bodyText);
    if (!validation.ok) {
      throw error(
        validation.reason ?? "The media response could not be archived.",
        {
          status: response.status,
          stage: "downloading-media",
          target: candidate.url,
        },
      );
    }
    return {
      body: new Blob([bytes], { type: mediaType }),
      mediaType,
    };
  };

  return {
    config: input.config,
    authMode: auth.mode,
    apiUrl(path) {
      return joinUrl(input.config.apiBaseUrl, path);
    },
    rawFileUrl(owner, repo, ref, path) {
      const encodedRef = ref
        .split("/")
        .map((segment) => encodeURIComponent(segment))
        .join("/");
      const prefix = `${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodedRef}`;
      const suffix = encodePath(path);
      return joinUrl(
        input.config.rawBaseUrl,
        suffix.length === 0 ? prefix : `${prefix}/${suffix}`,
      );
    },
    webRepositoryUrl(owner, repo) {
      return joinUrl(
        input.config.webBaseUrl,
        `${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`,
      );
    },
    sanitize,
    requestJson,
    requestText,
    requestRawText,
    fetchMedia,
  };
}

export function credentialedOrigins(config: GitHubBinConfig): {
  readonly api: string;
  readonly raw: string;
} {
  return {
    api: new URL(config.apiBaseUrl).origin,
    raw: new URL(config.rawBaseUrl).origin,
  };
}
