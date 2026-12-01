// Source adapter definition for arXiv cs.AI, cs.CL, and cs.LG full papers.
import {
  defineSourceAdapter,
  defineSourceAdapterAction,
  hasIncrementalEntryChanged,
  incrementalSyncStateSchema,
  initializeIncrementalScope,
  isActionCancelledReason,
  isIncrementalScopeInitialized,
  isSourceAccessBudgetExceededError,
  loadIncrementalSyncState,
  recordIncrementalArchivedEntry,
  recordIncrementalBaselineEntry,
  recordIncrementalBodyGapEntry,
  saveIncrementalSyncState,
  sourceAccessConfigSchema,
  sourceAdapterActionError,
  updateIncrementalScopeValidators,
  upsertIncrementalScopeEntry,
  type IncrementalEntryRecord,
  type IncrementalSyncState,
  type ManualRunAbortCause,
  type SourceAdapterContext,
} from "@binny/source-adapter-sdk";
import {
  arxivPaperExtensionsShape,
  fetchAndBuildArxivPaperItem,
  parseArxivId,
  type ArxivPaperProblem,
} from "@binny/source-adapter-sdk/arxiv-paper";
import { z } from "zod";

import {
  ArxivFeedRequestError,
  createAdmissionWrapper,
  fetchArxivFeed,
  type ArxivFeedCoverageGap,
  type ArxivFeedEntry,
} from "./feed.ts";

const defaultFeedUrl = "https://rss.arxiv.org/rss/cs.AI+cs.CL+cs.LG";
const defaultArxivBaseUrl = "https://arxiv.org";
const rssScopeId = "arxiv-rss";
const explicitScopeId = "arxiv:explicit";

export const configSchema = z
  .object({
    feedUrl: z
      .url()
      .default(defaultFeedUrl)
      .describe(
        "Official arXiv combined RSS feed URL for cs.AI, cs.CL, and cs.LG.",
      ),
    arxivBaseUrl: z
      .url()
      .default(defaultArxivBaseUrl)
      .describe("Base origin for arXiv abstract, HTML, and PDF endpoints."),
    apiBaseUrl: z
      .url()
      .optional()
      .describe("Optional base origin for the arXiv Atom query API."),
    preferHtml: z
      .boolean()
      .default(true)
      .describe(
        "Whether to prefer versioned arXiv HTML over PDF when both are available.",
      ),
    includePdfWithHtml: z
      .boolean()
      .default(true)
      .describe(
        "Whether to also download and attach the versioned PDF when HTML full text is archived.",
      ),
    rssItemLimit: z
      .number()
      .int()
      .positive()
      .max(10_000)
      .default(2000)
      .describe(
        "RSS entry ceiling at or above which unpaginated responses report a coverage gap.",
      ),
    pdfTimeoutMs: z
      .number()
      .int()
      .positive()
      .max(300_000)
      .default(60_000)
      .describe("Timeout in milliseconds for downloading versioned PDF files."),
    maxPdfBytes: z
      .number()
      .int()
      .positive()
      .max(64 * 1024 * 1024)
      .default(32 * 1024 * 1024)
      .describe("Maximum allowed PDF payload size in bytes."),
    allowedCategories: z
      .array(z.string().min(1))
      .default([])
      .describe(
        "Optional subject category filter applied when discovering entries from RSS.",
      ),
    sourceAccess: sourceAccessConfigSchema
      .optional()
      .describe("Optional rate-limit and concurrency policy for arXiv access."),
  })
  .strict();

export type ArxivConfig = z.output<typeof configSchema>;

export const extensionsSchema = z.object(arxivPaperExtensionsShape).strict();
export type ArxivExtensions = z.output<typeof extensionsSchema>;

const checkParamsSchema = z.object({}).strict();

const checkOutputSchema = z
  .object({
    availability: z.enum(["available", "unavailable", "unknown"]),
    scope: z.array(z.string()),
    basis: z.string().min(1),
    problems: z.array(
      z
        .object({
          code: z.string().min(1),
          message: z.string().min(1),
          impact: z.string().min(1),
          path: z.array(z.union([z.string(), z.number()])).optional(),
          requiresHuman: z.boolean(),
        })
        .strict(),
    ),
  })
  .strict();

