// arXiv RSS/Atom feed fetching, pagination, truncation detection, and entry deduplication.
import { createHash } from "node:crypto";

import {
  classifyAbortCause,
  fetchSourceResponse,
  isActionCancelledReason,
  isSourceAccessBudgetExceededError,
  readFailureDiagnosticContext,
  sourceTimeFrom,
  type ManualRunAbortCause,
  type SourceAccessKind,
  type SourceAdapterContext,
} from "@binny/source-adapter-sdk";
import { parseArxivId } from "@binny/source-adapter-sdk/arxiv-paper";
import { parseFeed } from "@rowanmanning/feed-parser";

type FeedParserElement = ReturnType<
  ReturnType<
    typeof parseFeed
  >["items"][number]["element"]["findElementsWithName"]
>[number];

const feedAccept =
  "application/rss+xml, application/atom+xml, application/xml, text/xml, application/*+xml;q=0.9, */*;q=0.8";
const defaultFeedTimeoutMs = 30_000;
const maxFeedPages = 20;

export interface ArxivFeedEntry {
  readonly baseId: string;
  readonly requestedVersion: number | undefined;
  readonly versionTag: string | undefined;
  readonly absUrl: string;
  readonly absOrigin: string | undefined;
  readonly title: string | null;
  readonly announceType: string | null;
  readonly announcedDate: string | null;
  readonly publishedRaw: string | undefined;
  readonly updatedRaw: string | undefined;
  readonly categories: readonly string[];
  readonly fingerprint: string;
}

export interface ArxivFeedCoverageGap {
  readonly scope: string;
  readonly code: "feed_limit_truncated" | "feed_pagination_incomplete";
  readonly observedCount: number;
  readonly limit: number;
  readonly pageCount: number;
  readonly reason: string;
}

export type ArxivFeedFetchResult =
  | {
      readonly status: "not-modified";
      readonly etag: string | undefined;
      readonly lastModified: string | undefined;
    }
  | {
      readonly status: "ok";
      readonly etag: string | undefined;
      readonly lastModified: string | undefined;
      readonly rawItemCount: number;
      readonly pageCount: number;
      readonly entries: readonly ArxivFeedEntry[];
      readonly coverageGap: ArxivFeedCoverageGap | undefined;
    };

export class ArxivFeedRequestError extends Error {
  readonly statusCode: number | undefined;
  readonly stage: string;
  readonly target: string;
  readonly abortCause: ManualRunAbortCause | undefined;

  constructor(
    message: string,
    options: {
      readonly statusCode?: number | undefined;
      readonly stage?: string | undefined;
      readonly target: string;
      readonly abortCause?: ManualRunAbortCause | undefined;
      readonly cause?: unknown;
    },
  ) {
    super(message, { cause: options.cause });
    this.name = "ArxivFeedRequestError";
    this.statusCode = options.statusCode;
    this.stage = options.stage ?? "fetching-feed";
    this.target = options.target;
    this.abortCause = options.abortCause;
  }
}

function resolveArxivAccessGroupId(
  context: Pick<SourceAdapterContext, "config" | "sourceAccess">,
  source: SourceAccessKind,
  preferredGroupIds: readonly string[],
): string | undefined {
  if (context.sourceAccess === undefined) return undefined;
  const groups = (
    context.config as
      | {
          readonly sourceAccess?: {
            readonly groups?: Record<
              string,
              { readonly sources?: unknown } | undefined
            >;
          };
        }
      | undefined
  )?.sourceAccess?.groups;
  if (groups === undefined || groups === null || typeof groups !== "object") {
    return undefined;
  }
  const coversSource = (group: { readonly sources?: unknown } | undefined) =>
    group !== undefined &&
    group !== null &&
    typeof group === "object" &&
    Array.isArray(group.sources) &&
    group.sources.includes(source);
  for (const candidate of preferredGroupIds) {
    if (coversSource(groups[candidate])) return candidate;
  }
  for (const [candidate, group] of Object.entries(groups)) {
    if (coversSource(group)) return candidate;
  }
  return undefined;
}

