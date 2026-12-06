import { createHash } from "node:crypto";

import {
  archiveResourceManifest,
  cleanContent,
  type ArchiveResourceMetadata,
  type ArchiveResourceReference,
  type BinContext,
  type CleanContentMediaCandidate,
  type CleanContentResult,
} from "@boringparts/binny-sdk";

import type { GitHubClient } from "./client.ts";
import type { GitHubBinConfig } from "./config.ts";

const badgeHosts = new Set([
  "img.shields.io",
  "shields.io",
  "badgen.net",
  "flat.badgen.net",
  "badge.fury.io",
  "codecov.io",
  "coveralls.io",
  "pepy.tech",
  "isitmaintained.com",
  "depfu.com",
  "star-history.com",
]);

const displayQueryParameters = new Set([
  "raw",
  "sanitize",
  "width",
  "height",
  "w",
  "h",
  "size",
  "s",
  "fit",
  "auto",
  "dpr",
]);

function parseUrl(value: string): URL | undefined {
  try {
    return new URL(value.trim());
  } catch {
    return undefined;
  }
}

type MarkdownPart = {
  readonly fenced: boolean;
  readonly text: string;
};

/**
 * Splits Markdown into prose and fenced-code parts. Transformations that target
 * badges or media links must leave fenced code byte-for-byte unchanged.
 */