const collectParamsSchema = z
  .object({
    arxivIds: z
      .array(z.string().min(1))
      .max(500)
      .optional()
      .describe(
        "Explicit arXiv paper identifiers (with optional vN version suffix) to collect directly.",
      ),
    itemUrls: z
      .array(z.url())
      .max(500)
      .optional()
      .describe(
        "Explicit arXiv abstract, HTML, or PDF URLs to collect directly.",
      ),
    maxItems: z
      .number()
      .int()
      .positive()
      .max(5000)
      .optional()
      .describe(
        "Optional maximum number of feed entries to collect when collecting from the RSS feed.",
      ),
  })
  .strict();

const syncParamsSchema = z
  .object({
    maxItems: z
      .number()
      .int()
      .positive()
      .max(5000)
      .optional()
      .describe(
        "Optional maximum number of feed entries to process in this sync run.",
      ),
  })
  .strict();

const paperGapReportSchema = z
  .object({
    arxivId: z.string().min(1),
    versionTag: z.string().min(1),
    stage: z.string().min(1),
    code: z.string().min(1),
    missingPart: z.string().min(1),
    reason: z.string().min(1),
    url: z.string().min(1),
    httpStatus: z.number().int().optional(),
  })
  .strict();

const coverageGapReportSchema = z
  .object({
    scope: z.string().min(1),
    code: z.string().min(1),
    observedCount: z.number().int().nonnegative(),
    limit: z.number().int().positive(),
    pageCount: z.number().int().nonnegative(),
    reason: z.string().min(1),
  })
  .strict();

const actionReportSchema = z
  .object({
    collectionCompleteness: z.enum(["complete", "partial"]),
    completedScopes: z.array(z.string().min(1)),
    incompleteScopes: z.array(z.string().min(1)),
    archivedCount: z.number().int().nonnegative(),
    skippedCount: z.number().int().nonnegative(),
    paperGaps: z.array(paperGapReportSchema),
    coverageGaps: z.array(coverageGapReportSchema),
  })
  .strict();

const collectOutputSchema = z
  .object({
    completedScopes: z.array(z.string().min(1)).readonly(),
    archivedCount: z.number().int().nonnegative(),
  })
  .strict();

const syncOutputSchema = z
  .object({
    collectionCompleteness: z.enum(["complete", "partial"]),
    completedScopes: z.array(z.string().min(1)),
    initializedScopes: z.array(z.string().min(1)).optional(),
    archivedCount: z.number().int().nonnegative(),
  })
  .strict();

type ArxivActionContext = SourceAdapterContext<
  ArxivConfig,
  typeof actionReportSchema,
  ArxivExtensions
>;

type ArxivCheckContext = SourceAdapterContext<
  ArxivConfig,
  never,
  ArxivExtensions
>;

type ArxivProcessContext = Pick<
  SourceAdapterContext<ArxivConfig, never, ArxivExtensions>,
  "signal" | "config" | "sourceAccess" | "archive" | "resources"
>;

interface PaperTarget {
  readonly baseId: string;
  readonly requestedVersion: number | undefined;
  readonly arxivIdArg: string;
  readonly arxivBaseUrl: string;
  readonly announcedDate: string | null;
  readonly fallbackCategories: readonly string[];
  readonly fingerprint?: string | undefined;
  readonly publishedRaw?: string | undefined;
  readonly updatedRaw?: string | undefined;
  readonly absUrl: string;
}

function effectiveBaseUrl(
  configBaseUrl: string,
  itemOrigin: string | undefined,
): string {
  if (configBaseUrl !== defaultArxivBaseUrl) {
    return configBaseUrl;
  }
  return itemOrigin ?? configBaseUrl;
}

function targetFromFeedEntry(
  entry: ArxivFeedEntry,
  config: ArxivConfig,
): PaperTarget {
  const baseUrl = effectiveBaseUrl(config.arxivBaseUrl, entry.absOrigin);
  return {
    baseId: entry.baseId,
    requestedVersion: entry.requestedVersion,
    arxivIdArg:
      entry.versionTag === undefined
        ? entry.baseId
        : `${entry.baseId}${entry.versionTag}`,
    arxivBaseUrl: baseUrl,
    announcedDate: null,
    fallbackCategories: entry.categories,
    fingerprint: entry.fingerprint,
    publishedRaw: entry.publishedRaw,
    updatedRaw: entry.updatedRaw,
    absUrl: `${baseUrl.replace(/\/+$/u, "")}/abs/${entry.baseId}`,
  };
}