export function createAdmissionWrapper(
  context: Pick<SourceAdapterContext, "config" | "sourceAccess">,
  groupId = "arxiv",
): <T>(url: string, fn: () => Promise<T>) => Promise<T> {
  const source: SourceAccessKind = "site";
  const resolvedGroupId = resolveArxivAccessGroupId(context, source, [groupId]);

  return async <T>(url: string, fn: () => Promise<T>): Promise<T> => {
    if (context.sourceAccess !== undefined && resolvedGroupId !== undefined) {
      const origin = new URL(url).origin;
      return await context.sourceAccess.withAdmission(
        { groupId: resolvedGroupId, source, origin },
        fn,
      );
    }
    return await fn();
  };
}

async function observeRateLimitIfConfigured(
  context: Pick<SourceAdapterContext, "config" | "sourceAccess">,
  url: string,
  status: number,
  retryAfter: string | null,
  groupId = "arxiv",
): Promise<void> {
  if (status !== 429 && status !== 503) return;
  const resolvedGroupId = resolveArxivAccessGroupId(context, "site", [groupId]);
  if (context.sourceAccess !== undefined && resolvedGroupId !== undefined) {
    await context.sourceAccess.observeResponse(
      { groupId: resolvedGroupId, source: "site", origin: new URL(url).origin },
      {
        status: status,
        ...(retryAfter === null ? {} : { retryAfter }),
      },
    );
  }
}

function findChildByLocalName(
  parent: FeedParserElement,
  localName: string,
): FeedParserElement | undefined {
  for (const child of parent.children) {
    if (typeof child === "string") continue;
    const lower = child.name.toLowerCase();
    if (lower === localName || lower.endsWith(`:${localName}`)) {
      return child;
    }
  }
  return undefined;
}

function findChildrenByLocalName(
  parent: FeedParserElement,
  localName: string,
): FeedParserElement[] {
  const results: FeedParserElement[] = [];
  for (const child of parent.children) {
    if (typeof child === "string") continue;
    const lower = child.name.toLowerCase();
    if (lower === localName || lower.endsWith(`:${localName}`)) {
      results.push(child);
    }
  }
  return results;
}

function extractNextPageUrl(
  feedElement: FeedParserElement,
  baseUrl: string,
): string | undefined {
  const candidates = [
    ...findChildrenByLocalName(feedElement, "link"),
    ...findChildrenByLocalName(feedElement, "channel").flatMap((channel) =>
      findChildrenByLocalName(channel, "link"),
    ),
  ];
  for (const linkEl of candidates) {
    const rel = linkEl.getAttribute("rel")?.trim().toLowerCase();
    const href = linkEl.getAttribute("href")?.trim();
    if (rel === "next" && href && href.length > 0) {
      try {
        return new URL(href, baseUrl).href;
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

function hasExplicitTruncationMarker(feedElement: FeedParserElement): boolean {
  const candidates = [
    ...findChildrenByLocalName(feedElement, "truncated"),
    ...findChildrenByLocalName(feedElement, "channel").flatMap((channel) =>
      findChildrenByLocalName(channel, "truncated"),
    ),
  ];
  return candidates.some((el) => {
    const text = el.textContent.trim().toLowerCase();
    return text === "true" || text === "1" || text === "yes";
  });
}

function extractCalendarDateInSourceZone(
  rawDate: string | undefined,
): string | null {
  if (!rawDate) return null;
  const parsed = sourceTimeFrom(rawDate);
  if (parsed === null) return null;
  const match = /^(\d{4}-\d{2}-\d{2})/u.exec(parsed.value);
  return match?.[1] ?? null;
}

function inferAnnounceType(
  itemElement: FeedParserElement,
  title: string | null,
): string | null {
  const announceEl = findChildByLocalName(itemElement, "announce_type");
  const explicit = announceEl?.textContent.trim();
  if (explicit && explicit.length > 0) {
    return explicit;
  }
  if (title !== null) {
    if (/\bREPLACE-CROSS\b/iu.test(title)) return "replace-cross";
    if (/\bCROSS\s*LIST\b/iu.test(title)) return "cross";
    if (/\bUPDATED\b|\bREPLACE\b/iu.test(title)) return "replace";
  }
  return null;
}

function computeEntryFingerprint(entry: {
  readonly baseId: string;
  readonly versionTag: string | undefined;
  readonly announceType: string | null;
  readonly title: string | null;
  readonly publishedRaw: string | undefined;
  readonly updatedRaw: string | undefined;
  readonly categories: readonly string[];
}): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        baseId: entry.baseId,
        versionTag: entry.versionTag ?? null,
        announceType: entry.announceType,
        title: entry.title,
        publishedRaw: entry.publishedRaw ?? null,
        updatedRaw: entry.updatedRaw ?? null,
        categories: [...entry.categories].sort(),
      }),
    )
    .digest("hex");
}

