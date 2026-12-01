import { createHash } from "node:crypto";

import {
  archiveResourceManifest,
  defineSourceAdapter,
  defineSourceAdapterAction,
  incrementalSyncStateSchema,
  initializeIncrementalScope,
  isIncrementalScopeInitialized,
  loadIncrementalSyncState,
  saveIncrementalSyncState,
  searchSummaryField,
  sourceAccessConfigSchema,
  sourceAdapterActionError,
  updateIncrementalScopeValidators,
  upsertIncrementalScopeEntry,
  type ArchiveResourceMetadata,
  type IncrementalEntryRecord,
  type ManualRunAbortCause,
  type SourceAdapterContext,
} from "@binny/source-adapter-sdk";
import * as z from "zod";

import {
  FeedRequestError,
  fetchMedia,
  normalizeMediaUrl,
  prepareFeedItem,
  requestFeed,
  stableEntryIdentity,
  type FeedDefinition,
  type FeedRequestResult,
  type ParsedFeedItem,
  type PreparedFeedItem,
} from "./feed.ts";
import {
  extractFailureDiagnostics,
  fetchGitHubReleaseForEntry,
  isProbablyGitHubReleaseFeedUrl,
  resolveGitHubReleaseTarget,
  type EnrichedGitHubRelease,
} from "./github-release-enrichment.ts";

const feedIdSchema = z
  .string()
  .min(1, "The stable feed ID cannot be empty.")
  .max(128, "The stable feed ID cannot exceed 128 characters.")
  .regex(
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u,
    "The stable feed ID can contain only letters, digits, periods, underscores, and hyphens.",
  );

const httpUrlWithoutCredentials = (label: string) =>
  z
    .url(`${label} must be a valid URL.`)
    .max(4096, `${label} cannot exceed 4096 characters.`)
    .refine((value) => {
      const protocol = new URL(value).protocol;
      return protocol === "http:" || protocol === "https:";
    }, `${label} must use HTTP or HTTPS.`)
    .refine((value) => {
      const url = new URL(value);
      return url.username.length === 0 && url.password.length === 0;
    }, `${label} cannot contain a username or password.`);

const feedUrlSchema = httpUrlWithoutCredentials("Feed URL").describe(
  "The RSS or Atom feed URL. The adapter reads entry content and excludes the raw feed response from the archive.",
);

const githubApiBaseUrlSchema = httpUrlWithoutCredentials(
  "GitHub API URL",
).describe(
  "Optional GitHub Releases REST API base URL for controlled source replay or mirrors.",
);

const feedDefinitionSchema = z
  .object({
    id: feedIdSchema.describe(
      "Stable source ID. Use the same ID for a feed across bins and URL changes, and a different ID for each distinct source.",
    ),
    url: feedUrlSchema,
    title: z.string().min(1).max(512).optional(),
    bodyField: z
      .enum(["auto", "content", "summary"])
      .default("auto")
      .optional(),
    githubApiBaseUrl: githubApiBaseUrlSchema.optional(),
  })
  .strict();

const sourceAdapterConfigSchema = z
  .object({
    feeds: z.array(feedDefinitionSchema).min(1).max(64),
    githubApiBaseUrl: githubApiBaseUrlSchema.optional(),
    sourceAccess: sourceAccessConfigSchema.optional(),
  })
  .strict()
  .superRefine((config, context) => {
    const feedIds = new Set<string>();
    for (const [index, feed] of config.feeds.entries()) {
      if (feedIds.has(feed.id)) {
        context.addIssue({
          code: "custom",
          path: ["feeds", index, "id"],
          message: "Stable feed IDs must be unique within a configuration.",
        });
      }
      feedIds.add(feed.id);
    }
  });

const actionParamsSchema = z
  .object({ feedIds: z.array(feedIdSchema).max(64).optional() })
  .strict()
  .superRefine((params, context) => {
    const feedIds = new Set<string>();
    for (const [index, feedId] of (params.feedIds ?? []).entries()) {
      if (feedIds.has(feedId)) {
        context.addIssue({
          code: "custom",
          path: ["feedIds", index],
          message: "Select each feed at most once per run.",
        });
      }
      feedIds.add(feedId);
    }
  });

const feedAuthorSchema = z
  .object({
    name: z.string().nullable(),
    email: z.string().nullable(),
    url: z.string().nullable(),
  })
  .strict();
const feedCategorySchema = z
  .object({
    label: z.string().nullable(),
    term: z.string(),
    url: z.string().nullable(),
  })
  .strict();
const feedImageSchema = z
  .object({ title: z.string().nullable(), url: z.string() })
  .strict();
const githubReleaseExtensionSchema = z
  .object({
    repository: z.string().min(1),
    owner: z.string().min(1),
    repo: z.string().min(1),
    releaseId: z.number().int().positive(),
    tagName: z.string().min(1),
    releaseName: z.string().nullable(),
    prerelease: z.boolean(),
    draft: z.boolean(),
    htmlUrl: z.string().min(1),
    publishedAt: z.string().nullable(),
    atomUpdatedAt: z.string().nullable(),
    assetCount: z.number().int().nonnegative(),
    assetNames: z.array(z.string()),
  })
  .strict();
