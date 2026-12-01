import { Buffer } from "node:buffer";

import {
  classifyAbortCause,
  cleanContent,
  sourceTimeFrom,
  validateMediaResponse,
  type ArchiveItemSubmissionInput,
  type CleanContentMediaCandidate,
  type CleanContentResult,
  type ManualRunAbortCause,
} from "@binny/source-adapter-sdk";
import { parseFeed } from "@rowanmanning/feed-parser";

type FeedParserJson = ReturnType<ReturnType<typeof parseFeed>["toJSON"]>;
type FeedParserItem = ReturnType<typeof parseFeed>["items"][number];
type FeedParserElement = FeedParserItem["element"];
type SourceTime = NonNullable<ArchiveItemSubmissionInput["sourcePublishedAt"]>;

export type ParsedFeedItem = FeedParserJson["items"][number] & {
  readonly contentType?: string;
  readonly descriptionType?: string;
  readonly rawPublished?: string;
  readonly rawModified?: string;
  readonly sourcePublishedAt: SourceTime | null;
  readonly sourceModifiedAt: SourceTime | null;
};

export type ParsedFeed = Omit<FeedParserJson, "items"> & {
  readonly items: ParsedFeedItem[];
};

export interface FeedDefinition {
  readonly id: string;
  readonly url: string;
  readonly title?: string | undefined;
  readonly bodyField?: "auto" | "content" | "summary" | undefined;
  readonly githubApiBaseUrl?: string | undefined;
}

export interface FeedValidators {
  readonly etag?: string | undefined;
  readonly lastModified?: string | undefined;
}

export type FeedRequestResult =
  | {
      readonly status: "not-modified";
      readonly validators: FeedValidators;
    }
  | {
      readonly status: "ok";
      readonly feed: ParsedFeed;
      readonly validators: FeedValidators;
    };

export class FeedRequestError extends Error {
  readonly statusCode: number | undefined;
  readonly stage: string | undefined;
  readonly target: string | undefined;
  readonly abortCause: ManualRunAbortCause | undefined;

  constructor(
    message: string,
    statusCode?: number,
    cause?: unknown,
    diagnostics?: {
      readonly stage?: string | undefined;
      readonly target?: string | undefined;
      readonly abortCause?: ManualRunAbortCause | undefined;
    },
  ) {
    super(message, { cause });
    this.name = "FeedRequestError";
    this.statusCode = statusCode;
    this.stage = diagnostics?.stage;
    this.target = diagnostics?.target;
    this.abortCause = diagnostics?.abortCause;
  }
}

const maximumFeedBytes = 10 * 1024 * 1024;
const maximumMediaBytes = 32 * 1024 * 1024;
const fetchTimeoutMs = 20_000;
const feedAccept =
  "application/atom+xml, application/rss+xml, application/xml, text/xml, application/*+xml;q=0.9, */*;q=0.8";

function atomTextConstructType(
  item: FeedParserItem,
  name: "content" | "summary",
): string | undefined {
  const construct = item.element.findElementWithName(name);
  if (construct === null) return undefined;
  return construct.getAttribute("type")?.trim().toLowerCase() || "text";
}

function atomTextConstructValue(
  item: FeedParserItem,
  name: "content" | "summary",
): string | null {
  const construct = item.element.findElementWithName(name);
  if (construct === null) return null;
  if (atomTextConstructType(item, name) === "xhtml") {
    const div = construct.findElementWithName("div");
    if (div !== null) return div.children.map(serializeXhtmlChild).join("");
  }
  return construct.textContent;
}

function rawDateText(item: FeedParserItem, name: string): string | undefined {
  // Read XML text before feed-parser's Date conversion drops offsets and applies fallbacks.
  const value = item.element.findElementWithName(name)?.textContent.trim();
  return value === undefined || value.length === 0 ? undefined : value;
}

function sourceTime(value: string | undefined): SourceTime | null {
  if (value === undefined) return null;
  // Normalize RFC 822 "UT" zone alias to "UTC" before delegating to the SDK parser.
  const normalized = value.trim().replace(/\s+UT$/iu, " UTC");
  return sourceTimeFrom(normalized);
}