function buildExplicitTargets(
  params: z.output<typeof collectParamsSchema>,
  config: ArxivConfig,
): {
  readonly targets: readonly PaperTarget[];
  readonly invalidInputs: readonly string[];
} {
  const deduped = new Map<string, PaperTarget>();
  const invalidInputs: string[] = [];

  for (const rawInput of [
    ...(params.arxivIds ?? []),
    ...(params.itemUrls ?? []),
  ]) {
    const parsed = parseArxivId(rawInput);
    if (parsed === null) {
      invalidInputs.push(rawInput);
      continue;
    }

    let originFromUrl: string | undefined;
    if (/^https?:\/\//iu.test(rawInput)) {
      try {
        originFromUrl = new URL(rawInput).origin;
      } catch {
        originFromUrl = undefined;
      }
    }

    const baseUrl = effectiveBaseUrl(config.arxivBaseUrl, originFromUrl);
    const key = `${parsed.baseId}:${parsed.versionTag ?? "latest"}`;
    if (deduped.has(key)) continue;

    deduped.set(key, {
      baseId: parsed.baseId,
      requestedVersion: parsed.version,
      arxivIdArg: parsed.versionedId ?? parsed.baseId,
      arxivBaseUrl: baseUrl,
      announcedDate: null,
      fallbackCategories: [],
      absUrl: `${baseUrl.replace(/\/+$/u, "")}/abs/${parsed.baseId}`,
    });
  }

  return { targets: [...deduped.values()], invalidInputs };
}

function rethrowControlErrors(error: unknown, signal: AbortSignal): void {
  if (
    isActionCancelledReason(error) ||
    isSourceAccessBudgetExceededError(error) ||
    isActionCancelledReason(signal.reason) ||
    isSourceAccessBudgetExceededError(signal.reason)
  ) {
    throw signal.reason ?? error;
  }
}

function formatIncompleteError(options: {
  readonly actionName: "sync" | "collect";
  readonly archivedCount: number;
  readonly paperGaps: readonly ArxivPaperProblem[];
  readonly coverageGaps: readonly ArxivFeedCoverageGap[];
  readonly completedScopes: readonly string[];
}): never {
  const firstPaperGap = options.paperGaps[0];
  const firstCoverageGap = options.coverageGaps[0];

  const paperSummary = options.paperGaps
    .map(
      (gap) =>
        `arXiv:${gap.arxivId}${gap.versionTag === "latest" || gap.versionTag === "unknown" ? "" : gap.versionTag} (${gap.versionTag}) missing ${gap.missingPart}: ${gap.reason}`,
    )
    .join("; ");
  const coverageSummary = options.coverageGaps
    .map((gap) => `${gap.scope} (${gap.code}): ${gap.reason}`)
    .join("; ");

  const parts = [
    paperSummary.length > 0 ? paperSummary : undefined,
    coverageSummary.length > 0 ? coverageSummary : undefined,
  ].filter((part): part is string => part !== undefined);

  const code =
    options.paperGaps.length === 0 && firstCoverageGap !== undefined
      ? "arxiv_feed_window_truncated"
      : "arxiv_collection_incomplete";

  const stage = firstPaperGap?.stage ?? "fetching-feed";
  const target = firstPaperGap?.url;
  const abortCause: ManualRunAbortCause | undefined = firstPaperGap?.abortCause;

  throw sourceAdapterActionError(
    {
      code,
      message: `arXiv ${options.actionName} incomplete: ${parts.join(" | ")}`,
      impact: `${String(options.archivedCount)} paper(s) were archived and preserved; ${String(options.paperGaps.length)} paper failure(s) and ${String(options.coverageGaps.length)} feed coverage gap(s) remain unconfirmed.`,
      requiresHuman: false,
      stage,
      ...(target === undefined ? {} : { target }),
      ...(abortCause === undefined ? {} : { abortCause }),
    },
    options.completedScopes,
  );
}