const feedExtensionsSchema = z
  .object({
    feed: z
      .object({
        id: feedIdSchema,
        url: feedUrlSchema,
        title: z.string().nullable(),
        description: z.string().nullable(),
        link: z.string().nullable(),
        language: z.string().nullable(),
        format: z
          .object({ type: z.string(), version: z.string().nullable() })
          .strict(),
        generator: z
          .object({
            label: z.string().nullable(),
            version: z.string().nullable(),
            url: z.string().nullable(),
          })
          .strict()
          .nullable(),
      })
      .strict()
      .describe("Feed-level context from the configured RSS/Atom source."),
    authors: z
      .array(z.string())
      .describe(
        "Entry author names, using the source email when no name is supplied.",
      ),
    categories: z
      .array(z.string())
      .describe("Entry category terms supplied by the RSS/Atom source."),
    item: z
      .object({
        id: z.string().nullable(),
        url: z.string().nullable(),
        bodyType: z.string(),
        bodySource: z.enum(["content", "summary", "github-release", "none"]),
        authors: z.array(feedAuthorSchema),
        categories: z.array(feedCategorySchema),
        image: feedImageSchema.nullable(),
      })
      .strict()
      .describe("Structured entry details that are not public item facts."),
    media: z
      .array(
        z
          .object({
            url: z.string(),
            mediaType: z.string().nullable(),
            title: z.string().nullable(),
          })
          .strict(),
      )
      .describe("Entry media candidates found in content or enclosures."),
    feedId: searchSummaryField(
      feedIdSchema.describe("Configured feed identifier for the entry."),
    ),
    releaseId: searchSummaryField(
      z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          "Official GitHub Release numeric identifier when the Atom entry targets a GitHub release.",
        ),
    ),
    tagName: searchSummaryField(
      z
        .string()
        .min(1)
        .optional()
        .describe(
          "Git tag name associated with the release when the Atom entry targets a GitHub release.",
        ),
    ),
    githubRelease: githubReleaseExtensionSchema
      .optional()
      .describe(
        "Official GitHub Release metadata fetched when the Atom entry targets a GitHub release.",
      ),
  })
  .strict();

type SourceAdapterConfig = z.output<typeof sourceAdapterConfigSchema>;
type ActionParams = z.output<typeof actionParamsSchema>;
type FeedExtensions = z.output<typeof feedExtensionsSchema>;
type RssContext<TReport extends z.ZodType = never> = SourceAdapterContext<
  SourceAdapterConfig,
  TReport,
  FeedExtensions
>;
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
const collectOutputSchema = z
  .object({ completedScopes: z.array(z.string()).readonly() })
  .strict();
const syncOutputSchema = z
  .object({
    completedScopes: z.array(z.string()).readonly(),
    initializedScopes: z.array(z.string()).readonly().optional(),
  })
  .strict();

function selectedFeeds(
  config: SourceAdapterConfig,
  params: ActionParams,
): {
  readonly feeds: readonly FeedDefinition[];
  readonly missing: readonly string[];
} {
  if (params.feedIds === undefined) return { feeds: config.feeds, missing: [] };
  const byId = new Map(config.feeds.map((feed) => [feed.id, feed]));
  const feeds: FeedDefinition[] = [];
  const missing: string[] = [];
  for (const feedId of params.feedIds) {
    const feed = byId.get(feedId);
    if (feed === undefined) missing.push(feedId);
    else feeds.push(feed);
  }
  return { feeds, missing };
}

function feedProblem(feedId: string, code: string, message: string) {
  return {
    code,
    message,
    impact: `RSS/Atom feed ${feedId} could not be fully checked within the current scope.`,
    path: ["feeds", feedId],
    requiresHuman: false,
  };
}

function identityKey(
  feed: FeedDefinition,
  item: ParsedFeedItem,
): { readonly key: string; readonly kind: "id" | "url" } | undefined {
  const identity = stableEntryIdentity(item, feed.url);
  if (identity === undefined) return undefined;
  const key = `${identity.kind}:${identity.value}`;
  if (key.length > 1024 || key.includes("\u0000")) return undefined;
  return { key, kind: identity.kind };
}

function sourceRef(feed: FeedDefinition, item: ParsedFeedItem): string {
  if (item.url !== null) {
    const normalized = normalizeMediaUrl(item.url, feed.url);
    if (normalized !== undefined) return normalized;
  }
  return feed.url;
}

function contentFingerprint(
  feed: FeedDefinition,
  parsedFeed: FeedRequestResult & { readonly status: "ok" },
  item: ParsedFeedItem,
  key: string,
  prepared: PreparedFeedItem,
): string {
  const snapshot = JSON.stringify({
    key,
    feed: {
      id: feed.id,
      url: feed.url,
      title: feed.title ?? parsedFeed.feed.title,
      format: parsedFeed.feed.meta,
    },
    item: {
      id: item.id,
      url: item.url,
      title: item.title,
      description: item.description,
      content: item.content,
      sourcePublishedAt: item.sourcePublishedAt,
      sourceModifiedAt: item.sourceModifiedAt,
      authors: item.authors,
      categories: item.categories,
      image: item.image,
      media: item.media,
    },
    body: {
      source: prepared.bodySource,
      type: prepared.bodyType,
      markdown: prepared.cleanResult.markdown,
      text: prepared.cleanResult.text,
      media: prepared.cleanResult.media,
      invalidMedia: prepared.cleanResult.invalidMedia,
    },
  });
  return createHash("sha256").update(snapshot).digest("hex");
}

