import {
  binActionError,
  defineBin,
  defineBinAction,
  searchSummaryField,
  type BinContext,
} from "@boringparts/binny-sdk";
import * as z from "zod";

import {
  createGitHubClient,
  GitHubAuthError,
  resolveGitHubToken,
} from "./client.ts";
import type { GitHubBinConfig } from "./config.ts";
import { configSchema } from "./config.ts";
import type { CollectionProblem, UnconfirmedGap } from "./problems.ts";
import { collectOrgs, syncOrgs } from "./scopes/orgs.ts";
import { collectReleases, syncReleases } from "./scopes/releases.ts";
import { githubPersistentStateSchema, loadGitHubState } from "./state.ts";

const repositoryMetaSchema = z
  .object({
    description: z.string().nullable(),
    stars: z.number().int().nonnegative(),
    forks: z.number().int().nonnegative(),
    openIssues: z.number().int().nonnegative(),
    licenseSpdxId: z.string().nullable(),
    homepage: z.string().nullable(),
    defaultBranch: z.string().nullable(),
    createdAt: z.string().nullable(),
    pushedAt: z.string().nullable(),
  })
  .strict();

const releaseAssetMetaSchema = z
  .object({
    id: z.number().int(),
    name: z.string(),
    label: z.string().nullable(),
    contentType: z.string().nullable(),
    size: z.number().int().nonnegative(),
    downloadCount: z.number().int().nonnegative(),
    browserDownloadUrl: z.string(),
  })
  .strict();

const releaseMetaSchema = z
  .object({
    releaseId: z.number().int(),
    authorLogin: z.string().nullable(),
    draft: z.boolean(),
    assets: z.array(releaseAssetMetaSchema),
  })
  .strict();

const commitFileMetaSchema = z
  .object({
    filename: z.string(),
    status: z.string(),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    changes: z.number().int().nonnegative(),
    previousFilename: z.string().optional(),
  })
  .strict();

const commitMetaSchema = z
  .object({
    authorName: z.string().nullable(),
    authorLogin: z.string().nullable(),
    committerLogin: z.string().nullable(),
    parentShas: z.array(z.string()),
    additions: z.number().int().nonnegative(),
    deletions: z.number().int().nonnegative(),
    totalChanges: z.number().int().nonnegative(),
    changedFilesCount: z.number().int().nonnegative(),
    filesTruncated: z.boolean(),
    files: z.array(commitFileMetaSchema),
  })
  .strict();

const documentMetaSchema = z
  .object({
    blobSha: z.string(),
    sizeBytes: z.number().int().nonnegative(),
  })
  .strict();

/**
 * Shared extension fields let every GitHub record be filtered by `recordType`
 * and located in a cross-bin title stream without parsing the title.
 */
const extensionsSchema = z
  .object({
    recordType: searchSummaryField(
      z.enum(["repo", "release", "commit", "document"]),
    ),
    repository: searchSummaryField(z.string().min(1)),
    owner: searchSummaryField(z.string().min(1)),
    repo: searchSummaryField(z.string().min(1)),
    htmlUrl: searchSummaryField(z.url()),
    tagName: searchSummaryField(z.string().min(1)).optional(),
    prerelease: z.boolean().optional(),
    branch: searchSummaryField(z.string().min(1)).optional(),
    commitSha: searchSummaryField(z.string().min(7)).optional(),
    documentPath: searchSummaryField(z.string().min(1)).optional(),
    language: searchSummaryField(z.string().min(1)).optional(),
    topics: z.array(z.string()).optional(),
    repoMeta: repositoryMetaSchema.optional(),
    releaseMeta: releaseMetaSchema.optional(),
    commitMeta: commitMetaSchema.optional(),
    documentMeta: documentMetaSchema.optional(),
  })
  .strict();

export type GitHubExtensions = z.output<typeof extensionsSchema>;
export type GitHubBinContext = BinContext<
  GitHubBinConfig,
  never,
  GitHubExtensions
>;

const emptyParamsSchema = z.object({}).strict();