async function processTargets(options: {
  readonly context: ArxivProcessContext;
  readonly config: ArxivConfig;
  readonly targets: readonly PaperTarget[];
  readonly invalidInputs?: readonly string[] | undefined;
  readonly syncState?: IncrementalSyncState | undefined;
  readonly previousEntries?:
    | Readonly<Record<string, IncrementalEntryRecord>>
    | undefined;
  readonly updateSyncScope?: boolean | undefined;
}): Promise<{
  readonly archivedCount: number;
  readonly skippedCount: number;
  readonly paperGaps: ArxivPaperProblem[];
}> {
  const admit = createAdmissionWrapper(options.context);
  const paperGaps: ArxivPaperProblem[] = [];
  let archivedCount = 0;
  let skippedCount = 0;

  for (const badInput of options.invalidInputs ?? []) {
    paperGaps.push({
      arxivId: badInput,
      versionTag: "unknown",
      stage: "parsing-abs",
      code: "arxiv_invalid_id",
      missingPart: "valid arXiv identifier",
      reason: `Invalid arXiv paper identifier or URL: ${badInput}`,
      url: badInput,
    });
  }

  for (const target of options.targets) {
    if (options.context.signal.aborted) {
      throw options.context.signal.reason;
    }

    const result = await fetchAndBuildArxivPaperItem(options.context, {
      arxivId: target.arxivIdArg,
      arxivBaseUrl: target.arxivBaseUrl,
      apiBaseUrl: options.config.apiBaseUrl,
      announcedDate: target.announcedDate,
      fallbackCategories: target.fallbackCategories,
      preferHtml: options.config.preferHtml,
      includePdfWithHtml: options.config.includePdfWithHtml,
      pdfTimeoutMs: options.config.pdfTimeoutMs,
      maxPdfBytes: options.config.maxPdfBytes,
      withRequestAdmission: admit,
    });

    if (!result.ok) {
      paperGaps.push(result.problem);
      if (
        options.syncState !== undefined &&
        options.updateSyncScope === true &&
        target.fingerprint !== undefined
      ) {
        const previous = options.previousEntries?.[target.baseId];
        upsertIncrementalScopeEntry(
          options.syncState,
          rssScopeId,
          target.baseId,
          recordIncrementalBodyGapEntry(previous, {
            fingerprint: target.fingerprint,
            updatedAt: target.updatedRaw,
            publishedAt: target.publishedRaw,
            articleUrl: target.absUrl,
            gap: {
              url: result.problem.url,
              stage:
                result.problem.stage === "parsing-abs" ||
                result.problem.stage === "validating-pdf"
                  ? "extracting-article"
                  : "fetching-article",
              code: result.problem.code,
              reason: `${result.problem.versionTag} missing ${result.problem.missingPart}: ${result.problem.reason}`,
              ...(result.problem.httpStatus === undefined
                ? {}
                : { httpStatus: result.problem.httpStatus }),
              ...(result.problem.abortCause === undefined
                ? {}
                : { abortCause: result.problem.abortCause }),
            },
          }),
        );
      }
      continue;
    }

    try {
      await options.context.archive.submit({ items: [result.item] });
      archivedCount += 1;

      if (options.syncState !== undefined) {
        const existingScope = options.syncState.scopes[rssScopeId];
        const previous = existingScope?.entries[target.baseId];
        if (options.updateSyncScope === true || previous !== undefined) {
          const fallbackFingerprint =
            target.fingerprint ??
            previous?.fingerprint ??
            `explicit:${result.baseId}:${result.versionTag}`;
          upsertIncrementalScopeEntry(
            options.syncState,
            rssScopeId,
            target.baseId,
            recordIncrementalArchivedEntry(previous, {
              fingerprint: fallbackFingerprint,
              updatedAt: target.updatedRaw,
              publishedAt: target.publishedRaw,
              articleUrl: target.absUrl,
              completeness: "complete",
            }),
          );
        }
      }
    } catch (error) {
      rethrowControlErrors(error, options.context.signal);
      paperGaps.push({
        arxivId: result.baseId,
        versionTag: result.versionTag,
        stage: "uploading-resource",
        code: "arxiv_archive_submit_failed",
        missingPart: "archive submission",
        reason: error instanceof Error ? error.message : String(error),
        url: target.absUrl,
      });
    }
  }

  return { archivedCount, skippedCount, paperGaps };
}