function enrichedContentFingerprint(
  atomFingerprint: string,
  enriched: EnrichedGitHubRelease,
): string {
  const snapshot = JSON.stringify({
    atomFingerprint,
    release: {
      releaseId: enriched.release.releaseId,
      tagName: enriched.release.tagName,
      name: enriched.release.name,
      body: enriched.release.body,
      publishedAtRaw: enriched.release.publishedAtRaw,
      htmlUrl: enriched.release.htmlUrl,
      prerelease: enriched.release.prerelease,
      draft: enriched.release.draft,
      assets: enriched.release.assets,
    },
    atomUpdatedAt: enriched.extension.atomUpdatedAt,
  });
  return createHash("sha256").update(snapshot).digest("hex");
}

function githubSourceAccessOption(context: RssContext) {
  if (context.sourceAccess === undefined) return undefined;
  const groups = (
    context.config as {
      readonly sourceAccess?: {
        readonly groups?: Record<
          string,
          { readonly sources?: unknown } | undefined
        >;
      };
    }
  ).sourceAccess?.groups;
  if (groups === undefined || groups === null || typeof groups !== "object") {
    return undefined;
  }
  const coversSite = (group: { readonly sources?: unknown } | undefined) =>
    group !== undefined &&
    group !== null &&
    typeof group === "object" &&
    Array.isArray(group.sources) &&
    group.sources.includes("site");
  for (const candidate of ["github-api", "github", "rss"]) {
    if (coversSite(groups[candidate])) {
      return { client: context.sourceAccess, groupId: candidate };
    }
  }
  for (const [candidate, group] of Object.entries(groups)) {
    if (coversSite(group)) {
      return { client: context.sourceAccess, groupId: candidate };
    }
  }
  return undefined;
}

function entryExtensions(
  feed: FeedDefinition,
  parsedFeed: FeedRequestResult & { readonly status: "ok" },
  item: ParsedFeedItem,
  prepared: PreparedFeedItem,
  enriched?: EnrichedGitHubRelease,
): FeedExtensions {
  return {
    feed: {
      id: feed.id,
      url: feed.url,
      title: feed.title ?? parsedFeed.feed.title,
      description: parsedFeed.feed.description,
      link: parsedFeed.feed.url,
      language: parsedFeed.feed.language,
      format: parsedFeed.feed.meta,
      generator: parsedFeed.feed.generator,
    },
    authors: item.authors
      .map(({ name, email }) => name ?? email)
      .filter((author): author is string => author !== null),
    categories: item.categories.map(({ term }) => term),
    item: {
      id: item.id,
      url: item.url,
      bodyType: prepared.bodyType,
      bodySource: prepared.bodySource,
      authors: item.authors,
      categories: item.categories,
      image: item.image,
    },
    media: prepared.cleanResult.media.map(({ url, mediaType, title }) => ({
      url,
      mediaType: mediaType ?? null,
      title: title ?? null,
    })),
    feedId: feed.id,
    ...(enriched === undefined
      ? {}
      : {
          releaseId: enriched.extension.releaseId,
          tagName: enriched.extension.tagName,
          githubRelease: enriched.extension,
        }),
  };
}

