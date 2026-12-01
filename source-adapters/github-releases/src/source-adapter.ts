// GitHub Releases source adapter for official releases discovery, pagination backfill, and archive submission.
import {
  defineSourceAdapter,
  defineSourceAdapterAction,
  hasIncrementalEntryChanged,
  incrementalSyncStateSchema,
  initializeIncrementalScope,
  isIncrementalScopeInitialized,
  loadIncrementalSyncState,
  readFailureDiagnosticContext,
  recordIncrementalArchivedEntry,
  recordIncrementalBaselineEntry,
  recordIncrementalBodyGapEntry,
  saveIncrementalSyncState,
  searchSummaryField,
  sourceAccessConfigSchema,
  sourceAdapterActionError,
  updateIncrementalScopeValidators,
  upsertIncrementalScopeEntry,
  type IncrementalEntryRecord,
  type ManualRunAbortCause,
  type SourceAccessKind,
  type SourceAdapterContext,
} from "@binny/source-adapter-sdk";
import {
  defaultGitHubApiBaseUrl,
  fetchGitHubReleaseByTag,
  fetchGitHubReleasesPage,
  GitHubReleaseApiError,
  parseGitHubReleaseAtomTarget,
  parseGitHubRepositorySlug,
  type GitHubReleaseRecord,
} from "@binny/source-adapter-sdk/github-releases";
import { z } from "zod";

import {
  atomEntryFingerprint,
  buildReleaseArchiveItem,
  releaseRecordFingerprint,
  type DiscoverySource,
} from "./archive-item.ts";
import {
  AtomFeedError,
  fetchGitHubReleasesAtom,
  type AtomReleaseEntry,
} from "./atom.ts";

export const defaultRepositories = [
  "vllm-project/vllm",
  "ggml-org/llama.cpp",
  "huggingface/transformers",
  "ollama/ollama",
  "sgl-project/sglang",
] as const;

const defaultBackfillPages = 10;
const defaultPerPage = 30;
const defaultMaxRetryAfterMs = 15_000;

const httpUrlSchema = z
  .url("Must be a valid HTTP or HTTPS URL.")
  .max(4096, "URL cannot exceed 4096 characters.")
  .refine((value) => {
    const protocol = new URL(value).protocol;
    return protocol === "http:" || protocol === "https:";
  }, "URL must use http or https.")
  .refine((value) => {
    const url = new URL(value);
    return url.username.length === 0 && url.password.length === 0;
  }, "URL cannot embed credentials.");

const repositorySlugSchema = z
  .string()
  .min(3)
  .max(256)
  .refine(
    (value) => parseGitHubRepositorySlug(value) !== undefined,
    "Repository must be in owner/repo format.",
  );

const repositoryInputSchema = z
  .object({
    id: z.string().min(1).max(128).optional(),
    repository: repositorySlugSchema.describe(
      "GitHub repository slug in owner/repo format.",
    ),
    atomUrl: httpUrlSchema
      .optional()
      .describe(
        "Optional Releases Atom feed URL override for controlled replay or mirrors.",
      ),
    apiBaseUrl: httpUrlSchema
      .optional()
      .describe(
        "Optional GitHub REST API base URL override for this repository.",
      ),
  })
  .strict();

export const configSchema = z
  .object({
    repositories: z
      .array(repositoryInputSchema)
      .min(1)
      .max(64)
      .optional()
      .describe(
        "GitHub repositories to monitor. Defaults to vLLM, llama.cpp, Transformers, Ollama, and SGLang.",
      ),
    apiBaseUrl: httpUrlSchema
      .optional()
      .describe(
        "Default GitHub REST API base URL (defaults to https://api.github.com).",
      ),
    authorization: z
      .string()
      .min(1)
      .max(512)
      .optional()
      .describe(
        "Optional Authorization header value (e.g. Bearer token) for GitHub Release API requests.",
      ),
    maxBackfillPages: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe(
        "Maximum Release API pages to inspect when Atom updates overflow the feed window.",
      ),
    perPage: z
      .number()
      .int()
      .min(1)
      .max(100)
      .optional()
      .describe("Page size for GitHub Releases API list requests."),
    maxRetryAfterMs: z
      .number()
      .int()
      .min(0)
      .max(60_000)
      .optional()
      .describe(
        "Maximum Retry-After duration in milliseconds to wait within one run.",
      ),
    sourceAccess: sourceAccessConfigSchema.optional(),
  })
  .strict()
  .superRefine((raw, ctx) => {
    const repos = raw.repositories ?? [];
    const seenIds = new Set<string>();
    const seenSlugs = new Set<string>();
    for (const [index, entry] of repos.entries()) {
      const slug = parseGitHubRepositorySlug(entry.repository);
      if (slug === undefined) continue;
      const scopeId = entry.id ?? slug.repository;
      if (seenIds.has(scopeId)) {
        ctx.addIssue({
          code: "custom",
          path: ["repositories", index, "id"],
          message: `Duplicate repository scope identifier "${scopeId}".`,
        });
      }
      seenIds.add(scopeId);
      const canonicalSlug = slug.repository.toLowerCase();
      if (seenSlugs.has(canonicalSlug)) {
        ctx.addIssue({
          code: "custom",
          path: ["repositories", index, "repository"],
          message: `Duplicate GitHub repository "${slug.repository}".`,
        });
      }
      seenSlugs.add(canonicalSlug);
    }
  })
  .transform((raw) => {
    const defaultApiBaseUrl = (
      raw.apiBaseUrl ?? defaultGitHubApiBaseUrl
    ).replace(/\/+$/u, "");
    const rawRepos: readonly z.output<typeof repositoryInputSchema>[] =
      raw.repositories ??
      defaultRepositories.map((repository) => ({ repository }));
    const repositories = rawRepos.map((entry) => {
      const slug = parseGitHubRepositorySlug(entry.repository)!;
      return {
        id: entry.id ?? slug.repository,
        owner: slug.owner,
        repo: slug.repo,
        repository: slug.repository,
        atomUrl:
          entry.atomUrl ??
          `https://github.com/${slug.repository}/releases.atom`,
        apiBaseUrl: (entry.apiBaseUrl ?? defaultApiBaseUrl).replace(
          /\/+$/u,
          "",
        ),
      };
    });
    return {
      repositories,
      apiBaseUrl: defaultApiBaseUrl,
      ...(raw.authorization === undefined
        ? {}
        : { authorization: raw.authorization }),
      maxBackfillPages: raw.maxBackfillPages ?? defaultBackfillPages,
      perPage: raw.perPage ?? defaultPerPage,
      maxRetryAfterMs: raw.maxRetryAfterMs ?? defaultMaxRetryAfterMs,
      ...(raw.sourceAccess === undefined
        ? {}
        : { sourceAccess: raw.sourceAccess }),
    };
  });