function rssSourceTimes(item: FeedParserItem): {
  readonly sourcePublishedAt: SourceTime | null;
  readonly sourceModifiedAt: SourceTime | null;
} {
  const pubDate = rawDateText(item, "pubdate");
  const legacyDate = rawDateText(item, "date");
  const explicitModified =
    rawDateText(item, "updated") ?? rawDateText(item, "modified");
  // RSS/DC date records a general date and does not establish when the item was modified.
  return {
    sourcePublishedAt: sourceTime(pubDate ?? legacyDate),
    sourceModifiedAt: sourceTime(explicitModified),
  };
}

function atomSourceTimes(item: FeedParserItem): {
  readonly rawPublished?: string;
  readonly rawModified?: string;
  readonly sourcePublishedAt: SourceTime | null;
  readonly sourceModifiedAt: SourceTime | null;
} {
  const rawPublished =
    rawDateText(item, "published") ?? rawDateText(item, "issued");
  const rawModified =
    rawDateText(item, "modified") ?? rawDateText(item, "updated");
  return {
    ...(rawPublished === undefined ? {} : { rawPublished }),
    ...(rawModified === undefined ? {} : { rawModified }),
    sourcePublishedAt: sourceTime(rawPublished),
    sourceModifiedAt: sourceTime(rawModified),
  };
}

function parsedRssItem(item: FeedParserItem): ParsedFeedItem {
  const value = item.toJSON();
  const encodedContent = item.element.findElementWithName("encoded");
  const description = item.element.findElementWithName("description");
  return {
    ...value,
    ...rssSourceTimes(item),
    content:
      encodedContent?.namespace === "content" &&
      encodedContent.textContent.length > 0
        ? encodedContent.textContent
        : value.content,
    description: description?.textContent || value.description,
  };
}

function serializeXhtmlChild(child: string | FeedParserElement): string {
  if (typeof child === "string") return htmlText(child);
  const attributes = Object.entries(child.attributes)
    .map(
      ([name, value]) =>
        ` ${name}="${htmlText(value).replaceAll('"', "&quot;")}"`,
    )
    .join("");
  const content = child.children.map(serializeXhtmlChild).join("");
  return `<${child.name}${attributes}>${content}</${child.name}>`;
}

function parsedFeedWithBodyTypes(source: string): ParsedFeed {
  const parsed = parseFeed(source);
  const json = parsed.toJSON();
  if (parsed.meta.type === "rss") {
    return { ...json, items: parsed.items.map(parsedRssItem) };
  }
  if (parsed.meta.type !== "atom") {
    return {
      ...json,
      items: parsed.items.map((item) => ({
        ...item.toJSON(),
        sourcePublishedAt: null,
        sourceModifiedAt: null,
      })),
    };
  }
  return {
    ...json,
    items: parsed.items.map((item) => {
      const value = item.toJSON();
      const contentType = atomTextConstructType(item, "content");
      const descriptionType = atomTextConstructType(item, "summary");
      return {
        ...value,
        ...atomSourceTimes(item),
        content: atomTextConstructValue(item, "content"),
        description:
          atomTextConstructValue(item, "summary") ?? value.description,
        ...(contentType === undefined ? {} : { contentType }),
        ...(descriptionType === undefined ? {} : { descriptionType }),
      };
    }),
  };
}

function htmlText(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;");
}

function isAtomTextConstruct(type: string | undefined): boolean {
  return type === "text" || type === "text/plain";
}

function isAtomXhtmlConstruct(type: string | undefined): boolean {
  return type === "xhtml" || type === "application/xhtml+xml";
}

function responseValidators(response: Response): FeedValidators {
  const etag = response.headers.get("etag") ?? undefined;
  const lastModified = response.headers.get("last-modified") ?? undefined;
  return {
    ...(etag === undefined ? {} : { etag }),
    ...(lastModified === undefined ? {} : { lastModified }),
  };
}

function createRequestSignal(signal: AbortSignal): {
  readonly timeoutSignal: AbortSignal;
  readonly signal: AbortSignal;
} {
  const timeoutSignal = AbortSignal.timeout(fetchTimeoutMs);
  return {
    timeoutSignal,
    signal: AbortSignal.any([signal, timeoutSignal]),
  };
}