function splitFencedCodeParts(markdown: string): MarkdownPart[] {
  const parts: MarkdownPart[] = [];
  const lines = markdown.split("\n");
  let buffer: string[] = [];
  let fence: { readonly marker: string; readonly length: number } | undefined;

  const flush = (fenced: boolean): void => {
    if (buffer.length === 0) return;
    parts.push({ fenced, text: buffer.join("") });
    buffer = [];
  };

  for (const [index, line] of lines.entries()) {
    const lineText = index === lines.length - 1 ? line : `${line}\n`;
    if (fence === undefined) {
      const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/u.exec(line);
      if (opening !== null) {
        flush(false);
        fence = { marker: opening[1]![0]!, length: opening[1]!.length };
      }
      buffer.push(lineText);
      continue;
    }

    buffer.push(lineText);
    const closing = /^ {0,3}(`{3,}|~{3,})\s*$/u.exec(line);
    if (
      closing !== null &&
      closing[1]![0] === fence.marker &&
      closing[1]!.length >= fence.length
    ) {
      fence = undefined;
      flush(true);
    }
  }
  if (buffer.length > 0) flush(fence !== undefined);
  return parts;
}

function transformMarkdownProse(
  markdown: string,
  transform: (prose: string) => string,
): string {
  return splitFencedCodeParts(markdown)
    .map((part) => (part.fenced ? part.text : transform(part.text)))
    .join("");
}

function parseBadgeUrl(value: string): URL | undefined {
  const direct = parseUrl(value);
  if (direct !== undefined) return direct;
  try {
    return new URL(value.trim(), "https://github.com");
  } catch {
    return undefined;
  }
}

/**
 * Recognizes dynamic status badges that should never be downloaded as archive
 * media. Static diagrams served from the same hosts are not matched.
 */
export function isDynamicBadgeUrl(value: string): boolean {
  const url = parseBadgeUrl(value);
  if (url === undefined) return false;
  const host = url.hostname.toLowerCase();
  const path = url.pathname.toLowerCase();

  if (badgeHosts.has(host)) {
    if (host === "star-history.com") return path.startsWith("/badge");
    return true;
  }
  if (host === "sonarcloud.io") return path.includes("/api/project_badges/");
  if (host === "snyk.io") return path.includes("/test/github/");
  if (host === "readthedocs.org") {
    return /^\/projects\/[^/]+\/badge/u.test(path);
  }
  if (host === "huggingface.co") {
    return path.startsWith("/datasets/huggingface/badges");
  }

  // GitHub Actions workflow status badges are dynamic even on a configured
  // web base URL, so the path rule is intentionally host-independent.
  return (
    /^\/[^/]+\/[^/]+\/actions\/workflows\/[^/]+\/badge\.svg$/u.test(path) ||
    /^\/[^/]+\/[^/]+\/workflows\/[^/]+\/badge\.svg$/u.test(path)
  );
}

function htmlAttribute(attributes: string, name: string): string | undefined {
  const match = new RegExp(
    `(?:^|\\s)${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`,
    "iu",
  ).exec(attributes);
  return match?.[1] ?? match?.[2] ?? match?.[3];
}

/**
 * Removes dynamic badge images before media extraction. Nesting links keep a
 * meaningful text link while standalone badge images disappear entirely.
 */
export function stripDynamicBadgeMarkup(markdown: string): string {
  return transformMarkdownProse(markdown, stripDynamicBadgeProse);
}

function stripDynamicBadgeProse(markdown: string): string {
  let result = markdown.replace(
    /<a\b([^>]*)>([\s\S]*?)<\/a>/giu,
    (match, attributes: string, content: string) => {
      const image = /<img\b([^>]*?)\/?>(?:<\/img>)?/iu.exec(content);
      if (image === null) return match;
      const src = htmlAttribute(image[1]!, "src");
      if (src === undefined || !isDynamicBadgeUrl(src)) return match;
      const remainder = content
        .replace(/<img\b[^>]*?\/?>(?:<\/img>)?/giu, "")
        .trim();
      if (remainder.length > 0) return match;
      const href = htmlAttribute(attributes, "href");
      const alt = (
        htmlAttribute(image[1]!, "alt") ??
        htmlAttribute(image[1]!, "title") ??
        ""
      ).trim();
      if (href === undefined) return "";
      return alt.length === 0 ? "" : `[${alt}](${href})`;
    },
  );

  result = result.replace(
    /\[!\[([^\]]*)\]\(\s*(<[^>]+>|[^)\s]+)(?:\s+["'][^"']*["'])?\s*\)\]\(\s*(<[^>]+>|[^)\s]+)(?:\s+["'][^"']*["'])?\s*\)/giu,
    (match, alt: string, imageUrl: string, target: string) => {
      const url = imageUrl.replace(/^<|>$/gu, "");
      if (!isDynamicBadgeUrl(url)) return match;
      const label = alt.trim();
      const targetUrl = target.replace(/^<|>$/gu, "");
      return label.length === 0 ? "" : `[${label}](${targetUrl})`;
    },
  );

  result = result.replace(
    /!\[([^\]]*)\]\(\s*(<[^>]+>|[^)\s]+)(?:\s+["'][^"']*["'])?\s*\)/giu,
    (match, _alt: string, imageUrl: string) =>
      isDynamicBadgeUrl(imageUrl.replace(/^<|>$/gu, "")) ? "" : match,
  );

  result = result.replace(
    /<img\b([^>]*?)\/?>(?:<\/img>)?/giu,
    (match, attributes: string) => {
      const src = htmlAttribute(attributes, "src");
      return src !== undefined && isDynamicBadgeUrl(src) ? "" : match;
    },
  );

  return result;
}

function rawRepositoryPrefix(
  config: Pick<GitHubBinConfig, "rawBaseUrl">,
  owner: string,
  repo: string,
  ref: string,
): string {
  const encodedRef = ref
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `${config.rawBaseUrl}/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${encodedRef}/`;
}

function rawUrlFromParts(
  config: Pick<GitHubBinConfig, "rawBaseUrl">,
  owner: string,
  repo: string,
  ref: string,
  path: string,
): string {
  const encodedPath = path
    .split("/")
    .filter((segment) => segment.length > 0)
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `${rawRepositoryPrefix(config, owner, repo, ref)}${encodedPath}`;
}

function rewriteWebBlobUrl(
  value: string,
  input: {
    readonly config: Pick<GitHubBinConfig, "rawBaseUrl" | "webBaseUrl">;
    readonly owner: string;
    readonly repo: string;
  },
): string | undefined {
  const url = parseUrl(value);
  if (url === undefined) return undefined;
  const webOrigin = new URL(input.config.webBaseUrl).origin;
  if (url.origin !== webOrigin && url.hostname !== "github.com") {
    return undefined;
  }
  const segments = url.pathname
    .split("/")
    .filter(Boolean)
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    });
  if (
    segments.length < 5 ||
    segments[0]?.toLowerCase() !== input.owner.toLowerCase() ||
    segments[1]?.toLowerCase() !== input.repo.toLowerCase() ||
    (segments[2] !== "blob" && segments[2] !== "raw")
  ) {
    return undefined;
  }

  let ref: string;
  let pathSegments: string[];
  if (
    segments[2] === "raw" &&
    segments[3] === "refs" &&
    (segments[4] === "heads" || segments[4] === "tags") &&
    segments[5] !== undefined
  ) {
    ref = segments[5]!;
    pathSegments = segments.slice(6);
  } else {
    ref = segments[3]!;
    pathSegments = segments.slice(4);
  }
  if (pathSegments.length === 0) return undefined;
  return rawUrlFromParts(
    input.config,
    input.owner,
    input.repo,
    ref,
    pathSegments.join("/"),
  );
}

/**
 * Resolves repository-relative images and GitHub web blob image links to raw
 * repository URLs, so media is downloaded as bytes rather than HTML pages.
 */
export function rewriteGitHubMarkdownMediaUrls(
  markdown: string,
  input: {
    readonly config: Pick<GitHubBinConfig, "rawBaseUrl" | "webBaseUrl">;
    readonly owner: string;
    readonly repo: string;
    readonly ref: string;
    readonly path?: string | undefined;
  },
): string {
  const rawRoot = rawRepositoryPrefix(
    input.config,
    input.owner,
    input.repo,
    input.ref,
  );
  const directorySegments =
    input.path === undefined
      ? []
      : input.path.split("/").slice(0, -1).filter(Boolean);

  /**
   * Resolves a repository-relative path and clamps excess `..` segments at the
   * repository ref root, so a document cannot escape `/<owner>/<repo>/<ref>/`.
   */
  const resolveRelative = (value: string, fromRoot: boolean): string => {
    const suffixIndex = value.search(/[?#]/u);
    const pathPart = suffixIndex === -1 ? value : value.slice(0, suffixIndex);
    const suffix = suffixIndex === -1 ? "" : value.slice(suffixIndex);
    const resolved: string[] = [];
    const segments = [
      ...(fromRoot ? [] : directorySegments),
      ...pathPart.split("/"),
    ];
    for (const segment of segments) {
      let decoded = segment;
      try {
        decoded = decodeURIComponent(segment);
      } catch {
        // Keep malformed escapes as literal path segments.
      }
      if (decoded.length === 0 || decoded === ".") continue;
      if (decoded === "..") {
        resolved.pop();
        continue;
      }
      resolved.push(segment);
    }
    return `${rawRoot}${resolved.join("/")}${suffix}`;
  };

  const resolve = (rawValue: string): string => {
    const trimmed = rawValue.trim().replace(/^<|>$/gu, "");
    if (
      trimmed.length === 0 ||
      trimmed.startsWith("data:") ||
      trimmed.startsWith("mailto:") ||
      trimmed.startsWith("tel:") ||
      trimmed.startsWith("#") ||
      trimmed.startsWith("binny://")
    ) {
      return trimmed;
    }
    if (/^https?:/iu.test(trimmed)) {
      return (
        rewriteWebBlobUrl(trimmed, {
          config: input.config,
          owner: input.owner,
          repo: input.repo,
        }) ??
        parseUrl(trimmed)?.href ??
        trimmed
      );
    }
    if (trimmed.startsWith("//")) {
      return parseUrl(`https:${trimmed}`)?.href ?? trimmed;
    }
    return trimmed.startsWith("/")
      ? resolveRelative(trimmed.slice(1), true)
      : resolveRelative(trimmed, false);
  };

  const rewrite = (value: string): string =>
    value
      .replace(
        /(!\[[^\]]*\]\()\s*(<[^>]+>|[^)\s]+)((?:\s+["'][^"']*["'])?\s*\))/giu,
        (_match, start: string, url: string, end: string) =>
          `${start}${resolve(url)}${end}`,
      )
      .replace(
        /(<img\b[^>]*?\bsrc\s*=\s*)(?:"([^"]*)"|'([^']*)'|([^\s>]+))/giu,
        (
          _match,
          start: string,
          doubleQuoted?: string,
          singleQuoted?: string,
          bare?: string,
        ) => `${start}"${resolve(doubleQuoted ?? singleQuoted ?? bare ?? "")}"`,
      );

  return transformMarkdownProse(markdown, rewrite);
}

/** Removes display-only image query parameters and GitHub theme fragments. */
export function normalizeMediaUrlForSubstantiveHash(value: string): string {
  const url = parseUrl(value);
  if (url === undefined) return value.trim();
  for (const key of Array.from(url.searchParams.keys())) {
    if (displayQueryParameters.has(key.toLowerCase())) {
      url.searchParams.delete(key);
    }
  }
  url.searchParams.sort();
  if (url.hash === "#gh-dark-mode-only" || url.hash === "#gh-light-mode-only") {
    url.hash = "";
  }
  return url.href;
}

/**
 * Computes a stable content hash for ongoing documents: display-only image
 * parameters, theme fragments, and whitespace do not change substantive content.
 */
export function computeSubstantiveHash(input: {
  readonly text: string;
  readonly markdown: string;
  readonly mediaUrls: readonly string[];
}): string {
  const canonicalMediaUrls = [
    ...new Set(input.mediaUrls.map(normalizeMediaUrlForSubstantiveHash)),
  ];
  const normalizedMarkdown = input.markdown
    .replace(
      /(!\[[^\]]*\]\()\s*(<[^>]+>|[^)\s]+)((?:\s+["'][^"']*["'])?\s*\))/giu,
      (_match, start: string, url: string, end: string) =>
        `${start}${normalizeMediaUrlForSubstantiveHash(url.replace(/^<|>$/gu, ""))}${end}`,
    )
    .replace(/\s+/gu, " ")
    .trim();
  return createHash("sha256")
    .update(
      JSON.stringify({
        normalizedText: input.text.replace(/\s+/gu, " ").trim(),
        normalizedMarkdownWithCanonicalMediaUrls: normalizedMarkdown,
        canonicalMediaUrls,
      }),
    )
    .digest("hex");
}

/** Cleans GitHub Markdown after badge removal and repository-relative media resolution. */
export function prepareGitHubMarkdown(input: {
  readonly markdown: string;
  readonly config: Pick<GitHubBinConfig, "rawBaseUrl" | "webBaseUrl">;
  readonly owner: string;
  readonly repo: string;
  readonly ref: string;
  readonly path?: string | undefined;
}): CleanContentResult {
  const withoutBadges = stripDynamicBadgeMarkup(input.markdown);
  const rewritten = rewriteGitHubMarkdownMediaUrls(withoutBadges, input);
  const rawRoot = rawRepositoryPrefix(
    input.config,
    input.owner,
    input.repo,
    input.ref,
  );
  const directory =
    input.path === undefined
      ? ""
      : input.path.split("/").slice(0, -1).join("/");
  return cleanContent(rewritten, {
    format: "markdown",
    baseUrl: `${rawRoot}${directory.length === 0 ? "" : `${directory}/`}`,
  });
}

export type GitHubMediaUploadResult = {
  readonly uploaded: ReadonlyMap<string, ArchiveResourceMetadata>;
  readonly resources: readonly ArchiveResourceReference[];
  readonly missing: readonly {
    readonly path: string;
    readonly reason: string;
  }[];
  readonly problems: readonly {
    readonly message: string;
    readonly stage: string;
    readonly target?: string | undefined;
  }[];
  readonly hasMediaFailures: boolean;
};

/** Downloads and uploads cleaned GitHub media under the shared media access policy. */
export async function uploadGitHubMedia(
  context: Pick<BinContext, "signal" | "resources" | "sourceAccess">,
  client: GitHubClient,
  cleanResult: CleanContentResult,
): Promise<GitHubMediaUploadResult> {
  const uploaded = new Map<string, ArchiveResourceMetadata>();
  const missing: { path: string; reason: string }[] = [];
  const problems: {
    message: string;
    stage: string;
    target?: string;
  }[] = [];
  const selected = new Map<string, CleanContentMediaCandidate>();

  for (const [index, rawUrl] of cleanResult.invalidMedia.entries()) {
    const reason = `The media URL is not a reachable HTTP or HTTPS URL: ${rawUrl}`;
    missing.push({ path: `media.invalid.${String(index)}`, reason });
    problems.push({
      message: reason,
      stage: "downloading-media",
      target: rawUrl,
    });
  }
  for (const candidate of cleanResult.media) {
    if (!selected.has(candidate.url)) selected.set(candidate.url, candidate);
  }

  let index = 0;
  for (const candidate of selected.values()) {
    const mediaPath = `media.${String(index)}`;
    index += 1;
    if (context.signal.aborted) throw context.signal.reason;
    try {
      const response = await client.fetchMedia(candidate);
      const result = await context.resources.upload(
        response.body,
        response.mediaType,
      );
      if (!result.ok) {
        const reason = `Media at ${candidate.url} could not be archived: ${result.error.message}`;
        missing.push({ path: mediaPath, reason });
        problems.push({
          message: reason,
          stage: "uploading-media",
          target: candidate.url,
        });
        continue;
      }
      uploaded.set(candidate.url, result.resource);
    } catch (error) {
      if (context.signal.aborted) throw context.signal.reason ?? error;
      const reason = client.sanitize(
        error instanceof Error
          ? `Media at ${candidate.url}: ${error.message}`
          : `Media at ${candidate.url} could not be retrieved or archived in this run.`,
      );
      missing.push({ path: mediaPath, reason });
      problems.push({
        message: reason,
        stage: "downloading-media",
        target: candidate.url,
      });
    }
  }

  return {
    uploaded,
    resources: [...archiveResourceManifest([...uploaded.values()])],
    missing,
    problems,
    hasMediaFailures: missing.length > 0,
  };
}