function resolveArxivItemFromFeed(
  item: ReturnType<typeof parseFeed>["items"][number],
  channelPubDateRaw: string | undefined,
  defaultArxivBaseUrl: string,
): Omit<ArxivFeedEntry, "fingerprint"> | null {
  const idCandidates = [
    item.url,
    item.id,
    findChildByLocalName(item.element, "link")?.textContent.trim(),
    findChildByLocalName(item.element, "guid")?.textContent.trim(),
    findChildByLocalName(item.element, "identifier")?.textContent.trim(),
  ].filter((value): value is string =>
    Boolean(value && value.trim().length > 0),
  );

  let parsedId: ReturnType<typeof parseArxivId> = null;
  let absOrigin: string | undefined;
  for (const candidate of idCandidates) {
    const parsed = parseArxivId(candidate);
    if (parsed !== null) {
      parsedId = parsed;
      if (/^https?:\/\//iu.test(candidate)) {
        try {
          absOrigin = new URL(candidate).origin;
        } catch {
          absOrigin = undefined;
        }
      }
      break;
    }
  }

  if (parsedId === null) return null;

  const publishedRaw =
    findChildByLocalName(item.element, "pubdate")?.textContent.trim() ??
    findChildByLocalName(item.element, "published")?.textContent.trim() ??
    findChildByLocalName(item.element, "date")?.textContent.trim() ??
    channelPubDateRaw;
  const updatedRaw = findChildByLocalName(
    item.element,
    "updated",
  )?.textContent.trim();

  const announcedDate = extractCalendarDateInSourceZone(publishedRaw);
  const announceType = inferAnnounceType(item.element, item.title);

  const categories: string[] = [];
  for (const cat of item.categories) {
    const term = cat.term.trim();
    if (term.length > 0 && !categories.includes(term)) {
      categories.push(term);
    }
  }
  for (const catEl of findChildrenByLocalName(item.element, "category")) {
    const term = (catEl.getAttribute("term") ?? catEl.textContent).trim();
    if (term.length > 0 && !categories.includes(term)) {
      categories.push(term);
    }
  }

  const effectiveOrigin = (absOrigin ?? defaultArxivBaseUrl).replace(
    /\/+$/u,
    "",
  );

  return {
    baseId: parsedId.baseId,
    requestedVersion: parsedId.version,
    versionTag: parsedId.versionTag,
    absUrl: `${effectiveOrigin}/abs/${parsedId.baseId}`,
    absOrigin,
    title: item.title?.trim() || null,
    announceType,
    announcedDate,
    publishedRaw,
    updatedRaw,
    categories,
  };
}