const collectParamsSchema = z
  .object({
    orgs: z
      .object({
        repositories: z.array(z.string().min(1)).min(1).max(50),
      })
      .strict()
      .optional(),
    releases: z
      .object({
        repositories: z.array(z.string().min(1)).max(100).optional(),
        perRepositoryLimit: z.number().int().min(1).max(100).optional(),
        tags: z
          .array(
            z
              .object({
                repository: z.string().min(1),
                tag: z.string().min(1),
              })
              .strict(),
          )
          .max(100)
          .optional(),
        urls: z.array(z.string().min(1)).max(100).optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

type CollectParams = z.output<typeof collectParamsSchema>;

const unconfirmedGapSchema = z
  .object({
    scope: z.string().min(1),
    stage: z.string().min(1),
    message: z.string().min(1),
  })
  .strict();

const syncOutputSchema = z
  .object({
    completedScopes: z.array(z.string().min(1)),
    initializedScopes: z.array(z.string().min(1)).optional(),
    archivedCount: z.number().int().nonnegative(),
    unconfirmedGaps: z.array(unconfirmedGapSchema).optional(),
  })
  .strict();

const collectOutputSchema = z
  .object({
    completedScopes: z.array(z.string().min(1)),
    archivedCount: z.number().int().nonnegative(),
    unconfirmedGaps: z.array(unconfirmedGapSchema).optional(),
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
    authenticated: z.boolean(),
    scope: z.array(z.string().min(1)),
    basis: z.string().min(1),
    rateLimit: z
      .object({
        limit: z.number().int().nonnegative(),
        remaining: z.number().int().nonnegative(),
        resetAt: z.string().min(1),
      })
      .strict()
      .nullable(),
    problems: z.array(checkProblemSchema),
  })
  .strict();

type CheckProblem = z.output<typeof checkProblemSchema>;
type RateLimitSnapshot = z.output<typeof checkOutputSchema>["rateLimit"];

function unique(values: readonly string[]): string[] {
  return [...new Set(values)];
}

function createClient(context: GitHubBinContext) {
  try {
    return createGitHubClient({
      config: context.config,
      signal: context.signal,
      ...(context.sourceAccess === undefined
        ? {}
        : { sourceAccess: context.sourceAccess }),
      environment: process.env,
    });
  } catch (error) {
    if (error instanceof GitHubAuthError) {
      throw binActionError({
        code: error.code,
        message: error.message,
        impact: "GitHub actions cannot authenticate with the configured token.",
        requiresHuman: true,
      });
    }
    throw error;
  }
}

function readRateLimit(data: unknown): RateLimitSnapshot {
  if (typeof data !== "object" || data === null) return null;
  const record = data as Record<string, unknown>;
  const resources =
    typeof record.resources === "object" && record.resources !== null
      ? (record.resources as Record<string, unknown>)
      : undefined;
  const core =
    resources !== undefined &&
    typeof resources.core === "object" &&
    resources.core !== null
      ? (resources.core as Record<string, unknown>)
      : undefined;
  const candidate =
    core ??
    (typeof record.rate === "object" && record.rate !== null
      ? (record.rate as Record<string, unknown>)
      : undefined);
  if (candidate === undefined) return null;
  const limit = candidate.limit;
  const remaining = candidate.remaining;
  const reset = candidate.reset;
  if (
    typeof limit !== "number" ||
    !Number.isFinite(limit) ||
    typeof remaining !== "number" ||
    !Number.isFinite(remaining) ||
    typeof reset !== "number" ||
    !Number.isFinite(reset)
  ) {
    return null;
  }
  return {
    limit,
    remaining,
    resetAt: new Date(reset * 1000).toISOString(),
  };
}

function errorStatus(error: unknown): number | undefined {
  return typeof error === "object" &&
    error !== null &&
    "status" in error &&
    typeof error.status === "number"
    ? error.status
    : undefined;
}

function severityForStatus(
  status: number | undefined,
): "available" | "unavailable" | "unknown" {
  if (status === undefined) return "unknown";
  if (status >= 400 && status < 500) return "unavailable";
  return "unknown";
}

function checkProblem(input: {
  readonly code: string;
  readonly message: string;
  readonly impact: string;
  readonly path?: readonly (string | number)[];
}): CheckProblem {
  return {
    code: input.code,
    message: input.message,
    impact: input.impact,
    ...(input.path === undefined ? {} : { path: [...input.path] }),
    requiresHuman: false,
  };
}

async function checkGitHub(context: GitHubBinContext) {
  const problems: CheckProblem[] = [];
  const scopes: string[] = [];
  let availability: "available" | "unavailable" | "unknown" = "available";
  const noteSeverity = (severity: "available" | "unavailable" | "unknown") => {
    if (severity === "unavailable") availability = "unavailable";
    else if (severity === "unknown" && availability !== "unavailable") {
      availability = "unknown";
    }
  };

  try {
    resolveGitHubToken(process.env);
  } catch (error) {
    return {
      availability: "unavailable" as const,
      authenticated: true,
      scope: [],
      basis: "GitHub authentication configuration could not be used.",
      rateLimit: null,
      problems: [
        checkProblem({
          code:
            error instanceof GitHubAuthError
              ? error.code
              : "github_auth_configuration_invalid",
          message:
            error instanceof GitHubAuthError
              ? error.message
              : "The GITHUB_TOKEN environment value is not valid.",
          impact:
            "GitHub actions cannot authenticate with the configured token.",
          path: ["GITHUB_TOKEN"],
        }),
      ],
    };
  }

  const client = createClient(context);
  const authenticated = client.authMode === "token";
  let rateLimit: RateLimitSnapshot = null;

  try {
    const response = await client.requestJson("rate_limit", {
      stage: "checking-rate-limit",
    });
    rateLimit = readRateLimit(response.data);
    if (rateLimit === null) {
      problems.push(
        checkProblem({
          code: "github_rate_limit_unavailable",
          message: "GitHub returned an unexpected rate limit response.",
          impact: "The remaining GitHub quota could not be confirmed.",
          path: ["rateLimit"],
        }),
      );
      noteSeverity("unknown");
    }
  } catch (error) {
    const status = errorStatus(error);
    problems.push(
      checkProblem({
        code:
          status === 401
            ? "github_auth_rejected"
            : "github_rate_limit_unavailable",
        message:
          error instanceof Error
            ? client.sanitize(error.message)
            : "The GitHub rate limit could not be read.",
        impact: "The remaining GitHub quota could not be confirmed.",
        path: ["rateLimit"],
      }),
    );
    noteSeverity(severityForStatus(status));
  }

  for (const target of context.config.orgs) {
    const scope = `orgs:${target.org}`;
    scopes.push(scope);
    try {
      let response = await client.requestJson(
        `orgs/${encodeURIComponent(target.org)}`,
        { stage: "checking-organization", allowStatuses: [404] },
      );
      if (response.status === 404) {
        response = await client.requestJson(
          `users/${encodeURIComponent(target.org)}`,
          { stage: "checking-organization", allowStatuses: [404] },
        );
      }
      if (response.status === 404) {
        problems.push(
          checkProblem({
            code: "github_target_not_found",
            message: `GitHub organization or user ${target.org} was not found.`,
            impact:
              "This organization scope cannot be collected until it exists.",
            path: ["orgs", target.org],
          }),
        );
        noteSeverity("unavailable");
      }
    } catch (error) {
      const status = errorStatus(error);
      problems.push(
        checkProblem({
          code: "github_target_unavailable",
          message:
            error instanceof Error
              ? client.sanitize(error.message)
              : `GitHub organization ${target.org} could not be checked.`,
          impact: "This organization scope could not be verified in this run.",
          path: ["orgs", target.org],
        }),
      );
      noteSeverity(severityForStatus(status));
    }
  }

  const repositories = new Map<string, string>();
  for (const target of context.config.releases) {
    scopes.push(`releases:${target.repository}`);
    repositories.set(target.repository.toLowerCase(), target.repository);
  }
  for (const target of context.config.commits) {
    scopes.push(`commits:${target.repository}`);
    repositories.set(target.repository.toLowerCase(), target.repository);
  }
  for (const target of context.config.documents) {
    scopes.push(`documents:${target.repository}:${target.path}`);
    repositories.set(target.repository.toLowerCase(), target.repository);
  }

  for (const repository of repositories.values()) {
    const [owner, repo] = repository.split("/");
    try {
      const response = await client.requestJson(
        `repos/${encodeURIComponent(owner!)}/${encodeURIComponent(repo!)}`,
        { stage: "checking-repository", allowStatuses: [404] },
      );
      if (response.status === 404) {
        problems.push(
          checkProblem({
            code: "github_target_not_found",
            message: `GitHub repository ${repository} was not found.`,
            impact:
              "This repository scope cannot be collected until it exists.",
            path: ["repositories", repository],
          }),
        );
        noteSeverity("unavailable");
      }
    } catch (error) {
      const status = errorStatus(error);
      problems.push(
        checkProblem({
          code: "github_target_unavailable",
          message:
            error instanceof Error
              ? client.sanitize(error.message)
              : `GitHub repository ${repository} could not be checked.`,
          impact: "This repository scope could not be verified in this run.",
          path: ["repositories", repository],
        }),
      );
      noteSeverity(severityForStatus(status));
    }
  }

  const rateLimitBasis =
    rateLimit === null
      ? "The core rate limit could not be read."
      : `Core rate limit: ${String(rateLimit.remaining)}/${String(rateLimit.limit)} remaining through ${rateLimit.resetAt}.`;
  return {
    availability,
    authenticated,
    scope: scopes,
    basis: `${authenticated ? "Authenticated GitHub access using GITHUB_TOKEN." : "Anonymous GitHub access."} ${rateLimitBasis} Checked ${String(context.config.orgs.length)} organization(s) and ${String(repositories.size)} repository target(s).`,
    rateLimit,
    problems,
  };
}

function failureFromProblems(
  problems: readonly CollectionProblem[],
  completedScopes: readonly string[],
) {
  const examples = problems
    .slice(0, 8)
    .map((problem) => `${problem.scope}: ${problem.message}`);
  const more =
    problems.length > examples.length
      ? `, plus ${String(problems.length - examples.length)} more issues`
      : "";
  const completed = unique(completedScopes);
  const completedText =
    completed.length === 0
      ? ""
      : `Successful scopes were retained: ${completed.join(", ")}. `;
  const first = problems[0];
  return binActionError(
    {
      code: "github_collection_incomplete",
      message: `GitHub collection was incomplete: ${examples.join("; ")}${more}`,
      impact: `${completedText}Previously submitted material remains archived. Affected targets can be retried with an explicit collect request.`,
      ...(first?.path === undefined ? {} : { path: [...first.path] }),
      ...(first?.stage === undefined ? {} : { stage: first.stage }),
      ...(first?.target === undefined ? {} : { target: first.target }),
      ...(first?.abortCause === undefined
        ? {}
        : { abortCause: first.abortCause }),
      requiresHuman: false,
    },
    completed,
  );
}

async function executeSync(context: GitHubBinContext) {
  const client = createClient(context);
  const state = await loadGitHubState(context);
  const problems: CollectionProblem[] = [];
  const completedScopes: string[] = [];
  const initializedScopes: string[] = [];
  const unconfirmedGaps: UnconfirmedGap[] = [];

  const releaseResult = await syncReleases({
    context,
    config: context.config,
    client,
    state,
    problems,
    completedScopes,
    initializedScopes,
  });
  const orgResult = await syncOrgs({
    context,
    config: context.config,
    client,
    state,
    problems,
    completedScopes,
    initializedScopes,
  });
  unconfirmedGaps.push(...releaseResult.unconfirmedGaps);

  if (problems.length > 0) {
    throw failureFromProblems(problems, completedScopes);
  }
  return {
    completedScopes: unique(completedScopes),
    ...(initializedScopes.length === 0
      ? {}
      : { initializedScopes: unique(initializedScopes) }),
    archivedCount: releaseResult.archivedCount + orgResult.archivedCount,
    ...(unconfirmedGaps.length === 0 ? {} : { unconfirmedGaps }),
  };
}

async function executeCollect(
  context: GitHubBinContext,
  params: CollectParams,
) {
  const client = createClient(context);
  const state = await loadGitHubState(context);
  const problems: CollectionProblem[] = [];
  const completedScopes: string[] = [];
  const initializedScopes: string[] = [];
  const unconfirmedGaps: UnconfirmedGap[] = [];

  const releaseResult = await collectReleases({
    context,
    config: context.config,
    client,
    state,
    problems,
    completedScopes,
    initializedScopes,
    params: params.releases ?? {},
  });
  const orgResult = await collectOrgs({
    context,
    config: context.config,
    client,
    state,
    problems,
    completedScopes,
    initializedScopes,
    params: params.orgs ?? {},
  });

  if (problems.length > 0) {
    throw failureFromProblems(problems, completedScopes);
  }
  return {
    completedScopes: unique(completedScopes),
    archivedCount: releaseResult.archivedCount + orgResult.archivedCount,
    ...(unconfirmedGaps.length === 0 ? {} : { unconfirmedGaps }),
  };
}

export const binDefinition = defineBin({
  id: "github",
  version: "0.1.0",
  description:
    "Track GitHub organization repositories and formal releases with repository-scoped titles and archived media.",
  environment: {
    browser: { required: false, profileReuseAfterRestart: false },
  },
  configSchema,
  extensionsSchema,
  stateSchema: githubPersistentStateSchema,
  actions: {
    check: defineBinAction(configSchema, extensionsSchema, {
      description:
        "Check GitHub authentication, rate limit quota, and configured organization and repository reachability.",
      params: emptyParamsSchema,
      output: checkOutputSchema,
      execute: checkGitHub,
    }),
    sync: defineBinAction(configSchema, extensionsSchema, {
      description:
        "Sync new public organization repositories and new or revised formal releases. The first release sync establishes a baseline.",
      params: emptyParamsSchema,
      output: syncOutputSchema,
      execute: executeSync,
    }),
    collect: defineBinAction(configSchema, extensionsSchema, {
      description:
        "Explicitly archive selected releases or organization repositories by repository, tag, or release URL.",
      params: collectParamsSchema,
      output: collectOutputSchema,
      execute: executeCollect,
    }),
  },
});
