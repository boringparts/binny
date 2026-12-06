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
import {
  fetchRepositoryDetails,
  encodeRepositoryPath,
  splitRepository,
} from "./repository.ts";
import { collectCommits, syncCommits } from "./scopes/commits.ts";
import { collectDocuments, syncDocuments } from "./scopes/documents.ts";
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
      z
        .enum(["repo", "release", "commit", "document"])
        .describe("Kind of GitHub record archived by this revision."),
    ),
    repository: searchSummaryField(
      z
        .string()
        .min(1)
        .describe("Canonical owner/repo of the archived GitHub record."),
    ),
    owner: searchSummaryField(
      z.string().min(1).describe("Repository owner login for this record."),
    ),
    repo: searchSummaryField(
      z.string().min(1).describe("Repository name for this record."),
    ),
    htmlUrl: searchSummaryField(
      z.url().describe("GitHub web URL for the archived record."),
    ),
    tagName: searchSummaryField(
      z
        .string()
        .min(1)
        .describe("Release tag name associated with an archived release."),
    ).optional(),
    prerelease: z
      .boolean()
      .describe("Whether the archived release is marked as a prerelease.")
      .optional(),
    branch: searchSummaryField(
      z
        .string()
        .min(1)
        .describe("Resolved branch for an archived commit or document."),
    ).optional(),
    commitSha: searchSummaryField(
      z
        .string()
        .min(7)
        .describe("Full commit SHA archived for a commit record."),
    ).optional(),
    documentPath: searchSummaryField(
      z
        .string()
        .min(1)
        .describe("Repository-relative path of an archived document."),
    ).optional(),
    language: searchSummaryField(
      z
        .string()
        .min(1)
        .describe(
          "Primary language GitHub reports for an archived repository.",
        ),
    ).optional(),
    topics: z
      .array(z.string())
      .describe("Repository topics reported by GitHub for a repo record.")
      .optional(),
    repoMeta: repositoryMetaSchema
      .describe("Repository facts archived for a repo record.")
      .optional(),
    releaseMeta: releaseMetaSchema
      .describe("Release facts archived for a release record.")
      .optional(),
    commitMeta: commitMetaSchema
      .describe("Commit facts archived for a commit record.")
      .optional(),
    documentMeta: documentMetaSchema
      .describe("Blob facts archived for a document record.")
      .optional(),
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
        repositories: z.array(z.string().min(1)).min(1).max(50).optional(),
        organizations: z.array(z.string().min(1)).min(1).max(50).optional(),
      })
      .strict()
      .refine(
        (value) =>
          value.repositories !== undefined || value.organizations !== undefined,
        {
          message:
            "Specify repositories, organizations, or both for organization collection.",
        },
      )
      .optional(),
    releases: z
      .object({
        repositories: z.array(z.string().min(1)).min(1).max(100).optional(),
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
          .min(1)
          .max(100)
          .optional(),
        urls: z.array(z.string().min(1)).min(1).max(100).optional(),
      })
      .strict()
      .refine(
        (value) =>
          value.repositories !== undefined ||
          value.tags !== undefined ||
          value.urls !== undefined,
        {
          message:
            "Specify release repositories, release tags, release URLs, or a combination.",
        },
      )
      .optional(),
    commits: z
      .object({
        targets: z
          .array(
            z
              .object({
                repository: z.string().min(1),
                branch: z.string().trim().min(1).max(256).optional(),
                limit: z.number().int().min(1).max(100).optional(),
              })
              .strict(),
          )
          .max(100)
          .optional(),
        shas: z
          .array(
            z
              .object({
                repository: z.string().min(1),
                sha: z
                  .string()
                  .regex(
                    /^[0-9a-f]{7,40}$/iu,
                    "A commit SHA must be hexadecimal.",
                  )
                  .transform((value) => value.toLowerCase()),
              })
              .strict(),
          )
          .max(100)
          .optional(),
        urls: z.array(z.string().min(1)).max(100).optional(),
      })
      .strict()
      .refine(
        (value) =>
          value.targets !== undefined ||
          value.shas !== undefined ||
          value.urls !== undefined,
        {
          message:
            "Specify commit targets, commit SHAs, commit URLs, or a combination.",
        },
      )
      .optional(),
    documents: z
      .object({
        targets: z
          .array(
            z
              .object({
                repository: z.string().min(1),
                path: z.string().min(1),
                branch: z.string().trim().min(1).max(256).optional(),
              })
              .strict(),
          )
          .min(1)
          .max(100),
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
      authenticated: false,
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

  type RepositoryCheckGroup = {
    readonly repository: string;
    readonly commits: GitHubBinConfig["commits"][number][];
    readonly documents: GitHubBinConfig["documents"][number][];
  };
  const repositories = new Map<string, RepositoryCheckGroup>();
  const ensureRepository = (repository: string): RepositoryCheckGroup => {
    const key = repository.toLowerCase();
    const existing = repositories.get(key);
    if (existing !== undefined) return existing;
    const group: RepositoryCheckGroup = {
      repository,
      commits: [],
      documents: [],
    };
    repositories.set(key, group);
    return group;
  };
  for (const target of context.config.releases) {
    scopes.push(`releases:${target.repository}`);
    ensureRepository(target.repository);
  }
  for (const target of context.config.commits) {
    scopes.push(
      target.branch === null
        ? `commits:${target.repository}`
        : `commits:${target.repository}@${target.branch}`,
    );
    ensureRepository(target.repository).commits.push(target);
  }
  for (const target of context.config.documents) {
    scopes.push(`documents:${target.repository}:${target.path}`);
    ensureRepository(target.repository).documents.push(target);
  }

  for (const group of repositories.values()) {
    const repository = group.repository;
    const { owner, repo } = splitRepository(repository);
    let details: Record<string, unknown> | undefined;
    try {
      details = await fetchRepositoryDetails(
        client,
        repository,
        "checking-repository",
      );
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
      continue;
    }
    if (details === undefined) {
      problems.push(
        checkProblem({
          code: "github_target_not_found",
          message: `GitHub repository ${repository} was not found.`,
          impact: "This repository scope cannot be collected until it exists.",
          path: ["repositories", repository],
        }),
      );
      noteSeverity("unavailable");
      continue;
    }
    const defaultBranchValue = details.default_branch;
    const defaultBranch =
      typeof defaultBranchValue === "string" &&
      defaultBranchValue.trim().length > 0
        ? defaultBranchValue.trim()
        : undefined;

    for (const target of group.commits) {
      const branch = target.branch ?? defaultBranch;
      if (branch === undefined) {
        problems.push(
          checkProblem({
            code: "github_target_unavailable",
            message: `Repository ${repository} has no default branch for commit tracking.`,
            impact:
              "This commit scope cannot be verified until the repository has a branch.",
            path: ["commits", repository],
          }),
        );
        noteSeverity("unavailable");
        continue;
      }
      try {
        const response = await client.requestJson(
          `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits?sha=${encodeURIComponent(branch)}&per_page=1`,
          { stage: "checking-commit-branch", allowStatuses: [404, 409] },
        );
        if (response.status === 404) {
          problems.push(
            checkProblem({
              code: "github_target_not_found",
              message: `Branch ${branch} was not found in ${repository}.`,
              impact:
                "This commit scope cannot be collected until the branch exists.",
              path: ["commits", repository, branch],
            }),
          );
          noteSeverity("unavailable");
        } else if (response.status === 409) {
          problems.push(
            checkProblem({
              code: "github_target_unavailable",
              message: `Repository ${repository} has no commits on ${branch}.`,
              impact:
                "This commit scope remains empty until the branch receives its first commit.",
              path: ["commits", repository, branch],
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
                : `Branch ${branch} in ${repository} could not be checked.`,
            impact: "This commit scope could not be verified in this run.",
            path: ["commits", repository, branch],
          }),
        );
        noteSeverity(severityForStatus(status));
      }
    }

    for (const target of group.documents) {
      const branch = target.branch ?? defaultBranch;
      if (branch === undefined) {
        problems.push(
          checkProblem({
            code: "github_target_unavailable",
            message: `Repository ${repository} has no default branch for document tracking.`,
            impact:
              "This document scope cannot be verified until the repository has a branch.",
            path: ["documents", repository, target.path],
          }),
        );
        noteSeverity("unavailable");
        continue;
      }
      try {
        const response = await client.requestJson(
          `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/${encodeRepositoryPath(target.path)}?ref=${encodeURIComponent(branch)}`,
          { stage: "checking-document", allowStatuses: [404] },
        );
        if (response.status === 404) {
          problems.push(
            checkProblem({
              code: "github_target_not_found",
              message: `Document ${target.path} was not found in ${repository} on ${branch}.`,
              impact:
                "This document scope cannot be collected until the path exists on the branch.",
              path: ["documents", repository, target.path],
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
                : `Document ${target.path} in ${repository} could not be checked.`,
            impact: "This document scope could not be verified in this run.",
            path: ["documents", repository, target.path],
          }),
        );
        noteSeverity(severityForStatus(status));
      }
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
    basis: `${authenticated ? "Authenticated GitHub access using GITHUB_TOKEN." : "Anonymous GitHub access."} ${rateLimitBasis} Checked ${String(context.config.orgs.length)} organization(s), ${String(repositories.size)} repository target(s), ${String(context.config.commits.length)} commit branch(es), and ${String(context.config.documents.length)} document path(s).`,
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
  const affected = unique(problems.map((problem) => problem.scope));
  const completedText =
    completed.length === 0
      ? ""
      : `Successful scopes were retained: ${completed.join(", ")}. `;
  const affectedText =
    affected.length === 0 ? "" : `Affected targets: ${affected.join(", ")}. `;
  const first = problems[0];
  return binActionError(
    {
      code: "github_collection_incomplete",
      message: `GitHub collection was incomplete: ${examples.join("; ")}${more}`,
      impact: `${completedText}${affectedText}Previously submitted material remains archived. Affected targets can be retried with an explicit collect request.`,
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
  const commitResult = await syncCommits({
    context,
    config: context.config,
    client,
    state,
    problems,
    completedScopes,
    initializedScopes,
  });
  const documentResult = await syncDocuments({
    context,
    config: context.config,
    client,
    state,
    problems,
    completedScopes,
    initializedScopes,
  });
  unconfirmedGaps.push(...releaseResult.unconfirmedGaps);
  unconfirmedGaps.push(...commitResult.unconfirmedGaps);

  if (problems.length > 0) {
    throw failureFromProblems(problems, completedScopes);
  }
  return {
    completedScopes: unique(completedScopes),
    ...(initializedScopes.length === 0
      ? {}
      : { initializedScopes: unique(initializedScopes) }),
    archivedCount:
      releaseResult.archivedCount +
      orgResult.archivedCount +
      commitResult.archivedCount +
      documentResult.archivedCount,
    ...(unconfirmedGaps.length === 0 ? {} : { unconfirmedGaps }),
  };
}

function defaultCollectParams(config: GitHubBinConfig): CollectParams {
  return {
    ...(config.orgs.length === 0
      ? {}
      : { orgs: { organizations: config.orgs.map((target) => target.org) } }),
    ...(config.releases.length === 0
      ? {}
      : {
          releases: {
            repositories: config.releases.map((target) => target.repository),
            perRepositoryLimit: 1,
          },
        }),
    ...(config.commits.length === 0
      ? {}
      : {
          commits: {
            targets: config.commits.map((target) => ({
              repository: target.repository,
              ...(target.branch === null ? {} : { branch: target.branch }),
              limit: 1,
            })),
          },
        }),
    ...(config.documents.length === 0
      ? {}
      : {
          documents: {
            targets: config.documents.map((target) => ({
              repository: target.repository,
              path: target.path,
              ...(target.branch === null ? {} : { branch: target.branch }),
            })),
          },
        }),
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
  const hasExplicitSelector =
    params.orgs !== undefined ||
    params.releases !== undefined ||
    params.commits !== undefined ||
    params.documents !== undefined;
  const plan = hasExplicitSelector
    ? params
    : defaultCollectParams(context.config);
  let archivedCount = 0;

  if (plan.releases !== undefined) {
    const result = await collectReleases({
      context,
      config: context.config,
      client,
      state,
      problems,
      completedScopes,
      initializedScopes,
      params: plan.releases,
    });
    archivedCount += result.archivedCount;
  }
  if (plan.orgs !== undefined) {
    const result = await collectOrgs({
      context,
      config: context.config,
      client,
      state,
      problems,
      completedScopes,
      initializedScopes,
      params: plan.orgs,
    });
    archivedCount += result.archivedCount;
  }
  if (plan.commits !== undefined) {
    const result = await collectCommits({
      context,
      config: context.config,
      client,
      state,
      problems,
      completedScopes,
      initializedScopes,
      params: plan.commits,
    });
    archivedCount += result.archivedCount;
  }
  if (plan.documents !== undefined) {
    const result = await collectDocuments({
      context,
      config: context.config,
      client,
      state,
      problems,
      completedScopes,
      initializedScopes,
      params: plan.documents,
    });
    archivedCount += result.archivedCount;
  }

  if (problems.length > 0) {
    throw failureFromProblems(problems, completedScopes);
  }
  return {
    completedScopes: unique(completedScopes),
    archivedCount,
    ...(unconfirmedGaps.length === 0 ? {} : { unconfirmedGaps }),
  };
}

export const binDefinition = defineBin({
  id: "github",
  version: "0.1.0",
  description:
    "Track GitHub organization repositories, releases, branch commits, and ongoing Markdown documents with repository-scoped titles and archived media.",
  environment: {
    browser: { required: false, profileReuseAfterRestart: false },
  },
  configSchema,
  extensionsSchema,
  stateSchema: githubPersistentStateSchema,
  actions: {
    check: defineBinAction(configSchema, extensionsSchema, {
      description:
        "Check GitHub authentication, rate limit quota, configured organization and repository reachability, tracked commit branches, and document paths.",
      params: emptyParamsSchema,
      output: checkOutputSchema,
      execute: checkGitHub,
    }),
    sync: defineBinAction(configSchema, extensionsSchema, {
      description:
        "Sync new public organization repositories, new or revised formal releases, new branch commits, and changed Markdown documents. The first sync for each scope establishes a baseline.",
      params: emptyParamsSchema,
      output: syncOutputSchema,
      execute: executeSync,
    }),
    collect: defineBinAction(configSchema, extensionsSchema, {
      description:
        "Explicitly archive selected organization repositories, releases, commits, or documents. Empty parameters collect one representative item from every configured scope.",
      params: collectParamsSchema,
      output: collectOutputSchema,
      execute: executeCollect,
    }),
  },
});