async function submitEntry(
  context: RssContext,
  feed: FeedDefinition,
  parsedFeed: FeedRequestResult & { readonly status: "ok" },
  item: ParsedFeedItem,
  key: string,
  prepared: PreparedFeedItem,
  enriched?: EnrichedGitHubRelease,
): Promise<{
  readonly hasMediaFailures: boolean;
  readonly problems: readonly {
    readonly message: string;
    readonly stage?: string | undefined;
    readonly target?: string | undefined;
  }[];
}> {
  const uploaded = new Map<string, ArchiveResourceMetadata>();
  const missing: { path: string; reason: string }[] = [];
  const failures: {
    readonly message: string;
    readonly stage?: string | undefined;
    readonly target?: string | undefined;
  }[] = [];

  for (const [index, rawUrl] of prepared.cleanResult.invalidMedia.entries()) {
    const reason = `The media URL is not a reachable HTTP or HTTPS URL: ${rawUrl}`;
    missing.push({ path: `media.invalid.${index}`, reason });
    failures.push({
      message: reason,
      stage: "downloading-media",
      target: rawUrl,
    });
  }

  let hasMediaFailures = false;
  for (const [index, candidate] of prepared.cleanResult.media.entries()) {
    if (context.signal.aborted) throw context.signal.reason;
    try {
      const response = await fetchMedia(candidate, context.signal);
      const result = await context.resources.upload(
        response.body,
        response.mediaType,
      );
      if (!result.ok) {
        const reason = `Media at ${candidate.url} could not be archived: ${result.error.message}`;
        missing.push({ path: `media.${index}`, reason });
        failures.push({
          message: reason,
          stage: "uploading-media",
          target: candidate.url,
        });
        hasMediaFailures = true;
        continue;
      }
      uploaded.set(candidate.url, result.resource);
    } catch (error) {
      if (context.signal.aborted) throw error;
      const reason =
        error instanceof FeedRequestError
          ? `Media at ${candidate.url} could not be retrieved or archived in this run: ${error.message}`
          : `Media at ${candidate.url} could not be retrieved or archived in this run.`;
      missing.push({ path: `media.${index}`, reason });
      failures.push({
        message: reason,
        stage: "downloading-media",
        target: candidate.url,
      });
      hasMediaFailures = true;
    }
  }

  const effectiveTitle =
    enriched !== undefined ? enriched.title : item.title?.trim() || null;
  const effectiveSourceRef =
    enriched !== undefined ? enriched.sourceRef : sourceRef(feed, item);
  const effectivePublishedAt =
    enriched !== undefined
      ? enriched.sourcePublishedAt
      : item.sourcePublishedAt;
  const effectiveModifiedAt =
    enriched !== undefined ? enriched.sourceModifiedAt : item.sourceModifiedAt;

  const bodyWithResources = prepared.cleanResult.renderArchiveBody(uploaded);
  const resources = [...archiveResourceManifest([...uploaded.values()])];
  const renderedMarkdown = bodyWithResources.markdown;
  const cleanedText = prepared.cleanResult.text;
  const searchText = [effectiveTitle ?? undefined, cleanedText.trim()]
    .filter((value): value is string => value !== undefined && value.length > 0)
    .join("\n");
  const hasBodyRepresentation =
    renderedMarkdown.length > 0 ||
    cleanedText.length > 0 ||
    searchText.length > 0;

  const state = {
    sourceKey: { namespace: `rss:${feed.id}`, key },
    sourceRef: effectiveSourceRef,
    title: effectiveTitle,
    sourcePublishedAt: effectivePublishedAt,
    sourceModifiedAt: effectiveModifiedAt,
    extensions: entryExtensions(feed, parsedFeed, item, prepared, enriched),
    ...(hasBodyRepresentation
      ? {
          body: {
            ...(renderedMarkdown.length === 0
              ? {}
              : { markdown: renderedMarkdown }),
            ...(cleanedText.length === 0 ? {} : { text: cleanedText }),
            ...(searchText.length === 0 ? {} : { searchText }),
          },
        }
      : {}),
    ...(resources.length === 0 ? {} : { resources }),
    capture: {
      scope: {
        feedId: feed.id,
        feedUrl: feed.url,
        entryIdentity: key,
        bodySource: prepared.bodySource,
        archivedMediaCount: uploaded.size,
      },
      completeness:
        missing.length === 0 ? ("complete" as const) : ("partial" as const),
      missing,
    },
  };

  await context.archive.submit({ items: [state] });
  return {
    hasMediaFailures,
    problems: failures,
  };
}

function feedItemsWithIdentity(
  feed: FeedDefinition,
  items: readonly ParsedFeedItem[],
): {
  readonly entries: readonly {
    readonly item: ParsedFeedItem;
    readonly key: string | undefined;
    readonly kind: "id" | "url" | undefined;
    readonly duplicate: boolean;
  }[];
  readonly problems: readonly string[];
} {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  const identities = items.map((item) => {
    const identity = identityKey(feed, item);
    if (identity === undefined) return undefined;
    if (seen.has(identity.key)) duplicates.add(identity.key);
    seen.add(identity.key);
    return identity;
  });
  const problems: string[] = [];
  const entries = items.map((item, index) => {
    const identity = identities[index];
    if (identity === undefined) {
      problems.push(
        "The entry has no verifiable RSS GUID, Atom ID, or HTTP link to use as its stable identity.",
      );
      return { item, key: undefined, kind: undefined, duplicate: false };
    }
    const duplicate = duplicates.has(identity.key);
    if (duplicate) {
      problems.push(
        `Duplicate source identity in the same feed: ${identity.key}.`,
      );
    }
    return { item, key: identity.key, kind: identity.kind, duplicate };
  });
  return { entries, problems };
}

function feedReadFailure(
  feedId: string,
  error: unknown,
): {
  readonly message: string;
  readonly unavailable: boolean;
  readonly stage?: string;
  readonly target?: string;
  readonly abortCause?: ManualRunAbortCause;
} {
  if (!(error instanceof FeedRequestError)) {
    return {
      message: `RSS/Atom feed ${feedId} could not be read.`,
      unavailable: false,
    };
  }
  const status = error.statusCode;
  const unavailable =
    status !== undefined &&
    status >= 400 &&
    status < 500 &&
    status !== 408 &&
    status !== 429;
  return {
    message: `RSS/Atom feed ${feedId} could not be checked: ${error.message}`,
    unavailable,
    ...(error.stage === undefined ? {} : { stage: error.stage }),
    ...(error.target === undefined ? {} : { target: error.target }),
    ...(error.abortCause === undefined ? {} : { abortCause: error.abortCause }),
  };
}