export type GitHubReleasesConfig = z.output<typeof configSchema>;
export type ConfiguredRepository = GitHubReleasesConfig["repositories"][number];

const releaseAssetExtensionSchema = z
  .object({
    id: z.number().int().positive(),
    name: z.string().min(1),
    label: z.string().nullable(),
    contentType: z.string().min(1),
    size: z.number().int().nonnegative(),
    state: z.string().nullable(),
    downloadCount: z.number().int().nonnegative().nullable(),
    browserDownloadUrl: z.string().min(1),
  })
  .strict();

export const extensionsSchema = z
  .object({
    repository: searchSummaryField(
      z
        .string()
        .min(1)
        .describe("GitHub repository slug in owner/repo format."),
    ),
    owner: z.string().min(1).describe("GitHub repository owner or org name."),
    repo: z.string().min(1).describe("GitHub repository name."),
    releaseId: searchSummaryField(
      z
        .number()
        .int()
        .positive()
        .describe("Stable numeric GitHub release identifier."),
    ),
    tagName: searchSummaryField(
      z
        .string()
        .min(1)
        .describe("Git tag name associated with the GitHub release."),
    ),
    releaseName: z
      .string()
      .nullable()
      .describe(
        "Display name from the official Release object, or null when omitted.",
      ),
    prerelease: searchSummaryField(
      z
        .boolean()
        .describe("Whether the GitHub Release is marked as a prerelease."),
    ),
    draft: z
      .boolean()
      .describe("Whether the GitHub Release is marked as a draft."),
    atomUpdatedAt: searchSummaryField(
      z
        .string()
        .nullable()
        .describe(
          "Updated timestamp reported by Releases Atom for change detection, or null when discovered only via API pagination.",
        ),
    ),
    atomEntryId: z
      .string()
      .nullable()
      .describe("Atom entry ID when observed in the Releases Atom feed."),
    htmlUrl: z
      .string()
      .min(1)
      .describe("Canonical GitHub release web page URL."),
    assetCount: searchSummaryField(
      z
        .number()
        .int()
        .nonnegative()
        .describe("Number of release assets listed on the official release."),
    ),
    assetNames: z
      .array(z.string())
      .describe("File names of release assets attached to the release."),
    assets: z
      .array(releaseAssetExtensionSchema)
      .describe("Metadata manifest for release assets."),
    discoverySource: z
      .enum(["atom", "api-pagination", "explicit-collect"])
      .describe("Discovery path used to obtain this release observation."),
  })
  .strict();

export type GitHubReleasesExtensions = z.output<typeof extensionsSchema>;
type AdapterContext<TReport extends z.ZodType = never> = SourceAdapterContext<
  GitHubReleasesConfig,
  TReport,
  GitHubReleasesExtensions
>;

const checkParamsSchema = z
  .object({
    repositories: z
      .array(z.string().min(1))
      .max(64)
      .optional()
      .describe(
        "Optional repository slugs (owner/repo) or configured IDs to check.",
      ),
  })
  .strict();

const syncParamsSchema = z
  .object({
    repositories: z
      .array(z.string().min(1))
      .max(64)
      .optional()
      .describe(
        "Optional repository slugs (owner/repo) or configured IDs to sync.",
      ),
  })
  .strict();

const collectParamsSchema = z
  .object({
    repositories: z
      .array(z.string().min(1))
      .max(64)
      .optional()
      .describe(
        "Optional repository slugs (owner/repo) or configured IDs to collect.",
      ),
    tags: z
      .array(z.string().min(1))
      .max(64)
      .optional()
      .describe(
        "Optional git tag names to collect explicitly from selected repositories.",
      ),
    urls: z
      .array(httpUrlSchema)
      .max(64)
      .optional()
      .describe("Optional GitHub release tag URLs to collect explicitly."),
    maxPages: z
      .number()
      .int()
      .min(1)
      .max(50)
      .optional()
      .describe(
        "Maximum Release API list pages to collect per repository when tags and urls are omitted.",
      ),
  })
  .strict();

const checkProblemSchema = z
  .object({
    code: z.string().min(1),
    message: z.string().min(1),
    impact: z.string().min(1),
    path: z.array(z.union([z.string(), z.number()])).optional(),
    requiresHuman: z.boolean(),
  })
  .strict();

const checkOutputSchema = z
  .object({
    availability: z.enum(["available", "unavailable", "unknown"]),
    scope: z.array(z.string()),
    basis: z.string().min(1),
    problems: z.array(checkProblemSchema),
  })
  .strict();

const unconfirmedGapSchema = z
  .object({
    repository: z.string().min(1),
    pagesChecked: z.number().int().nonnegative(),
    perPage: z.number().int().positive(),
    oldestObservedTag: z.string().nullable(),
    oldestObservedReleaseId: z.number().int().positive().nullable(),
    oldestObservedPublishedAt: z.string().nullable(),
    reachedEndOfHistory: z.boolean(),
    reason: z.string().min(1),
  })
  .strict();

const reportProblemSchema = z
  .object({
    repository: z.string().min(1),
    tagName: z.string().optional(),
    stage: z.string().optional(),
    target: z.string().optional(),
    message: z.string().min(1),
  })
  .strict();