function throwClassifiedFeedError(
  error: unknown,
  input: {
    readonly signal: AbortSignal;
    readonly timeoutSignal: AbortSignal;
    readonly stage: string;
    readonly target: string;
    readonly timeoutMessage: string;
    readonly abortedMessage: string;
    readonly fallbackMessage: string;
  },
): never {
  const abortCause = classifyAbortCause({
    error,
    signal: input.signal,
    timeoutSignal: input.timeoutSignal,
  });
  if (
    abortCause === "user_cancelled" ||
    abortCause === "action_budget_exhausted"
  ) {
    throw input.signal.reason ?? error;
  }
  const message =
    abortCause === "source_request_timeout"
      ? input.timeoutMessage
      : abortCause === "unknown"
        ? input.abortedMessage
        : input.fallbackMessage;
  throw new FeedRequestError(message, undefined, error, {
    stage: input.stage,
    target: input.target,
    ...(abortCause === undefined ? {} : { abortCause }),
  });
}

async function readLimitedText(
  response: Response,
  maximumBytes = maximumFeedBytes,
  contentName = "RSS/Atom feed",
  abortContext?: {
    readonly url: string;
    readonly signal: AbortSignal;
    readonly timeoutSignal: AbortSignal;
  },
): Promise<string> {
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maximumBytes) {
    await response.body?.cancel();
    throw new FeedRequestError(
      `${contentName} exceeds ${Math.floor(maximumBytes / 1024 / 1024)} MiB. The response body was not read.`,
      413,
      undefined,
      abortContext === undefined
        ? undefined
        : { stage: "fetching-feed", target: abortContext.url },
    );
  }

  if (response.body === null) {
    throw new FeedRequestError(
      "The RSS/Atom feed response has no body.",
      response.status,
      undefined,
      abortContext === undefined
        ? undefined
        : { stage: "fetching-feed", target: abortContext.url },
    );
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (error) {
        if (abortContext !== undefined) {
          throwClassifiedFeedError(error, {
            signal: abortContext.signal,
            timeoutSignal: abortContext.timeoutSignal,
            stage: "fetching-feed",
            target: abortContext.url,
            timeoutMessage: `Feed response timed out after ${String(fetchTimeoutMs)}ms.`,
            abortedMessage: "Feed response was aborted for an unknown reason.",
            fallbackMessage: "The RSS/Atom feed request did not complete.",
          });
        }
        throw new FeedRequestError(
          "The RSS/Atom feed request did not complete.",
          undefined,
          error,
        );
      }
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maximumBytes) {
        await reader.cancel();
        throw new FeedRequestError(
          `${contentName} exceeds ${Math.floor(maximumBytes / 1024 / 1024)} MiB. The response body was not read.`,
          413,
          undefined,
          abortContext === undefined
            ? undefined
            : { stage: "fetching-feed", target: abortContext.url },
        );
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }

  const bytes = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));
  const contentType = response.headers.get("content-type") ?? "";
  const charset = /charset\s*=\s*["']?([^;"'\s]+)/iu.exec(contentType)?.[1];
  try {
    return new TextDecoder(charset ?? "utf-8", { fatal: true }).decode(bytes);
  } catch (error) {
    throw new FeedRequestError(
      `${contentName} uses an unrecognized text encoding.`,
      response.status,
      error,
      abortContext === undefined
        ? undefined
        : { stage: "fetching-feed", target: abortContext.url },
    );
  }
}