async function checkFeeds(context: RssContext, params: ActionParams) {
  const selected = selectedFeeds(context.config, params);
  const problems = selected.missing.map((feedId) =>
    feedProblem(
      feedId,
      "rss_feed_not_configured",
      `This run selected an unconfigured feed: ${feedId}.`,
    ),
  );
  let unavailable = selected.missing.length > 0;
  let unknown = false;

  for (const feed of selected.feeds) {
    if (context.signal.aborted) throw context.signal.reason;
    try {
      const response = await requestFeed(feed.url, {}, context.signal);
      if (response.status === "not-modified") {
        unknown = true;
        problems.push(
          feedProblem(
            feed.id,
            "rss_feed_body_unavailable",
            "The feed did not return the body required for this check.",
          ),
        );
        continue;
      }
      const entries = feedItemsWithIdentity(feed, response.feed.items);
      if (entries.problems.length > 0) {
        unavailable = true;
        for (const message of entries.problems) {
          problems.push(
            feedProblem(feed.id, "rss_entry_identity_unavailable", message),
          );
        }
      }

      let emptyBodyCount = 0;
      let probedGitHubRelease = false;

      for (const entry of entries.entries) {
        if (entry.duplicate) continue;
        const baseUrl = sourceRef(feed, entry.item);
        const prepared = prepareFeedItem(feed, entry.item, baseUrl);
        const githubTarget = resolveGitHubReleaseTarget(
          feed,
          entry.item,
          context.config.githubApiBaseUrl,
        );
        if (githubTarget !== undefined) {
          if (!probedGitHubRelease) {
            probedGitHubRelease = true;
            await fetchGitHubReleaseForEntry({
              feed,
              item: entry.item,
              target: githubTarget,
              fallbackSourceRef: baseUrl,
              atomPrepared: prepared,
              signal: context.signal,
              sourceAccess: githubSourceAccessOption(context),
            });
          }
          continue;
        }
        if (!prepared.isComplete) {
          emptyBodyCount += 1;
        }
      }

      if (emptyBodyCount > 0) {
        unavailable = true;
        problems.push(
          feedProblem(
            feed.id,
            "rss_entry_body_unavailable",
            `${emptyBodyCount} entries have no body or usable content.`,
          ),
        );
      }
    } catch (error) {
      if (context.signal.aborted) throw error;
      const failure = feedReadFailure(feed.id, error);
      unavailable ||= failure.unavailable;
      unknown ||= !failure.unavailable;
      problems.push(
        feedProblem(feed.id, "rss_feed_unavailable", failure.message),
      );
    }
  }

  return {
    availability: unavailable
      ? ("unavailable" as const)
      : unknown
        ? ("unknown" as const)
        : ("available" as const),
    scope: selected.feeds.map(({ id }) => id),
    basis:
      "Read and parse the selected RSS/Atom feeds to check entry identities and content coverage. This check skips media downloads, resource uploads, archiving, and sync state writes.",
    problems,
  };
}

function failureFromProblems(
  problems: readonly {
    readonly feedId: string;
    readonly message: string;
    readonly path?: readonly (string | number)[];
    readonly stage?: string;
    readonly target?: string;
    readonly abortCause?: ManualRunAbortCause;
  }[],
  completedScopes: readonly string[],
) {
  const examples = problems
    .slice(0, 8)
    .map(({ feedId, message }) => `${feedId}: ${message}`);
  const more =
    problems.length > examples.length
      ? `, plus ${problems.length - examples.length} more issues`
      : "";
  const completed =
    completedScopes.length === 0
      ? ""
      : `Successful feeds were retained: ${completedScopes.map((scope) => scope.slice("feed:".length)).join(", ")}. `;
  const first = problems[0];
  return sourceAdapterActionError(
    {
      code: "rss_collection_incomplete",
      message: `RSS/Atom collection was incomplete: ${examples.join("; ")}${more}`,
      impact: `${completed}Previously submitted material remains archived. Sync state for affected feeds does not advance.`,
      ...(first?.path === undefined ? {} : { path: [...first.path] }),
      requiresHuman: false,
      ...(first?.stage === undefined ? {} : { stage: first.stage }),
      ...(first?.target === undefined ? {} : { target: first.target }),
      ...(first?.abortCause === undefined
        ? {}
        : { abortCause: first.abortCause }),
    },
    completedScopes,
  );
}

type CollectionProblem = {
  feedId: string;
  message: string;
  path?: readonly (string | number)[];
  stage?: string;
  target?: string;
  abortCause?: ManualRunAbortCause;
};