const syncReportSchema = z
  .object({
    archivedCount: z.number().int().nonnegative(),
    completedScopes: z.array(z.string()),
    unconfirmedGaps: z.array(unconfirmedGapSchema),
    problems: z.array(reportProblemSchema),
  })
  .strict();

const syncOutputSchema = z
  .object({
    completedScopes: z.array(z.string()),
    initializedScopes: z.array(z.string()),
    archivedCount: z.number().int().nonnegative(),
    backfilledCount: z.number().int().nonnegative().optional(),
    unconfirmedGaps: z.array(unconfirmedGapSchema).optional(),
  })
  .strict();

const collectOutputSchema = z
  .object({
    completedScopes: z.array(z.string()),
    archivedCount: z.number().int().nonnegative(),
  })
  .strict();

function resolveSourceAccessGroup(
  config: GitHubReleasesConfig,
  preferredGroups: readonly string[],
  source: SourceAccessKind = "site",
): string | undefined {
  const groups = (
    config as {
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
  const coversSource = (group: { readonly sources?: unknown } | undefined) =>
    group !== undefined &&
    group !== null &&
    typeof group === "object" &&
    Array.isArray(group.sources) &&
    group.sources.includes(source);
  for (const candidate of preferredGroups) {
    if (coversSource(groups[candidate])) return candidate;
  }
  for (const [candidate, group] of Object.entries(groups)) {
    if (coversSource(group)) return candidate;
  }
  return undefined;
}

function sourceAccessOption(
  context: AdapterContext,
  preferredGroups: readonly string[],
) {
  if (context.sourceAccess === undefined) return undefined;
  const groupId = resolveSourceAccessGroup(context.config, preferredGroups);
  if (groupId === undefined) return undefined;
  return { client: context.sourceAccess, groupId };
}

function selectRepositories(
  config: GitHubReleasesConfig,
  requested: readonly string[] | undefined,
): {
  readonly selected: readonly ConfiguredRepository[];
  readonly missing: readonly string[];
} {
  if (requested === undefined) {
    return { selected: config.repositories, missing: [] };
  }
  const selected: ConfiguredRepository[] = [];
  const missing: string[] = [];
  const seen = new Set<string>();
  for (const target of requested) {
    const normalized = target.trim().toLowerCase();
    const match = config.repositories.find(
      (repo) =>
        repo.id.toLowerCase() === normalized ||
        repo.repository.toLowerCase() === normalized,
    );
    if (match === undefined) {
      missing.push(target);
      continue;
    }
    if (!seen.has(match.id)) {
      seen.add(match.id);
      selected.push(match);
    }
  }
  return { selected, missing };
}

async function checkRepositories(
  context: AdapterContext,
  params: z.output<typeof checkParamsSchema>,
): Promise<z.input<typeof checkOutputSchema>> {
  const { selected, missing } = selectRepositories(
    context.config,
    params.repositories,
  );
  const problems: z.input<typeof checkProblemSchema>[] = missing.map(
    (repo) => ({
      code: "github_repository_not_configured",
      message: `Requested repository "${repo}" is not configured.`,
      impact: `Repository "${repo}" cannot be checked.`,
      path: ["repositories", repo],
      requiresHuman: false,
    }),
  );

  let unavailable = missing.length > 0;
  let unknown = false;

  for (const repo of selected) {
    if (context.signal.aborted) throw context.signal.reason;
    try {
      const atom = await fetchGitHubReleasesAtom({
        atomUrl: repo.atomUrl,
        signal: context.signal,
        sourceAccess: sourceAccessOption(context, ["github-atom", "github"]),
      });
      if (atom.status === "not-modified") {
        unknown = true;
        problems.push({
          code: "github_atom_not_modified",
          message: `Releases Atom feed for ${repo.repository} returned unexpected 304.`,
          impact: `Cannot verify current Atom entries for ${repo.repository}.`,
          path: ["repositories", repo.repository],
          requiresHuman: false,
        });
      } else if (atom.unparseableEntries > 0) {
        unavailable = true;
        problems.push({
          code: "github_atom_unparseable_entries",
          message: `Releases Atom feed for ${repo.repository} contained ${atom.unparseableEntries} unrecognized entry links.`,
          impact: `Some release tags for ${repo.repository} may not resolve cleanly.`,
          path: ["repositories", repo.repository],
          requiresHuman: false,
        });
      }
    } catch (error) {
      if (context.signal.aborted) throw error;
      const status =
        error instanceof AtomFeedError ? error.statusCode : undefined;
      if (status !== undefined && status >= 400 && status < 500) {
        unavailable = true;
      } else {
        unknown = true;
      }
      problems.push({
        code: "github_atom_unavailable",
        message: `Releases Atom check failed for ${repo.repository}: ${error instanceof Error ? error.message : String(error)}`,
        impact: `Cannot discover releases from Atom for ${repo.repository}.`,
        path: ["repositories", repo.repository],
        requiresHuman: false,
      });
    }

    try {
      await fetchGitHubReleasesPage({
        owner: repo.owner,
        repo: repo.repo,
        apiBaseUrl: repo.apiBaseUrl,
        authorization: context.config.authorization,
        maxRetryAfterMs: context.config.maxRetryAfterMs,
        perPage: 1,
        page: 1,
        signal: context.signal,
        sourceAccess: sourceAccessOption(context, ["github-api", "github"]),
      });
    } catch (error) {
      if (context.signal.aborted) throw error;
      const status =
        error instanceof GitHubReleaseApiError ? error.statusCode : undefined;
      const diagnostics = readFailureDiagnosticContext(error);
      void diagnostics;
      if (
        status !== undefined &&
        status >= 400 &&
        status < 500 &&
        status !== 429
      ) {
        unavailable = true;
      } else {
        unknown = true;
      }
      problems.push({
        code: "github_release_api_unavailable",
        message: `GitHub Release API check failed for ${repo.repository}: ${error instanceof Error ? error.message : String(error)}`,
        impact: `Cannot read official Release objects for ${repo.repository}.`,
        path: ["repositories", repo.repository],
        requiresHuman: false,
      });
    }
  }

  return {
    availability: unavailable
      ? "unavailable"
      : unknown
        ? "unknown"
        : "available",
    scope: selected.map((repo) => repo.id),
    basis:
      "Fetched each selected repository Releases Atom feed and probed page 1 of the official GitHub Releases API without archiving or mutating sync state.",
    problems,
  };
}

interface ActionProblem {
  readonly repository: string;
  readonly tagName?: string | undefined;
  readonly message: string;
  readonly path?: readonly (string | number)[] | undefined;
  readonly stage?: string | undefined;
  readonly target?: string | undefined;
  readonly abortCause?: ManualRunAbortCause | undefined;
}

function actionErrorFromProblems(
  problems: readonly ActionProblem[],
  completedScopes: readonly string[],
) {
  const examples = problems
    .slice(0, 8)
    .map(({ repository, tagName, message }) =>
      tagName === undefined
        ? `${repository}: ${message}`
        : `${repository} (${tagName}): ${message}`,
    );
  const more =
    problems.length > examples.length
      ? `; and ${problems.length - examples.length} more issue(s)`
      : "";
  const completedNote =
    completedScopes.length === 0
      ? ""
      : `Completed repositories: ${completedScopes.join(", ")}. `;
  const first = problems[0];
  return sourceAdapterActionError(
    {
      code: "github_releases_collection_incomplete",
      message: `GitHub Releases collection incomplete: ${examples.join("; ")}${more}`,
      impact: `${completedNote}Already committed release items remain archived; affected repositories retain gap records and do not advance conditional validators.`,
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

function problemFromError(
  repository: string,
  error: unknown,
  options: {
    readonly tagName?: string | undefined;
    readonly defaultStage: string;
    readonly defaultTarget: string;
    readonly path: readonly (string | number)[];
  },
): ActionProblem {
  const diagnostics = readFailureDiagnosticContext(error);
  return {
    repository,
    tagName: options.tagName,
    message: error instanceof Error ? error.message : String(error),
    path: options.path,
    stage: diagnostics.stage ?? options.defaultStage,
    target: diagnostics.target ?? options.defaultTarget,
    abortCause: diagnostics.abortCause,
  };
}

async function syncRepositories(
  context: AdapterContext<typeof syncReportSchema>,
  params: z.output<typeof syncParamsSchema>,
): Promise<z.input<typeof syncOutputSchema>> {
  const { selected, missing } = selectRepositories(
    context.config,
    params.repositories,
  );
  const problems: ActionProblem[] = missing.map((repo) => ({
    repository: repo,
    message: `Requested repository "${repo}" is not configured.`,
    path: ["repositories", repo],
  }));

  const state = await loadIncrementalSyncState(context);
  const completedScopes: string[] = [];
  const initializedScopes: string[] = [];
  const unconfirmedGaps: z.input<typeof unconfirmedGapSchema>[] = [];
  let archivedCount = 0;
  let backfilledCount = 0;

  for (const repo of selected) {
    if (context.signal.aborted) throw context.signal.reason;

    const initialized = isIncrementalScopeInitialized(
      state,
      repo.id,
      repo.atomUrl,
    );
    const scopeState = state.scopes[repo.id];

    if (!initialized || scopeState === undefined) {
      let atom;
      try {
        atom = await fetchGitHubReleasesAtom({
          atomUrl: repo.atomUrl,
          signal: context.signal,
          sourceAccess: sourceAccessOption(context, ["github-atom", "github"]),
        });
      } catch (error) {
        if (context.signal.aborted) throw error;
        problems.push(
          problemFromError(repo.repository, error, {
            defaultStage: "fetching-atom",
            defaultTarget: repo.atomUrl,
            path: ["repositories", repo.repository],
          }),
        );
        continue;
      }

      if (atom.status === "not-modified") {
        problems.push({
          repository: repo.repository,
          message:
            "Initial baseline Atom request returned unexpected HTTP 304 without conditional headers.",
          path: ["repositories", repo.repository],
          stage: "fetching-atom",
          target: repo.atomUrl,
        });
        continue;
      }

      if (atom.unparseableEntries > 0) {
        problems.push({
          repository: repo.repository,
          message: `Releases Atom feed contained ${atom.unparseableEntries} unrecognized entry links.`,
          path: ["repositories", repo.repository],
          stage: "parsing-atom",
          target: repo.atomUrl,
        });
        continue;
      }

      const baselineEntries: Record<string, IncrementalEntryRecord> = {};
      for (const entry of atom.entries) {
        if (baselineEntries[entry.target.tagName] !== undefined) continue;
        baselineEntries[entry.target.tagName] = recordIncrementalBaselineEntry({
          fingerprint: atomEntryFingerprint(entry),
          updatedAt: entry.atomUpdatedAt ?? undefined,
          articleUrl: entry.target.releaseUrl,
        });
      }

      initializeIncrementalScope(state, repo.id, {
        scopeUrl: repo.atomUrl,
        initializedAt: context.referenceTime,
        etag: atom.validators.etag,
        lastModified: atom.validators.lastModified,
        entries: baselineEntries,
      });
      await saveIncrementalSyncState(context, state);
      completedScopes.push(repo.id);
      initializedScopes.push(repo.id);
      continue;
    }

    const validators = {
      etag: scopeState.etag,
      lastModified: scopeState.lastModified,
    };

    let atom;
    try {
      atom = await fetchGitHubReleasesAtom({
        atomUrl: repo.atomUrl,
        signal: context.signal,
        validators,
        sourceAccess: sourceAccessOption(context, ["github-atom", "github"]),
      });
    } catch (error) {
      if (context.signal.aborted) throw error;
      problems.push(
        problemFromError(repo.repository, error, {
          defaultStage: "fetching-atom",
          defaultTarget: repo.atomUrl,
          path: ["repositories", repo.repository],
        }),
      );
      continue;
    }

    if (atom.status === "not-modified") {
      if (
        validators.etag === undefined &&
        validators.lastModified === undefined
      ) {
        problems.push({
          repository: repo.repository,
          message:
            "Releases Atom feed returned HTTP 304 without conditional headers.",
          path: ["repositories", repo.repository],
          stage: "fetching-atom",
          target: repo.atomUrl,
        });
      } else {
        completedScopes.push(repo.id);
      }
      continue;
    }

    let repoFailed = false;
    if (atom.unparseableEntries > 0) {
      repoFailed = true;
      problems.push({
        repository: repo.repository,
        message: `Releases Atom feed contained ${atom.unparseableEntries} unrecognized entry links.`,
        path: ["repositories", repo.repository],
        stage: "parsing-atom",
        target: repo.atomUrl,
      });
    }

    const deduplicatedAtomEntries: AtomReleaseEntry[] = [];
    const seenAtomTags = new Set<string>();
    for (const entry of atom.entries) {
      if (seenAtomTags.has(entry.target.tagName)) continue;
      seenAtomTags.add(entry.target.tagName);
      deduplicatedAtomEntries.push(entry);
    }

    const atomByTag = new Map(
      deduplicatedAtomEntries.map((entry) => [entry.target.tagName, entry]),
    );
    const allKnownKeys = Object.keys(scopeState.entries);
    const activeAnchorKeys =
      scopeState.unbridgedAnchorKeys !== undefined &&
      scopeState.unbridgedAnchorKeys.length > 0
        ? scopeState.unbridgedAnchorKeys.filter(
            (key) => scopeState.entries[key] !== undefined,
          )
        : allKnownKeys;
    const effectiveAnchorKeys =
      activeAnchorKeys.length > 0 ? activeAnchorKeys : allKnownKeys;
    const anchorSet = new Set(effectiveAnchorKeys);
    const hasKnownAnchors = effectiveAnchorKeys.length > 0;
    const atomOverlapsKnownAnchor = deduplicatedAtomEntries.some((entry) =>
      anchorSet.has(entry.target.tagName),
    );

    const prefetchedReleasesByTag = new Map<string, GitHubReleaseRecord>();
    const paginatedBackfillReleases: GitHubReleaseRecord[] = [];
    let unbridgedAnchorsUpdated = false;

    // When all Atom entries are unseen, releases overflowed the Atom window; paginate API to locate the prior anchor.
    if (
      hasKnownAnchors &&
      deduplicatedAtomEntries.length > 0 &&
      !atomOverlapsKnownAnchor
    ) {
      let anchorFound = false;
      let reachedEndOfHistory = false;
      let pagesChecked = 0;
      let backfillRequestFailed = false;
      let oldestObserved: GitHubReleaseRecord | undefined;
      const seenBackfillTags = new Set<string>();

      for (let page = 1; page <= context.config.maxBackfillPages; page += 1) {
        if (context.signal.aborted) throw context.signal.reason;
        let releases: readonly GitHubReleaseRecord[];
        try {
          releases = await fetchGitHubReleasesPage({
            owner: repo.owner,
            repo: repo.repo,
            apiBaseUrl: repo.apiBaseUrl,
            authorization: context.config.authorization,
            maxRetryAfterMs: context.config.maxRetryAfterMs,
            perPage: context.config.perPage,
            page,
            signal: context.signal,
            sourceAccess: sourceAccessOption(context, ["github-api", "github"]),
          });
        } catch (error) {
          if (context.signal.aborted) throw error;
          repoFailed = true;
          backfillRequestFailed = true;
          problems.push(
            problemFromError(repo.repository, error, {
              defaultStage: "fetching-releases-page",
              defaultTarget: `${repo.apiBaseUrl}/repos/${repo.repository}/releases?per_page=${context.config.perPage}&page=${page}`,
              path: ["repositories", repo.repository],
            }),
          );
          break;
        }

        pagesChecked = page;
        for (const release of releases) {
          if (release.draft) continue;
          if (anchorSet.has(release.tagName)) {
            anchorFound = true;
            break;
          }
          oldestObserved = release;
          if (!seenBackfillTags.has(release.tagName)) {
            seenBackfillTags.add(release.tagName);
            prefetchedReleasesByTag.set(release.tagName, release);
            if (!atomByTag.has(release.tagName)) {
              paginatedBackfillReleases.push(release);
            }
          }
        }

        if (anchorFound) break;
        if (releases.length < context.config.perPage) {
          reachedEndOfHistory = true;
          break;
        }
      }

      if (!anchorFound) {
        repoFailed = true;
        scopeState.unbridgedAnchorKeys = effectiveAnchorKeys;
        unbridgedAnchorsUpdated = true;
        const oldestTag = oldestObserved?.tagName ?? null;
        const reason = backfillRequestFailed
          ? `Failed while paginating releases for ${repo.repository} after ${pagesChecked} page(s) without finding prior sync anchor; coverage before ${oldestTag ?? "unknown"} is unconfirmed.`
          : reachedEndOfHistory
            ? `Reached end of release history for ${repo.repository} after ${pagesChecked} page(s) without finding prior sync anchor; coverage before ${oldestTag ?? "unknown"} is unconfirmed.`
            : `Reached maxBackfillPages limit (${context.config.maxBackfillPages} page(s)) for ${repo.repository} at ${oldestTag ?? "unknown"} without finding prior sync anchor; older releases remain unconfirmed.`;
        unconfirmedGaps.push({
          repository: repo.repository,
          pagesChecked,
          perPage: context.config.perPage,
          oldestObservedTag: oldestTag,
          oldestObservedReleaseId: oldestObserved?.releaseId ?? null,
          oldestObservedPublishedAt: oldestObserved?.publishedAtRaw ?? null,
          reachedEndOfHistory,
          reason,
        });
        problems.push({
          repository: repo.repository,
          tagName: oldestTag ?? undefined,
          message: reason,
          path: ["repositories", repo.repository, "backfill"],
          stage: "backfilling-releases",
          target: `${repo.apiBaseUrl}/repos/${repo.repository}/releases`,
        });
      } else if (scopeState.unbridgedAnchorKeys !== undefined) {
        delete scopeState.unbridgedAnchorKeys;
        unbridgedAnchorsUpdated = true;
      }
    } else if (
      atomOverlapsKnownAnchor &&
      scopeState.unbridgedAnchorKeys !== undefined
    ) {
      delete scopeState.unbridgedAnchorKeys;
      unbridgedAnchorsUpdated = true;
    }

    for (const entry of deduplicatedAtomEntries) {
      if (context.signal.aborted) throw context.signal.reason;
      const tagName = entry.target.tagName;
      const fingerprint = atomEntryFingerprint(entry);
      const previous = scopeState.entries[tagName];

      if (
        !hasIncrementalEntryChanged(
          previous,
          fingerprint,
          entry.atomUpdatedAt ?? undefined,
        )
      ) {
        continue;
      }

      try {
        const prefetched = prefetchedReleasesByTag.get(tagName);
        if (prefetched !== undefined) {
          await submitAndRecordRelease({
            context,
            state,
            repo,
            release: prefetched,
            atomEntry: entry,
            discoverySource: "atom",
          });
          archivedCount += 1;
          continue;
        }

        const result = await fetchGitHubReleaseByTag({
          owner: repo.owner,
          repo: repo.repo,
          tagName,
          apiBaseUrl: repo.apiBaseUrl,
          authorization: context.config.authorization,
          maxRetryAfterMs: context.config.maxRetryAfterMs,
          signal: context.signal,
          sourceAccess: sourceAccessOption(context, ["github-api", "github"]),
        });

        if (result.status === "not_found") {
          repoFailed = true;
          const gapRecord = recordIncrementalBodyGapEntry(previous, {
            fingerprint,
            updatedAt: entry.atomUpdatedAt ?? undefined,
            articleUrl: result.url,
            gap: {
              url: result.url,
              stage: "fetching-article",
              code: "release_not_found",
              reason: result.message,
              httpStatus: 404,
            },
          });
          upsertIncrementalScopeEntry(state, repo.id, tagName, gapRecord);
          await saveIncrementalSyncState(context, state);
          problems.push({
            repository: repo.repository,
            tagName,
            message: result.message,
            path: ["repositories", repo.repository, "tags", tagName],
            stage: "fetching-release",
            target: result.url,
          });
          continue;
        }

        await submitAndRecordRelease({
          context,
          state,
          repo,
          release: result.release,
          atomEntry: entry,
          discoverySource: "atom",
        });
        archivedCount += 1;
      } catch (error) {
        if (context.signal.aborted) throw error;
        repoFailed = true;
        const problem = problemFromError(repo.repository, error, {
          tagName,
          defaultStage: "fetching-release",
          defaultTarget: entry.target.releaseUrl,
          path: ["repositories", repo.repository, "tags", tagName],
        });
        const gapRecord = recordIncrementalBodyGapEntry(previous, {
          fingerprint,
          updatedAt: entry.atomUpdatedAt ?? undefined,
          articleUrl: problem.target ?? entry.target.releaseUrl,
          gap: {
            url: problem.target ?? entry.target.releaseUrl,
            stage: "fetching-article",
            code: "release_fetch_failed",
            reason: problem.message,
            ...(error instanceof GitHubReleaseApiError &&
            error.statusCode !== undefined
              ? { httpStatus: error.statusCode }
              : {}),
            ...(problem.abortCause === undefined
              ? {}
              : { abortCause: problem.abortCause }),
          },
        });
        upsertIncrementalScopeEntry(state, repo.id, tagName, gapRecord);
        await saveIncrementalSyncState(context, state);
        problems.push(problem);
      }
    }

    for (const release of paginatedBackfillReleases) {
      if (context.signal.aborted) throw context.signal.reason;
      try {
        await submitAndRecordRelease({
          context,
          state,
          repo,
          release,
          atomEntry: undefined,
          discoverySource: "api-pagination",
        });
        archivedCount += 1;
        backfilledCount += 1;
      } catch (error) {
        if (context.signal.aborted) throw error;
        repoFailed = true;
        problems.push(
          problemFromError(repo.repository, error, {
            tagName: release.tagName,
            defaultStage: "archiving-release",
            defaultTarget: release.htmlUrl,
            path: ["repositories", repo.repository, "tags", release.tagName],
          }),
        );
      }
    }

    if (!repoFailed) {
      updateIncrementalScopeValidators(state, repo.id, {
        etag: atom.validators.etag,
        lastModified: atom.validators.lastModified,
      });
      await saveIncrementalSyncState(context, state);
      completedScopes.push(repo.id);
    } else if (unbridgedAnchorsUpdated) {
      await saveIncrementalSyncState(context, state);
    }
  }

  await context.report({
    archivedCount,
    completedScopes,
    unconfirmedGaps,
    problems: problems.map((problem) => ({
      repository: problem.repository,
      ...(problem.tagName === undefined ? {} : { tagName: problem.tagName }),
      ...(problem.stage === undefined ? {} : { stage: problem.stage }),
      ...(problem.target === undefined ? {} : { target: problem.target }),
      message: problem.message,
    })),
  });

  if (problems.length > 0) {
    throw actionErrorFromProblems(problems, completedScopes);
  }

  return {
    completedScopes,
    initializedScopes,
    archivedCount,
    ...(backfilledCount === 0 ? {} : { backfilledCount }),
    ...(unconfirmedGaps.length === 0 ? {} : { unconfirmedGaps }),
  };
}

async function submitAndRecordRelease(input: {
  readonly context: AdapterContext;
  readonly state: Awaited<ReturnType<typeof loadIncrementalSyncState>>;
  readonly repo: ConfiguredRepository;
  readonly release: GitHubReleaseRecord;
  readonly atomEntry: AtomReleaseEntry | undefined;
  readonly discoverySource: DiscoverySource;
}): Promise<void> {
  const atomUpdatedAt = input.atomEntry?.atomUpdatedAt ?? null;
  const atomEntryId = input.atomEntry?.atomEntryId ?? null;
  const item = buildReleaseArchiveItem({
    repository: input.repo.repository,
    owner: input.repo.owner,
    repo: input.repo.repo,
    release: input.release,
    atomUpdatedAt,
    atomEntryId,
    discoverySource: input.discoverySource,
  });

  await input.context.archive.submit({ items: [item] });

  const previous =
    input.state.scopes[input.repo.id]?.entries[input.release.tagName];
  const fingerprint =
    input.atomEntry !== undefined
      ? atomEntryFingerprint(input.atomEntry)
      : (previous?.fingerprint ??
        releaseRecordFingerprint(input.release, atomUpdatedAt));
  const archivedRecord = recordIncrementalArchivedEntry(previous, {
    fingerprint,
    updatedAt: atomUpdatedAt ?? input.release.publishedAtRaw ?? undefined,
    publishedAt: input.release.publishedAtRaw ?? undefined,
    articleUrl: input.release.htmlUrl,
    completeness: "complete",
  });
  upsertIncrementalScopeEntry(
    input.state,
    input.repo.id,
    input.release.tagName,
    archivedRecord,
  );
  await saveIncrementalSyncState(input.context, input.state);
}

async function collectRepositories(
  context: AdapterContext,
  params: z.output<typeof collectParamsSchema>,
): Promise<z.input<typeof collectOutputSchema>> {
  const problems: ActionProblem[] = [];
  const explicitTagsByRepoId = new Map<string, string[]>();
  const explicitUrlRepos: ConfiguredRepository[] = [];
  const hasExplicitUrls = (params.urls?.length ?? 0) > 0;
  const hasExplicitTags = (params.tags?.length ?? 0) > 0;

  if (hasExplicitUrls) {
    for (const url of params.urls ?? []) {
      const target = parseGitHubReleaseAtomTarget({ entryUrl: url });
      if (target === undefined) {
        problems.push({
          repository: "unknown",
          message: `Release URL "${url}" does not match a GitHub /owner/repo/releases/tag/tag path.`,
          path: ["urls", url],
          stage: "parsing-params",
          target: url,
        });
        continue;
      }
      const configured = context.config.repositories.find(
        (repo) =>
          repo.repository.toLowerCase() === target.repository.toLowerCase(),
      );
      if (configured === undefined) {
        problems.push({
          repository: target.repository,
          tagName: target.tagName,
          message: `Release URL "${url}" targets unconfigured repository "${target.repository}".`,
          path: ["urls", url],
          stage: "parsing-params",
          target: url,
        });
        continue;
      }
      if (
        params.repositories !== undefined &&
        !params.repositories.some(
          (req) =>
            req.trim().toLowerCase() === configured.id.toLowerCase() ||
            req.trim().toLowerCase() === configured.repository.toLowerCase(),
        )
      ) {
        continue;
      }
      if (!explicitUrlRepos.some((repo) => repo.id === configured.id)) {
        explicitUrlRepos.push(configured);
      }
      const list = explicitTagsByRepoId.get(configured.id) ?? [];
      if (!list.includes(target.tagName)) list.push(target.tagName);
      explicitTagsByRepoId.set(configured.id, list);
    }
  }

  let selectedRepos: readonly ConfiguredRepository[];
  if (
    hasExplicitUrls &&
    params.repositories === undefined &&
    !hasExplicitTags
  ) {
    selectedRepos = explicitUrlRepos;
  } else {
    const selected = selectRepositories(context.config, params.repositories);
    for (const missingRepo of selected.missing) {
      problems.push({
        repository: missingRepo,
        message: `Requested repository "${missingRepo}" is not configured.`,
        path: ["repositories", missingRepo],
      });
    }
    selectedRepos = selected.selected;
  }

  if (hasExplicitTags) {
    for (const repo of selectedRepos) {
      const list = explicitTagsByRepoId.get(repo.id) ?? [];
      for (const tag of params.tags ?? []) {
        if (!list.includes(tag)) list.push(tag);
      }
      explicitTagsByRepoId.set(repo.id, list);
    }
  }

  const state = await loadIncrementalSyncState(context);
  const completedScopes: string[] = [];
  let archivedCount = 0;

  for (const repo of selectedRepos) {
    if (context.signal.aborted) throw context.signal.reason;

    const explicitTags = explicitTagsByRepoId.get(repo.id) ?? [];
    const isExplicitMode = hasExplicitUrls || hasExplicitTags;
    if (isExplicitMode && explicitTags.length === 0) {
      continue;
    }

    let repoFailed = false;
    const atomByTag = new Map<string, AtomReleaseEntry>();

    try {
      const atom = await fetchGitHubReleasesAtom({
        atomUrl: repo.atomUrl,
        signal: context.signal,
        sourceAccess: sourceAccessOption(context, ["github-atom", "github"]),
      });
      if (atom.status === "ok") {
        for (const entry of atom.entries) {
          if (!atomByTag.has(entry.target.tagName)) {
            atomByTag.set(entry.target.tagName, entry);
          }
        }
        if (!isExplicitMode && atom.unparseableEntries > 0) {
          repoFailed = true;
          problems.push({
            repository: repo.repository,
            message: `Releases Atom feed contained ${atom.unparseableEntries} unrecognized entry links.`,
            path: ["repositories", repo.repository],
            stage: "parsing-atom",
            target: repo.atomUrl,
          });
        }
      }
    } catch (error) {
      if (context.signal.aborted) throw error;
      if (!isExplicitMode) {
        repoFailed = true;
        problems.push(
          problemFromError(repo.repository, error, {
            defaultStage: "fetching-atom",
            defaultTarget: repo.atomUrl,
            path: ["repositories", repo.repository],
          }),
        );
      }
    }

    if (isExplicitMode) {
      for (const tagName of explicitTags) {
        if (context.signal.aborted) throw context.signal.reason;
        try {
          const result = await fetchGitHubReleaseByTag({
            owner: repo.owner,
            repo: repo.repo,
            tagName,
            apiBaseUrl: repo.apiBaseUrl,
            authorization: context.config.authorization,
            maxRetryAfterMs: context.config.maxRetryAfterMs,
            signal: context.signal,
            sourceAccess: sourceAccessOption(context, ["github-api", "github"]),
          });
          if (result.status === "not_found") {
            repoFailed = true;
            problems.push({
              repository: repo.repository,
              tagName,
              message: result.message,
              path: ["repositories", repo.repository, "tags", tagName],
              stage: "fetching-release",
              target: result.url,
            });
            continue;
          }
          await submitAndRecordRelease({
            context,
            state,
            repo,
            release: result.release,
            atomEntry: atomByTag.get(result.release.tagName),
            discoverySource: "explicit-collect",
          });
          archivedCount += 1;
        } catch (error) {
          if (context.signal.aborted) throw error;
          repoFailed = true;
          problems.push(
            problemFromError(repo.repository, error, {
              tagName,
              defaultStage: "fetching-release",
              defaultTarget: `${repo.apiBaseUrl}/repos/${repo.repository}/releases/tags/${encodeURIComponent(tagName)}`,
              path: ["repositories", repo.repository, "tags", tagName],
            }),
          );
        }
      }
    } else {
      const maxPages = params.maxPages ?? 1;
      const seenTags = new Set<string>();

      for (let page = 1; page <= maxPages; page += 1) {
        if (context.signal.aborted) throw context.signal.reason;
        let releases: readonly GitHubReleaseRecord[];
        try {
          releases = await fetchGitHubReleasesPage({
            owner: repo.owner,
            repo: repo.repo,
            apiBaseUrl: repo.apiBaseUrl,
            authorization: context.config.authorization,
            maxRetryAfterMs: context.config.maxRetryAfterMs,
            perPage: context.config.perPage,
            page,
            signal: context.signal,
            sourceAccess: sourceAccessOption(context, ["github-api", "github"]),
          });
        } catch (error) {
          if (context.signal.aborted) throw error;
          repoFailed = true;
          problems.push(
            problemFromError(repo.repository, error, {
              defaultStage: "fetching-releases-page",
              defaultTarget: `${repo.apiBaseUrl}/repos/${repo.repository}/releases?per_page=${context.config.perPage}&page=${page}`,
              path: ["repositories", repo.repository],
            }),
          );
          break;
        }

        for (const release of releases) {
          if (release.draft || seenTags.has(release.tagName)) continue;
          seenTags.add(release.tagName);
          const atomEntry = atomByTag.get(release.tagName);
          try {
            await submitAndRecordRelease({
              context,
              state,
              repo,
              release,
              atomEntry,
              discoverySource:
                atomEntry === undefined ? "explicit-collect" : "atom",
            });
            archivedCount += 1;
          } catch (error) {
            if (context.signal.aborted) throw error;
            repoFailed = true;
            problems.push(
              problemFromError(repo.repository, error, {
                tagName: release.tagName,
                defaultStage: "archiving-release",
                defaultTarget: release.htmlUrl,
                path: [
                  "repositories",
                  repo.repository,
                  "tags",
                  release.tagName,
                ],
              }),
            );
          }
        }

        if (releases.length < context.config.perPage) break;
      }

      for (const [tagName, atomEntry] of atomByTag.entries()) {
        if (seenTags.has(tagName)) continue;
        seenTags.add(tagName);
        if (context.signal.aborted) throw context.signal.reason;
        try {
          const result = await fetchGitHubReleaseByTag({
            owner: repo.owner,
            repo: repo.repo,
            tagName,
            apiBaseUrl: repo.apiBaseUrl,
            authorization: context.config.authorization,
            maxRetryAfterMs: context.config.maxRetryAfterMs,
            signal: context.signal,
            sourceAccess: sourceAccessOption(context, ["github-api", "github"]),
          });
          if (result.status === "not_found") {
            repoFailed = true;
            problems.push({
              repository: repo.repository,
              tagName,
              message: result.message,
              path: ["repositories", repo.repository, "tags", tagName],
              stage: "fetching-release",
              target: result.url,
            });
            continue;
          }
          await submitAndRecordRelease({
            context,
            state,
            repo,
            release: result.release,
            atomEntry,
            discoverySource: "atom",
          });
          archivedCount += 1;
        } catch (error) {
          if (context.signal.aborted) throw error;
          repoFailed = true;
          problems.push(
            problemFromError(repo.repository, error, {
              tagName,
              defaultStage: "fetching-release",
              defaultTarget: atomEntry.target.releaseUrl,
              path: ["repositories", repo.repository, "tags", tagName],
            }),
          );
        }
      }
    }

    if (!repoFailed) {
      completedScopes.push(repo.id);
    }
  }

  if (problems.length > 0) {
    throw actionErrorFromProblems(problems, completedScopes);
  }

  return {
    completedScopes,
    archivedCount,
  };
}

export const sourceAdapter = defineSourceAdapter({
  id: "github-releases",
  version: "0.1.0",
  description:
    "Archives official GitHub Releases discovered via Releases Atom and fetched from the GitHub Releases API.",
  environment: {
    browser: { required: false, profileReuseAfterRestart: false },
  },
  configSchema,
  extensionsSchema,
  stateSchema: incrementalSyncStateSchema,
  actions: {
    check: defineSourceAdapterAction(configSchema, extensionsSchema, {
      description:
        "Check reachability of configured GitHub Releases Atom feeds and official Release API endpoints.",
      params: checkParamsSchema,
      output: checkOutputSchema,
      execute: checkRepositories,
    }),
    collect: defineSourceAdapterAction(configSchema, extensionsSchema, {
      description:
        "Explicitly collect GitHub Releases by repository, tag, or release URL.",
      params: collectParamsSchema,
      output: collectOutputSchema,
      execute: collectRepositories,
    }),
    sync: defineSourceAdapterAction(configSchema, extensionsSchema, {
      description:
        "Incrementally synchronize GitHub Releases; establishes baseline on first run and backfills overflowed Atom windows via Release API pagination.",
      params: syncParamsSchema,
      output: syncOutputSchema,
      report: syncReportSchema,
      execute: syncRepositories,
    }),
  },
});