async function executeCheck(
  context: ArxivCheckContext,
): Promise<z.input<typeof checkOutputSchema>> {
  try {
    const feed = await fetchArxivFeed(context, {
      feedUrl: context.config.feedUrl,
      arxivBaseUrl: context.config.arxivBaseUrl,
      rssItemLimit: context.config.rssItemLimit,
      allowedCategories: context.config.allowedCategories,
      scopeId: rssScopeId,
    });
    if (feed.status === "ok" && feed.coverageGap !== undefined) {
      return {
        availability: "available",
        scope: [rssScopeId],
        basis: `Verified arXiv RSS feed ${context.config.feedUrl} (${String(feed.entries.length)} unique paper(s), truncated at limit ${String(context.config.rssItemLimit)}).`,
        problems: [
          {
            code: feed.coverageGap.code,
            message: feed.coverageGap.reason,
            impact:
              "Feed returned the maximum unpaginated window; entries beyond the limit cannot be confirmed.",
            requiresHuman: false,
          },
        ],
      };
    }
    return {
      availability: "available",
      scope: [rssScopeId],
      basis: `Verified arXiv RSS feed ${context.config.feedUrl}.`,
      problems: [],
    };
  } catch (error) {
    rethrowControlErrors(error, context.signal);
    const feedError =
      error instanceof ArxivFeedRequestError ? error : undefined;
    return {
      availability: "unavailable",
      scope: [rssScopeId],
      basis: `Failed to verify arXiv RSS feed ${context.config.feedUrl}.`,
      problems: [
        {
          code:
            feedError?.statusCode !== undefined
              ? "arxiv_feed_http_error"
              : "arxiv_feed_unreachable",
          message:
            feedError?.message ??
            (error instanceof Error ? error.message : String(error)),
          impact:
            "arXiv RSS discovery cannot run until the feed endpoint is reachable.",
          requiresHuman: false,
        },
      ],
    };
  }
}

async function executeCollect(
  context: ArxivActionContext,
  params: z.output<typeof collectParamsSchema>,
): Promise<z.input<typeof collectOutputSchema>> {
  const hasExplicitTargets =
    (params.arxivIds?.length ?? 0) > 0 || (params.itemUrls?.length ?? 0) > 0;

  let syncState: IncrementalSyncState | undefined;
  if (context.persistentState !== undefined) {
    syncState = await loadIncrementalSyncState(context);
  }

  const coverageGaps: ArxivFeedCoverageGap[] = [];
  let targets: readonly PaperTarget[] = [];
  let invalidInputs: readonly string[] = [];
  const scopeId = hasExplicitTargets ? explicitScopeId : rssScopeId;
  let truncatedByMaxItems = false;

  if (hasExplicitTargets) {
    const built = buildExplicitTargets(params, context.config);
    targets = built.targets;
    invalidInputs = built.invalidInputs;
  } else {
    let feedResult;
    try {
      feedResult = await fetchArxivFeed(context, {
        feedUrl: context.config.feedUrl,
        arxivBaseUrl: context.config.arxivBaseUrl,
        rssItemLimit: context.config.rssItemLimit,
        allowedCategories: context.config.allowedCategories,
        scopeId,
      });
    } catch (error) {
      rethrowControlErrors(error, context.signal);
      const feedError =
        error instanceof ArxivFeedRequestError ? error : undefined;
      throw sourceAdapterActionError({
        code: "arxiv_feed_fetch_failed",
        message:
          feedError?.message ??
          (error instanceof Error ? error.message : String(error)),
        impact: "No arXiv papers were collected from the feed.",
        requiresHuman: false,
        stage: feedError?.stage ?? "fetching-feed",
        target: feedError?.target ?? context.config.feedUrl,
        ...(feedError?.abortCause === undefined
          ? {}
          : { abortCause: feedError.abortCause }),
      });
    }

    if (feedResult.status === "ok") {
      const limitedEntries =
        params.maxItems !== undefined &&
        params.maxItems < feedResult.entries.length
          ? feedResult.entries.slice(0, params.maxItems)
          : feedResult.entries;
      const satisfiedByMaxItems =
        params.maxItems !== undefined &&
        feedResult.entries.length >= params.maxItems;
      truncatedByMaxItems =
        limitedEntries.length < feedResult.entries.length ||
        (satisfiedByMaxItems && feedResult.coverageGap !== undefined);
      if (feedResult.coverageGap !== undefined && !satisfiedByMaxItems) {
        coverageGaps.push(feedResult.coverageGap);
      }
      targets = limitedEntries.map((entry) =>
        targetFromFeedEntry(entry, context.config),
      );
    }
  }

  const result = await processTargets({
    context,
    config: context.config,
    targets,
    invalidInputs,
    syncState,
    updateSyncScope: false,
  });

  if (syncState !== undefined && context.persistentState !== undefined) {
    await saveIncrementalSyncState(context, syncState);
  }

  const hasErrors = result.paperGaps.length > 0 || coverageGaps.length > 0;
  const hasGaps = hasErrors || truncatedByMaxItems;
  const completedScopes = hasGaps ? [] : [scopeId];

  await context.report({
    collectionCompleteness: hasGaps ? "partial" : "complete",
    completedScopes,
    incompleteScopes: hasGaps ? [scopeId] : [],
    archivedCount: result.archivedCount,
    skippedCount: result.skippedCount,
    paperGaps: result.paperGaps.map((gap) => ({
      arxivId: gap.arxivId,
      versionTag: gap.versionTag,
      stage: gap.stage,
      code: gap.code,
      missingPart: gap.missingPart,
      reason: gap.reason,
      url: gap.url,
      ...(gap.httpStatus === undefined ? {} : { httpStatus: gap.httpStatus }),
    })),
    coverageGaps,
  });

  if (hasErrors) {
    formatIncompleteError({
      actionName: "collect",
      archivedCount: result.archivedCount,
      paperGaps: result.paperGaps,
      coverageGaps,
      completedScopes,
    });
  }

  return {
    completedScopes,
    archivedCount: result.archivedCount,
  };
}