async function processAndSubmitFeedEntry(input: {
  readonly mode: "collect" | "sync";
  readonly context: RssContext;
  readonly state: Awaited<ReturnType<typeof loadIncrementalSyncState>>;
  readonly feed: FeedDefinition;
  readonly response: FeedRequestResult & { readonly status: "ok" };
  readonly item: ParsedFeedItem;
  readonly entryKey: string;
  readonly previous: IncrementalEntryRecord | undefined;
  readonly problems: CollectionProblem[];
}): Promise<{ readonly failed: boolean }> {
  const {
    mode,
    context,
    state,
    feed,
    response,
    item,
    entryKey,
    previous,
    problems,
  } = input;
  const baseUrl = sourceRef(feed, item);
  const atomPrepared = prepareFeedItem(feed, item, baseUrl);
  const atomFingerprint = contentFingerprint(
    feed,
    response,
    item,
    entryKey,
    atomPrepared,
  );
  const githubTarget = resolveGitHubReleaseTarget(
    feed,
    item,
    context.config.githubApiBaseUrl,
  );

  if (mode === "sync" && previous?.fingerprint === atomFingerprint) {
    return { failed: false };
  }

  if (githubTarget === undefined) {
    if (!atomPrepared.isComplete) {
      problems.push({
        feedId: feed.id,
        message: `Entry ${entryKey}: ${atomPrepared.missingReason ?? "No readable body content."}`,
        path: ["feeds", feed.id, "items", entryKey],
        stage: "extracting-article",
        target: baseUrl,
      });
      return { failed: true };
    }
    if (
      mode === "collect" &&
      previous?.fingerprint === atomFingerprint &&
      previous.archivedCompleteness === "complete" &&
      atomPrepared.cleanResult.invalidMedia.length === 0
    ) {
      return { failed: false };
    }
  }

  try {
    let enriched: EnrichedGitHubRelease | undefined;
    let effectivePrepared = atomPrepared;
    let archivedFingerprint: string | undefined;

    if (githubTarget !== undefined) {
      enriched = await fetchGitHubReleaseForEntry({
        feed,
        item,
        target: githubTarget,
        fallbackSourceRef: baseUrl,
        atomPrepared,
        signal: context.signal,
        sourceAccess: githubSourceAccessOption(context),
      });
      if (!enriched.prepared.isComplete) {
        problems.push({
          feedId: feed.id,
          message: `Entry ${entryKey}: ${enriched.prepared.missingReason ?? "No readable body content."}`,
          path: ["feeds", feed.id, "items", entryKey],
          stage: "extracting-article",
          target: enriched.sourceRef,
        });
        return { failed: true };
      }
      effectivePrepared = enriched.prepared;
      archivedFingerprint = enrichedContentFingerprint(
        atomFingerprint,
        enriched,
      );
      if (
        mode === "collect" &&
        previous?.archivedCompleteness === "complete" &&
        previous.archivedFingerprint === archivedFingerprint &&
        effectivePrepared.cleanResult.invalidMedia.length === 0
      ) {
        return { failed: false };
      }
    }

    const archived = await submitEntry(
      context,
      feed,
      response,
      item,
      entryKey,
      effectivePrepared,
      enriched,
    );
    const entryRecord: IncrementalEntryRecord = {
      fingerprint: atomFingerprint,
      ...(archivedFingerprint === undefined ? {} : { archivedFingerprint }),
      ...(enriched?.release.publishedAtRaw
        ? { publishedAt: enriched.release.publishedAtRaw }
        : {}),
      ...(item.rawModified ? { updatedAt: item.rawModified } : {}),
      ...(enriched !== undefined ? { articleUrl: enriched.sourceRef } : {}),
      archivedCompleteness: archived.hasMediaFailures ? "partial" : "complete",
    };
    upsertIncrementalScopeEntry(state, feed.id, entryKey, entryRecord);
    await saveIncrementalSyncState(context, state);

    if (archived.problems.length > 0) {
      for (const problem of archived.problems) {
        problems.push({
          feedId: feed.id,
          message: `Entry ${entryKey}: ${problem.message}`,
          path: ["feeds", feed.id, "items", entryKey],
          ...(problem.stage === undefined ? {} : { stage: problem.stage }),
          ...(problem.target === undefined ? {} : { target: problem.target }),
        });
      }
      return { failed: true };
    }
    return { failed: false };
  } catch (error) {
    if (context.signal.aborted) throw error;
    const diagnostics = extractFailureDiagnostics(error);
    problems.push({
      feedId: feed.id,
      message:
        error instanceof Error
          ? `Entry ${entryKey} could not be submitted: ${error.message}`
          : `Entry ${entryKey} could not be submitted.`,
      path: ["feeds", feed.id, "items", entryKey],
      ...(diagnostics.stage === undefined ? {} : { stage: diagnostics.stage }),
      ...(diagnostics.target === undefined
        ? {}
        : { target: diagnostics.target }),
      ...(diagnostics.abortCause === undefined
        ? {}
        : { abortCause: diagnostics.abortCause }),
    });
    return { failed: true };
  }
}