function mergeArxivEntries(
  existing: Omit<ArxivFeedEntry, "fingerprint">,
  incoming: Omit<ArxivFeedEntry, "fingerprint">,
): Omit<ArxivFeedEntry, "fingerprint"> {
  const categories = [...existing.categories];
  for (const cat of incoming.categories) {
    if (!categories.includes(cat)) {
      categories.push(cat);
    }
  }

  const higherVersion =
    (incoming.requestedVersion ?? 0) > (existing.requestedVersion ?? 0)
      ? incoming.requestedVersion
      : existing.requestedVersion;

  const preferredAnnounce =
    existing.announceType === "new" || existing.announceType === "replace"
      ? existing.announceType
      : (incoming.announceType ?? existing.announceType);

  return {
    baseId: existing.baseId,
    requestedVersion: higherVersion,
    versionTag:
      higherVersion === undefined ? undefined : `v${String(higherVersion)}`,
    absUrl: existing.absUrl,
    absOrigin: existing.absOrigin ?? incoming.absOrigin,
    title: existing.title ?? incoming.title,
    announceType: preferredAnnounce,
    announcedDate: existing.announcedDate ?? incoming.announcedDate,
    publishedRaw: existing.publishedRaw ?? incoming.publishedRaw,
    updatedRaw: incoming.updatedRaw ?? incoming.updatedRaw,
    categories,
  };
}

/**
 * Fetches an arXiv RSS/Atom feed (with optional conditional validators and
 * `rel="next"` pagination), deduplicates cross-listed papers by canonical base
 * arXiv ID, and flags feed entry-limit truncation when pagination cannot
 * confirm the remaining entries.
 */