async function executeSync(
  context: ArxivActionContext,
  params: z.output<typeof syncParamsSchema>,
): Promise<z.input<typeof syncOutputSchema>> {
  const state = await loadIncrementalSyncState(context);
  const initialized = isIncrementalScopeInitialized(
    state,
    rssScopeId,
    context.config.feedUrl,
  );
  const previousScope = state.scopes[rssScopeId];

  let feedResult;
  try {
    feedResult = await fetchArxivFeed(context, {
      feedUrl: context.config.feedUrl,
      arxivBaseUrl: context.config.arxivBaseUrl,
      rssItemLimit: context.config.rssItemLimit,
      allowedCategories: context.config.allowedCategories,
      ...(initialized
        ? {
            etag: previousScope?.etag,
            lastModified: previousScope?.lastModified,
          }
        : {}),
      scopeId: rssScopeId,
    });
  } catch (error) {
    rethrowControlErrors(error, context.signal);
    const feedError =
      error instanceof ArxivFeedRequestError ? error : undefined;
    throw sourceAdapterActionError({
      code: "arxiv_feed_fetch_failed",
      message:
        feedError?.message ??
        (error instanceof Error ? error.message : String(error)),
      impact: "arXiv sync stopped before reading feed entries.",
      requiresHuman: false,
      stage: feedError?.stage ?? "fetching-feed",
      target: feedError?.target ?? context.config.feedUrl,
      ...(feedError?.abortCause === undefined
        ? {}
        : { abortCause: feedError.abortCause }),
    });
  }

  if (feedResult.status === "not-modified") {
    await context.report({
      collectionCompleteness: "complete",
      completedScopes: [rssScopeId],
      incompleteScopes: [],
      archivedCount: 0,
      skippedCount: 0,
      paperGaps: [],
      coverageGaps: [],
    });
    return {
      collectionCompleteness: "complete",
      completedScopes: [rssScopeId],
      archivedCount: 0,
    };
  }

  const coverageGaps: ArxivFeedCoverageGap[] = [];
  if (feedResult.coverageGap !== undefined) {
    coverageGaps.push(feedResult.coverageGap);
  }

  const limitedEntries =
    params.maxItems !== undefined && params.maxItems < feedResult.entries.length
      ? feedResult.entries.slice(0, params.maxItems)
      : feedResult.entries;

  if (limitedEntries.length < feedResult.entries.length) {
    coverageGaps.push({
      scope: rssScopeId,
      code: "feed_limit_truncated",
      observedCount: feedResult.entries.length,
      limit: params.maxItems!,
      pageCount: feedResult.pageCount,
      reason: `Sync capped at maxItems=${String(params.maxItems!)} out of ${String(feedResult.entries.length)} discovered entries.`,
    });
  }

  if (!initialized) {
    const baselineEntries: Record<string, IncrementalEntryRecord> = {};
    for (const entry of limitedEntries) {
      baselineEntries[entry.baseId] = recordIncrementalBaselineEntry({
        fingerprint: entry.fingerprint,
        updatedAt: entry.updatedRaw,
        publishedAt: entry.publishedRaw,
        articleUrl: entry.absUrl,
      });
    }

    initializeIncrementalScope(state, rssScopeId, {
      scopeUrl: context.config.feedUrl,
      initializedAt: context.referenceTime,
      ...(coverageGaps.length === 0
        ? {
            etag: feedResult.etag,
            lastModified: feedResult.lastModified,
          }
        : {}),
      entries: baselineEntries,
    });
    await saveIncrementalSyncState(context, state);

    const hasGaps = coverageGaps.length > 0;
    await context.report({
      collectionCompleteness: hasGaps ? "partial" : "complete",
      completedScopes: [],
      incompleteScopes: hasGaps ? [rssScopeId] : [],
      archivedCount: 0,
      skippedCount: limitedEntries.length,
      paperGaps: [],
      coverageGaps,
    });

    if (hasGaps) {
      formatIncompleteError({
        actionName: "sync",
        archivedCount: 0,
        paperGaps: [],
        coverageGaps,
        completedScopes: [],
      });
    }

    return {
      collectionCompleteness: "complete",
      completedScopes: [],
      initializedScopes: [rssScopeId],
      archivedCount: 0,
    };
  }

  const previousEntries = previousScope?.entries ?? {};
  const targets: PaperTarget[] = [];
  let skippedCount = 0;

  for (const entry of limitedEntries) {
    const previousEntry = previousEntries[entry.baseId];
    if (
      !hasIncrementalEntryChanged(
        previousEntry,
        entry.fingerprint,
        entry.updatedRaw,
      )
    ) {
      skippedCount += 1;
      continue;
    }
    targets.push(targetFromFeedEntry(entry, context.config));
  }

  const result = await processTargets({
    context,
    config: context.config,
    targets,
    syncState: state,
    previousEntries,
    updateSyncScope: true,
  });

  const hasGaps = result.paperGaps.length > 0 || coverageGaps.length > 0;

  updateIncrementalScopeValidators(state, rssScopeId, {
    scopeUrl: context.config.feedUrl,
    ...(hasGaps
      ? { etag: undefined, lastModified: undefined }
      : {
          etag: feedResult.etag,
          lastModified: feedResult.lastModified,
        }),
  });
  await saveIncrementalSyncState(context, state);

  const completedScopes = hasGaps ? [] : [rssScopeId];
  await context.report({
    collectionCompleteness: hasGaps ? "partial" : "complete",
    completedScopes,
    incompleteScopes: hasGaps ? [rssScopeId] : [],
    archivedCount: result.archivedCount,
    skippedCount,
    paperGaps: result.paperGaps.map((gap) => ({
      arxivId: gap.arxivId,
      versionTag: gap.versionTag,
      stage: gap.stage,
      code: gap.code,
      missingPart: gap.missingPart,
      reason: gap.reason,
      url: gap.url,
      ...(gap.httpStatus === undefined ? {} : { httpStatus: gap.httpStatus }),
    })),
    coverageGaps,
  });

  if (hasGaps) {
    formatIncompleteError({
      actionName: "sync",
      archivedCount: result.archivedCount,
      paperGaps: result.paperGaps,
      coverageGaps,
      completedScopes,
    });
  }

  return {
    collectionCompleteness: "complete",
    completedScopes,
    archivedCount: result.archivedCount,
  };
}