export async function requestFeed(
  url: string,
  validators: FeedValidators,
  signal: AbortSignal,
): Promise<FeedRequestResult> {
  const headers = new Headers({
    accept: feedAccept,
    "user-agent": "Binny RSS sourceAdapter/1.0",
  });
  if (validators.etag !== undefined) {
    headers.set("if-none-match", validators.etag);
  }
  if (validators.lastModified !== undefined) {
    headers.set("if-modified-since", validators.lastModified);
  }

  const request = createRequestSignal(signal);
  let response: Response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers,
      signal: request.signal,
    });
  } catch (error) {
    throwClassifiedFeedError(error, {
      signal,
      timeoutSignal: request.timeoutSignal,
      stage: "fetching-feed",
      target: url,
      timeoutMessage: `Feed request timed out after ${String(fetchTimeoutMs)}ms.`,
      abortedMessage: "Feed request was aborted for an unknown reason.",
      fallbackMessage: "The RSS/Atom feed request did not complete.",
    });
  }

  const responseHeaders = responseValidators(response);
  if (response.status === 304) {
    return { status: "not-modified", validators: responseHeaders };
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new FeedRequestError(
      `The RSS/Atom feed returned HTTP ${response.status}.`,
      response.status,
      undefined,
      { stage: "fetching-feed", target: url },
    );
  }

  const source = await readLimitedText(
    response,
    maximumFeedBytes,
    "RSS/Atom feed",
    {
      url,
      signal,
      timeoutSignal: request.timeoutSignal,
    },
  );
  try {
    return {
      status: "ok",
      feed: parsedFeedWithBodyTypes(source),
      validators: responseHeaders,
    };
  } catch (error) {
    if (error instanceof FeedRequestError) throw error;
    throw new FeedRequestError(
      "Could not parse the response as an RSS/Atom feed.",
      response.status,
      error,
      { stage: "fetching-feed", target: url },
    );
  }
}

export async function fetchMedia(
  candidateOrUrl: CleanContentMediaCandidate | string,
  fallbackOrSignal?: string | AbortSignal,
  maybeSignal?: AbortSignal,
): Promise<{ readonly body: Blob; readonly mediaType: string }> {
  const isCandidateObject = typeof candidateOrUrl !== "string";
  const url = isCandidateObject ? candidateOrUrl.url : candidateOrUrl;
  const fallbackMediaType = isCandidateObject
    ? candidateOrUrl.mediaType
    : typeof fallbackOrSignal === "string"
      ? fallbackOrSignal
      : undefined;
  const signal =
    fallbackOrSignal instanceof AbortSignal
      ? fallbackOrSignal
      : maybeSignal instanceof AbortSignal
        ? maybeSignal
        : new AbortController().signal;

  const request = createRequestSignal(signal);
  let response: Response;
  try {
    response = await fetch(url, {
      method: "GET",
      headers: { accept: "*/*", "user-agent": "Binny RSS sourceAdapter/1.0" },
      signal: request.signal,
    });
  } catch (error) {
    throwClassifiedFeedError(error, {
      signal,
      timeoutSignal: request.timeoutSignal,
      stage: "downloading-media",
      target: url,
      timeoutMessage: `Media request timed out after ${String(fetchTimeoutMs)}ms.`,
      abortedMessage: "Media request was aborted for an unknown reason.",
      fallbackMessage: "The media request did not complete.",
    });
  }
  if (response.status !== 200) {
    await response.body?.cancel();
    throw new FeedRequestError(
      `The media source returned HTTP ${response.status}.`,
      response.status,
      undefined,
      { stage: "downloading-media", target: url },
    );
  }
  if (response.body === null) {
    throw new FeedRequestError(
      "The media response contains no bytes.",
      response.status,
      undefined,
      { stage: "downloading-media", target: url },
    );
  }

  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > maximumMediaBytes) {
    await response.body.cancel();
    throw new FeedRequestError(
      "The media exceeds 32 MiB and was excluded from the archive.",
      413,
      undefined,
      { stage: "downloading-media", target: url },
    );
  }

  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      let chunk: ReadableStreamReadResult<Uint8Array>;
      try {
        chunk = await reader.read();
      } catch (error) {
        throwClassifiedFeedError(error, {
          signal,
          timeoutSignal: request.timeoutSignal,
          stage: "downloading-media",
          target: url,
          timeoutMessage: `Media stream timed out after ${String(fetchTimeoutMs)}ms.`,
          abortedMessage: "Media stream was aborted for an unknown reason.",
          fallbackMessage: "The media request did not complete.",
        });
      }
      if (chunk.done) break;
      size += chunk.value.byteLength;
      if (size > maximumMediaBytes) {
        await reader.cancel();
        throw new FeedRequestError(
          "The media exceeds 32 MiB and was excluded from the archive.",
          413,
          undefined,
          { stage: "downloading-media", target: url },
        );
      }
      chunks.push(chunk.value);
    }
  } finally {
    reader.releaseLock();
  }

  const headerMediaType = response.headers
    .get("content-type")
    ?.split(";", 1)[0]
    ?.trim();
  const mediaType =
    headerMediaType !== undefined &&
    /^[\w!#$&^.+-]+\/[\w!#$&^.+-]+$/u.test(headerMediaType)
      ? headerMediaType
      : (fallbackMediaType ?? "application/octet-stream");
  const bytes = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk)));

  const candidate: CleanContentMediaCandidate = isCandidateObject
    ? candidateOrUrl
    : {
        url,
        kind: "attachment",
        mediaType: fallbackMediaType,
      };

  let bodyText: string | undefined;
  if (
    mediaType === "text/html" ||
    mediaType === "application/xhtml+xml" ||
    mediaType === "application/json" ||
    mediaType.endsWith("+json")
  ) {
    try {
      bodyText = bytes.toString("utf8");
    } catch {
      // Body is not text
    }
  }

  const validation = validateMediaResponse(candidate, mediaType, bodyText);
  if (!validation.ok) {
    throw new FeedRequestError(
      validation.reason ??
        `Media at ${url} returned an unsupported content type.`,
      response.status,
    );
  }

  return {
    body: new Blob([bytes], { type: mediaType }),
    mediaType,
  };
}