export async function fetchArxivFeed(
  context: Pick<SourceAdapterContext, "signal" | "config" | "sourceAccess">,
  options: {
    readonly feedUrl: string;
    readonly arxivBaseUrl: string;
    readonly rssItemLimit: number;
    readonly allowedCategories: readonly string[];
    readonly etag?: string | undefined;
    readonly lastModified?: string | undefined;
    readonly scopeId?: string | undefined;
  },
): Promise<ArxivFeedFetchResult> {
  const admit = createAdmissionWrapper(context);
  const visitedUrls = new Set<string>();
  const dedupedByBaseId = new Map<
    string,
    Omit<ArxivFeedEntry, "fingerprint">
  >();

  let currentUrl: string | undefined = options.feedUrl;
  let pageCount = 0;
  let rawItemCount = 0;
  let firstEtag: string | undefined;
  let firstLastModified: string | undefined;
  let hitTruncationMarker = false;
  let paginationEndedUnconfirmed = false;

  while (currentUrl !== undefined) {
    if (visitedUrls.has(currentUrl)) {
      paginationEndedUnconfirmed = true;
      break;
    }
    if (pageCount >= maxFeedPages) {
      paginationEndedUnconfirmed = true;
      break;
    }
    visitedUrls.add(currentUrl);
    pageCount += 1;

    const headers: Record<string, string> = {
      accept: feedAccept,
      "user-agent": "Binny ArxivAdapter/1.0",
      ...(pageCount === 1 && options.etag
        ? { "if-none-match": options.etag }
        : {}),
      ...(pageCount === 1 && options.lastModified
        ? { "if-modified-since": options.lastModified }
        : {}),
    };

    const requestUrl = currentUrl;
    let response: Awaited<ReturnType<typeof fetchSourceResponse>>;
    try {
      response = await admit(requestUrl, () =>
        fetchSourceResponse({
          url: requestUrl,
          signal: context.signal,
          stage: "fetching-feed",
          headers,
          timeoutMs: defaultFeedTimeoutMs,
        }),
      );
    } catch (error) {
      if (
        isActionCancelledReason(error) ||
        isSourceAccessBudgetExceededError(error) ||
        isActionCancelledReason(context.signal.reason) ||
        isSourceAccessBudgetExceededError(context.signal.reason)
      ) {
        throw context.signal.reason ?? error;
      }
      const diag = readFailureDiagnosticContext(error);
      const abortCause =
        diag?.abortCause ??
        classifyAbortCause({ error, signal: context.signal });
      throw new ArxivFeedRequestError(
        error instanceof Error ? error.message : String(error),
        {
          target: requestUrl,
          abortCause,
          cause: error,
        },
      );
    }

    await observeRateLimitIfConfigured(
      context,
      requestUrl,
      response.status,
      response.headers.get("retry-after"),
    );

    if (pageCount === 1 && response.status === 304) {
      await response.cancelBody();
      return {
        status: "not-modified",
        etag: response.headers.get("etag") ?? options.etag,
        lastModified:
          response.headers.get("last-modified") ?? options.lastModified,
      };
    }

    if (response.status !== 200) {
      await response.cancelBody();
      throw new ArxivFeedRequestError(
        `arXiv feed returned HTTP ${String(response.status)}.`,
        {
          statusCode: response.status,
          target: requestUrl,
        },
      );
    }

    if (pageCount === 1) {
      firstEtag = response.headers.get("etag") ?? undefined;
      firstLastModified = response.headers.get("last-modified") ?? undefined;
    }

    const xml = await response.text();
    let parsed: ReturnType<typeof parseFeed>;
    try {
      parsed = parseFeed(xml);
    } catch (error) {
      throw new ArxivFeedRequestError(
        `Failed to parse arXiv feed XML: ${error instanceof Error ? error.message : String(error)}`,
        {
          stage: "parsing-feed",
          target: requestUrl,
          cause: error,
        },
      );
    }

    const channelEl = findChildByLocalName(parsed.element, "channel");
    const channelPubDateRaw =
      (channelEl
        ? findChildByLocalName(channelEl, "pubdate")?.textContent.trim()
        : undefined) ??
      findChildByLocalName(parsed.element, "pubdate")?.textContent.trim() ??
      findChildByLocalName(parsed.element, "updated")?.textContent.trim();

    rawItemCount += parsed.items.length;
    if (hasExplicitTruncationMarker(parsed.element)) {
      hitTruncationMarker = true;
    }

    for (const item of parsed.items) {
      const resolved = resolveArxivItemFromFeed(
        item,
        channelPubDateRaw,
        options.arxivBaseUrl,
      );
      if (resolved === null) continue;

      if (
        options.allowedCategories.length > 0 &&
        !resolved.categories.some((cat) =>
          options.allowedCategories.includes(cat),
        )
      ) {
        continue;
      }

      const previous = dedupedByBaseId.get(resolved.baseId);
      dedupedByBaseId.set(
        resolved.baseId,
        previous === undefined
          ? resolved
          : mergeArxivEntries(previous, resolved),
      );
    }

    currentUrl = extractNextPageUrl(parsed.element, requestUrl);
  }

  const entries: ArxivFeedEntry[] = [...dedupedByBaseId.values()].map(
    (entry) => ({
      ...entry,
      fingerprint: computeEntryFingerprint(entry),
    }),
  );

  let coverageGap: ArxivFeedCoverageGap | undefined;
  const scope = options.scopeId ?? "arxiv-rss";
  if (paginationEndedUnconfirmed) {
    coverageGap = {
      scope,
      code: "feed_pagination_incomplete",
      observedCount: rawItemCount,
      limit: options.rssItemLimit,
      pageCount,
      reason: `arXiv feed pagination stopped after ${String(pageCount)} page(s) (${String(rawItemCount)} entries) without confirming the end of the feed.`,
    };
  } else if (hitTruncationMarker || rawItemCount >= options.rssItemLimit) {
    coverageGap = {
      scope,
      code: "feed_limit_truncated",
      observedCount: rawItemCount,
      limit: options.rssItemLimit,
      pageCount,
      reason: `arXiv RSS feed returned ${String(rawItemCount)} item(s), reaching the configured entry ceiling (${String(options.rssItemLimit)}) without pagination; items beyond the window could not be confirmed.`,
    };
  }

  return {
    status: "ok",
    etag: firstEtag,
    lastModified: firstLastModified,
    rawItemCount,
    pageCount,
    entries,
    coverageGap,
  };
}