async function collectFeeds(
  context: RssContext,
  params: ActionParams,
): Promise<{ readonly completedScopes: readonly string[] }> {
  const selected = selectedFeeds(context.config, params);
  const problems: CollectionProblem[] = selected.missing.map((feedId) => ({
    feedId,
    message: `This run selected an unconfigured feed: ${feedId}.`,
    path: ["feedIds", feedId],
  }));

  const state = await loadIncrementalSyncState(context);
  const completedScopes: string[] = [];

  for (const feed of selected.feeds) {
    if (context.signal.aborted) throw context.signal.reason;

    const scopeState = state.scopes[feed.id];
    const sameFeedUrl =
      scopeState !== undefined && scopeState.scopeUrl === feed.url;
    const entriesWithKeys =
      scopeState !== undefined ? Object.entries(scopeState.entries) : [];
    const needsLegacyGitHubEnrichment = entriesWithKeys.some(
      ([entryKey, entry]) =>
        entry.archivedFingerprint === undefined &&
        (isProbablyGitHubReleaseFeedUrl(feed.url) ||
          feed.githubApiBaseUrl !== undefined ||
          context.config.githubApiBaseUrl !== undefined ||
          entryKey.startsWith("id:tag:github.com,2008:Repository/")),
    );
    const allComplete =
      sameFeedUrl &&
      entriesWithKeys.length > 0 &&
      !needsLegacyGitHubEnrichment &&
      entriesWithKeys.every(
        ([, entry]) => entry.archivedCompleteness === "complete",
      );
    const validators = allComplete
      ? { etag: scopeState?.etag, lastModified: scopeState?.lastModified }
      : {};

    let response: FeedRequestResult;
    try {
      response = await requestFeed(feed.url, validators, context.signal);
    } catch (error) {
      if (context.signal.aborted) throw context.signal.reason ?? error;
      const failure = feedReadFailure(feed.id, error);
      problems.push({
        feedId: feed.id,
        message: failure.message,
        path: ["feeds", feed.id],
        ...(failure.stage === undefined ? {} : { stage: failure.stage }),
        ...(failure.target === undefined ? {} : { target: failure.target }),
        ...(failure.abortCause === undefined
          ? {}
          : { abortCause: failure.abortCause }),
      });
      continue;
    }

    if (response.status === "not-modified") {
      if (
        validators.etag === undefined &&
        validators.lastModified === undefined
      ) {
        problems.push({
          feedId: feed.id,
          message:
            "The feed returned HTTP 304 without valid conditional headers, so entry content could not be confirmed.",
          path: ["feeds", feed.id],
        });
      } else {
        completedScopes.push(`feed:${feed.id}`);
      }
      continue;
    }

    const entries = feedItemsWithIdentity(feed, response.feed.items);
    let feedFailed = false;
    for (const message of entries.problems) {
      feedFailed = true;
      problems.push({
        feedId: feed.id,
        message,
        path: ["feeds", feed.id, "items"],
      });
    }

    const duplicateSeen = new Set<string>();

    for (const entry of entries.entries) {
      if (entry.key === undefined) continue;
      if (entry.duplicate || duplicateSeen.has(entry.key)) continue;
      duplicateSeen.add(entry.key);
      const outcome = await processAndSubmitFeedEntry({
        mode: "collect",
        context,
        state,
        feed,
        response,
        item: entry.item,
        entryKey: entry.key,
        previous: scopeState?.entries[entry.key],
        problems,
      });
      if (outcome.failed) {
        feedFailed = true;
      }
    }

    if (!feedFailed) {
      if (scopeState === undefined || !sameFeedUrl) {
        initializeIncrementalScope(state, feed.id, {
          scopeUrl: feed.url,
          initializedAt: context.referenceTime,
          etag: response.validators.etag,
          lastModified: response.validators.lastModified,
          entries: state.scopes[feed.id]?.entries,
        });
      } else {
        updateIncrementalScopeValidators(state, feed.id, {
          etag: response.validators.etag,
          lastModified: response.validators.lastModified,
        });
      }
      await saveIncrementalSyncState(context, state);
      completedScopes.push(`feed:${feed.id}`);
    }
  }

  if (problems.length > 0) throw failureFromProblems(problems, completedScopes);
  return { completedScopes };
}