function httpUrl(value: string, baseUrl: string): string | undefined {
  try {
    const url = new URL(value, baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    url.username = "";
    url.password = "";
    return url.href;
  } catch {
    return undefined;
  }
}

export interface PreparedFeedItem {
  readonly bodySource: "content" | "summary" | "github-release" | "none";
  readonly bodyType: string;
  readonly cleanResult: CleanContentResult;
  readonly isComplete: boolean;
  readonly missingReason?: string | undefined;
}

function extractExtraMedia(item: ParsedFeedItem): CleanContentMediaCandidate[] {
  const extraMedia: CleanContentMediaCandidate[] = [];
  for (const media of item.media) {
    if (media.url) {
      extraMedia.push({
        url: media.url,
        kind: "attachment",
        mediaType: media.mimeType ?? undefined,
        title: media.title ?? undefined,
      });
    }
  }
  if (item.image?.url) {
    extraMedia.push({
      url: item.image.url,
      kind: "attachment",
      title: item.image.title ?? undefined,
    });
  }
  return extraMedia;
}

/** Cleans a Markdown body (such as official GitHub Release notes) while retaining entry attachments. */
export function prepareMarkdownBody(
  markdown: string,
  baseUrl: string,
  item: ParsedFeedItem,
): PreparedFeedItem {
  const extraMedia = extractExtraMedia(item);
  const cleaned = cleanContent(markdown, {
    baseUrl,
    format: "markdown",
    extraMedia,
  });
  const isEmpty =
    cleaned.text.trim().length === 0 && cleaned.media.length === 0;
  if (isEmpty) {
    return {
      bodySource: "github-release",
      bodyType: "markdown",
      cleanResult: cleaned,
      isComplete: false,
      missingReason:
        "The GitHub release has no readable release notes or body.",
    };
  }
  return {
    bodySource: "github-release",
    bodyType: "markdown",
    cleanResult: cleaned,
    isComplete: true,
  };
}

export function prepareFeedItem(
  feed: FeedDefinition,
  item: ParsedFeedItem,
  baseUrl: string,
): PreparedFeedItem {
  const mode = feed.bodyField ?? "auto";
  const extraMedia = extractExtraMedia(item);

  const hasContent =
    item.content !== null &&
    item.content !== undefined &&
    item.content.trim().length > 0;
  const hasDescription =
    item.description !== null &&
    item.description !== undefined &&
    item.description.trim().length > 0;

  if (mode === "summary") {
    if (!hasDescription && !hasContent) {
      const emptyResult = cleanContent("", {
        baseUrl,
        format: "text",
        extraMedia,
      });
      return {
        bodySource: "none",
        bodyType: "text",
        cleanResult: emptyResult,
        isComplete: false,
        missingReason: "The feed entry has no readable body or summary.",
      };
    }
    const raw = hasDescription ? item.description! : item.content!;
    const type = hasDescription
      ? (item.descriptionType ?? "html")
      : (item.contentType ?? "html");
    const format = isAtomTextConstruct(type)
      ? "text"
      : isAtomXhtmlConstruct(type)
        ? "xhtml"
        : "html";
    const cleaned = cleanContent(raw, { baseUrl, format, extraMedia });
    const isEmpty =
      cleaned.text.trim().length === 0 && cleaned.media.length === 0;
    if (isEmpty) {
      return {
        bodySource: "summary",
        bodyType: type,
        cleanResult: cleaned,
        isComplete: false,
        missingReason: "The feed entry has no readable body or summary.",
      };
    }
    return {
      bodySource: "summary",
      bodyType: type,
      cleanResult: cleaned,
      isComplete: true,
    };
  }

  if (mode === "content") {
    if (!hasContent) {
      const emptyResult = cleanContent("", {
        baseUrl,
        format: "text",
        extraMedia,
      });
      return {
        bodySource: "none",
        bodyType: "text",
        cleanResult: emptyResult,
        isComplete: false,
        missingReason:
          "The feed configuration requires a content field, but this entry does not provide one.",
      };
    }
    const raw = item.content!;
    const type = item.contentType ?? "html";
    const format = isAtomTextConstruct(type)
      ? "text"
      : isAtomXhtmlConstruct(type)
        ? "xhtml"
        : "html";
    const cleaned = cleanContent(raw, { baseUrl, format, extraMedia });
    const isEmpty =
      cleaned.text.trim().length === 0 && cleaned.media.length === 0;
    if (isEmpty) {
      return {
        bodySource: "content",
        bodyType: type,
        cleanResult: cleaned,
        isComplete: false,
        missingReason: "The feed entry has no readable body or summary.",
      };
    }
    return {
      bodySource: "content",
      bodyType: type,
      cleanResult: cleaned,
      isComplete: true,
    };
  }

  // mode === "auto"
  if (hasContent) {
    const raw = item.content!;
    const type = item.contentType ?? "html";
    const format = isAtomTextConstruct(type)
      ? "text"
      : isAtomXhtmlConstruct(type)
        ? "xhtml"
        : "html";
    const cleaned = cleanContent(raw, { baseUrl, format, extraMedia });
    const isEmpty =
      cleaned.text.trim().length === 0 && cleaned.media.length === 0;
    if (!isEmpty) {
      return {
        bodySource: "content",
        bodyType: type,
        cleanResult: cleaned,
        isComplete: true,
      };
    }
  }

  if (hasDescription) {
    const raw = item.description!;
    const type = item.descriptionType ?? "html";
    const format = isAtomTextConstruct(type)
      ? "text"
      : isAtomXhtmlConstruct(type)
        ? "xhtml"
        : "html";
    const cleaned = cleanContent(raw, { baseUrl, format, extraMedia });
    const isEmpty =
      cleaned.text.trim().length === 0 && cleaned.media.length === 0;
    if (isEmpty) {
      return {
        bodySource: "summary",
        bodyType: type,
        cleanResult: cleaned,
        isComplete: false,
        missingReason: "The feed entry has no readable body or summary.",
      };
    }
    return {
      bodySource: "summary",
      bodyType: type,
      cleanResult: cleaned,
      isComplete: true,
    };
  }

  const emptyResult = cleanContent("", {
    baseUrl,
    format: "text",
    extraMedia,
  });
  return {
    bodySource: "none",
    bodyType: "text",
    cleanResult: emptyResult,
    isComplete: false,
    missingReason: "The feed entry has no readable body or summary.",
  };
}

export function stableEntryIdentity(
  item: ParsedFeedItem,
  baseUrl?: string,
):
  | { readonly kind: "id"; readonly value: string }
  | { readonly kind: "url"; readonly value: string }
  | undefined {
  const id = item.id?.trim();
  if (id !== undefined && id.length > 0) return { kind: "id", value: id };
  if (item.url === null) return undefined;
  const url = httpUrl(item.url, baseUrl ?? item.url);
  if (url === undefined) return undefined;
  return { kind: "url", value: url };
}

export function normalizeMediaUrl(
  value: string,
  baseUrl: string,
): string | undefined {
  return httpUrl(value, baseUrl);
}