export const sourceAdapter = defineSourceAdapter({
  id: "arxiv",
  version: "0.1.0",
  description:
    "arXiv cs.AI, cs.CL, and cs.LG RSS discovery, submission history, and full-text HTML/PDF adapter.",
  environment: {
    browser: { required: false, profileReuseAfterRestart: false },
  },
  configSchema,
  extensionsSchema,
  stateSchema: incrementalSyncStateSchema,
  actions: {
    check: defineSourceAdapterAction(configSchema, extensionsSchema, {
      description:
        "Check whether the configured arXiv combined RSS feed is reachable and valid.",
      params: checkParamsSchema,
      output: checkOutputSchema,
      execute: executeCheck,
    }),

    collect: defineSourceAdapterAction(configSchema, extensionsSchema, {
      description:
        "Collect arXiv papers either explicitly by arXiv ID/URL or from the configured RSS feed.",
      params: collectParamsSchema,
      output: collectOutputSchema,
      report: actionReportSchema,
      execute: executeCollect,
    }),

    sync: defineSourceAdapterAction(configSchema, extensionsSchema, {
      description:
        "Establish baseline or incrementally synchronize new and revised arXiv papers from the combined RSS feed.",
      params: syncParamsSchema,
      output: syncOutputSchema,
      report: actionReportSchema,
      execute: executeSync,
    }),
  },
});