async function syncFeeds(
  context: RssContext,
  params: ActionParams,
): Promise<z.infer<typeof syncOutputSchema>> {
  const selected = selectedFeeds(context.config, params);
  const problems: CollectionProblem[] = selected.missing.map((feedId) => ({
    feedId,
    message: `This run selected an unconfigured feed: ${feedId}.`,
    path: ["feedIds", feedId],
  }));

  const state = await loadIncrementalSyncState(context);
  const completedScopes: string[] = [];
  const initializedScopes: string[] = [];

  for (const feed of selected.feeds) {
    if (context.signal.aborted) throw context.signal.reason;

    const isInitialized = isIncrementalScopeInitialized(
      state,
      feed.id,
      feed.url,
    );
    const scopeState = state.scopes[feed.id];

    if (!isInitialized || scopeState === undefined) {
      // Initial sync: establish baseline only without archiving items
      let response: FeedRequestResult;
      try {
        response = await requestFeed(feed.url, {}, context.signal);
      } catch (error) {
        if (context.signal.aborted) throw context.signal.reason ?? error;
        const failure = feedReadFailure(feed.id, error);
        problems.push({
          feedId: feed.id,
          message: failure.message,
          path: ["feeds", feed.id],
          ...(failure.stage === undefined ? {} : { stage: failure.stage }),
          ...(failure.target === undefined ? {} : { target: failure.target }),
          ...(failure.abortCause === undefined
            ? {}
            : { abortCause: failure.abortCause }),
        });
        continue;
      }

      if (response.status === "not-modified") {
        problems.push({
          feedId: feed.id,
          message:
            "The feed returned HTTP 304 while establishing the baseline without conditional headers, so entry content could not be confirmed.",
          path: ["feeds", feed.id],
        });
        continue;
      }

      const entries = feedItemsWithIdentity(feed, response.feed.items);
      let feedFailed = false;
      for (const message of entries.problems) {
        feedFailed = true;
        problems.push({
          feedId: feed.id,
          message,
          path: ["feeds", feed.id, "items"],
        });
      }

      let emptyBodyCount = 0;
      const baselineEntries: Record<string, IncrementalEntryRecord> = {};
      const duplicateSeen = new Set<string>();

      for (const entry of entries.entries) {
        if (
          entry.key === undefined ||
          entry.duplicate ||
          duplicateSeen.has(entry.key)
        ) {
          continue;
        }
        duplicateSeen.add(entry.key);
        const baseUrl = sourceRef(feed, entry.item);
        const prepared = prepareFeedItem(feed, entry.item, baseUrl);
        const githubTarget = resolveGitHubReleaseTarget(
          feed,
          entry.item,
          context.config.githubApiBaseUrl,
        );
        if (githubTarget === undefined && !prepared.isComplete) {
          emptyBodyCount += 1;
        }

        const fingerprint = contentFingerprint(
          feed,
          response,
          entry.item,
          entry.key,
          prepared,
        );
        baselineEntries[entry.key] = {
          fingerprint,
          archivedCompleteness: "baseline",
        };
      }

      if (emptyBodyCount > 0) {
        feedFailed = true;
        problems.push({
          feedId: feed.id,
          message: `${emptyBodyCount} entries have no body or usable content.`,
          path: ["feeds", feed.id],
        });
      }

      if (feedFailed) {
        continue;
      }

      initializeIncrementalScope(state, feed.id, {
        scopeUrl: feed.url,
        initializedAt: context.referenceTime,
        etag: response.validators.etag,
        lastModified: response.validators.lastModified,
        entries: baselineEntries,
      });
      await saveIncrementalSyncState(context, state);
      completedScopes.push(`feed:${feed.id}`);
      initializedScopes.push(`feed:${feed.id}`);
      continue;
    }

    // Initialized scope: conditional request and incremental archiving
    const validators = {
      etag: scopeState.etag,
      lastModified: scopeState.lastModified,
    };
    let response: FeedRequestResult;
    try {
      response = await requestFeed(feed.url, validators, context.signal);
    } catch (error) {
      if (context.signal.aborted) throw context.signal.reason ?? error;
      const failure = feedReadFailure(feed.id, error);
      problems.push({
        feedId: feed.id,
        message: failure.message,
        path: ["feeds", feed.id],
        ...(failure.stage === undefined ? {} : { stage: failure.stage }),
        ...(failure.target === undefined ? {} : { target: failure.target }),
        ...(failure.abortCause === undefined
          ? {}
          : { abortCause: failure.abortCause }),
      });
      continue;
    }

    if (response.status === "not-modified") {
      if (
        validators.etag === undefined &&
        validators.lastModified === undefined
      ) {
        problems.push({
          feedId: feed.id,
          message:
            "The feed returned HTTP 304 without valid conditional headers, so entry content could not be confirmed.",
          path: ["feeds", feed.id],
        });
      } else {
        completedScopes.push(`feed:${feed.id}`);
      }
      continue;
    }

    const entries = feedItemsWithIdentity(feed, response.feed.items);
    let feedFailed = false;
    for (const message of entries.problems) {
      feedFailed = true;
      problems.push({
        feedId: feed.id,
        message,
        path: ["feeds", feed.id, "items"],
      });
    }

    const duplicateSeen = new Set<string>();
    for (const entry of entries.entries) {
      if (
        entry.key === undefined ||
        entry.duplicate ||
        duplicateSeen.has(entry.key)
      ) {
        continue;
      }
      duplicateSeen.add(entry.key);
      const outcome = await processAndSubmitFeedEntry({
        mode: "sync",
        context,
        state,
        feed,
        response,
        item: entry.item,
        entryKey: entry.key,
        previous: scopeState.entries[entry.key],
        problems,
      });
      if (outcome.failed) {
        feedFailed = true;
      }
    }

    if (!feedFailed) {
      updateIncrementalScopeValidators(state, feed.id, {
        etag: response.validators.etag,
        lastModified: response.validators.lastModified,
      });
      await saveIncrementalSyncState(context, state);
      completedScopes.push(`feed:${feed.id}`);
    }
  }

  if (problems.length > 0) throw failureFromProblems(problems, completedScopes);
  return { completedScopes, initializedScopes };
}

export const sourceAdapter = defineSourceAdapter({
  id: "rss-atom",
  version: "1.0.2",
  description:
    "Read multiple RSS/Atom feeds and archive the content, structure, and media they provide.",
  environment: {
    browser: { required: false, profileReuseAfterRestart: false },
  },
  configSchema: sourceAdapterConfigSchema,
  extensionsSchema: feedExtensionsSchema,
  stateSchema: incrementalSyncStateSchema,
  actions: {
    check: defineSourceAdapterAction(
      sourceAdapterConfigSchema,
      feedExtensionsSchema,
      {
        description:
          "Check whether the selected RSS/Atom feeds are reachable and report entry identities and content coverage.",
        params: actionParamsSchema,
        output: checkOutputSchema,
        execute: checkFeeds,
      },
    ),
    collect: defineSourceAdapterAction(
      sourceAdapterConfigSchema,
      feedExtensionsSchema,
      {
        description:
          "Read new and edited entries from the selected feeds and archive their content and available media.",
        params: actionParamsSchema,
        output: collectOutputSchema,
        execute: collectFeeds,
      },
    ),
    sync: defineSourceAdapterAction(
      sourceAdapterConfigSchema,
      feedExtensionsSchema,
      {
        description:
          "Sync new and edited entries from the selected feeds. The first run only establishes a baseline.",
        params: actionParamsSchema,
        output: syncOutputSchema,
        execute: syncFeeds,
      },
    ),
  },
});
