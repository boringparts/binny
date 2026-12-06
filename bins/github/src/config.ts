import { sourceAccessConfigSchema } from "@boringparts/binny-sdk";
import * as z from "zod";

const DEFAULT_API_BASE_URL = "https://api.github.com";
const DEFAULT_RAW_BASE_URL = "https://raw.githubusercontent.com";
const DEFAULT_WEB_BASE_URL = "https://github.com";
const DEFAULT_RELEASE_REPOSITORIES = [
  "vllm-project/vllm",
  "sgl-project/sglang",
  "ollama/ollama",
] as const;

const repositorySegmentPattern = /^[A-Za-z0-9_.-]+$/u;
const ownerPattern = /^[A-Za-z0-9_.-]+$/u;
const scopeKeys = ["orgs", "releases", "commits", "documents"] as const;

function httpBaseUrlSchema(label: string, fallback: string) {
  return z
    .url(`${label} must be a valid URL.`)
    .max(4096, `${label} cannot exceed 4096 characters.`)
    .refine((value) => {
      const protocol = new URL(value).protocol;
      return protocol === "http:" || protocol === "https:";
    }, `${label} must use HTTP or HTTPS.`)
    .refine((value) => {
      const url = new URL(value);
      return url.username.length === 0 && url.password.length === 0;
    }, `${label} cannot contain a username or password.`)
    .default(fallback)
    .transform((value) => value.replace(/\/+$/u, ""));
}

function decodeSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Parses an `owner/repo` value or a GitHub web/API repository URL. */
export function parseRepositoryText(value: string): string {
  const trimmed = value.trim();
  const direct = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/u.exec(trimmed);
  if (direct !== null) {
    return `${direct[1]!}/${direct[2]!}`;
  }

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(
      'Enter a repository as "owner/repo" or as a full GitHub repository URL.',
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Repository URLs must use HTTP or HTTPS.");
  }
  const segments = url.pathname.split("/").filter(Boolean).map(decodeSegment);
  const offset = segments[0] === "repos" ? 1 : 0;
  const owner = segments[offset];
  const repo = segments[offset + 1];
  if (
    owner === undefined ||
    repo === undefined ||
    !repositorySegmentPattern.test(owner) ||
    !repositorySegmentPattern.test(repo.replace(/\.git$/u, ""))
  ) {
    throw new Error(
      'The GitHub repository URL must include an "owner/repo" path.',
    );
  }
  return `${owner}/${repo.replace(/\.git$/u, "")}`;
}

/** Parses an organization login or a GitHub organization/profile URL. */
export function parseOrgText(value: string): string {
  const trimmed = value.trim();
  if (ownerPattern.test(trimmed)) return trimmed;

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    throw new Error(
      "Enter an organization as a login name or as a full GitHub organization URL.",
    );
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("Organization URLs must use HTTP or HTTPS.");
  }
  const segments = url.pathname.split("/").filter(Boolean).map(decodeSegment);
  const candidate =
    segments[0] === "orgs" || segments[0] === "users"
      ? segments[1]
      : segments[0];
  if (candidate === undefined || !ownerPattern.test(candidate)) {
    throw new Error(
      "The GitHub organization URL must include an organization.",
    );
  }
  return candidate;
}

/** Normalizes a repository-relative document path and rejects traversal. */
export function normalizeDocumentPath(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    throw new Error("A document path cannot be empty.");
  }
  if (trimmed.includes("\\") || trimmed.includes("\u0000")) {
    throw new Error("A document path cannot contain backslashes or NUL bytes.");
  }
  const withoutLeading = trimmed.replace(/^(?:\.?\/)+/u, "");
  const segments = withoutLeading.split("/").filter(Boolean);
  if (segments.length === 0) {
    throw new Error("A document path cannot point at the repository root.");
  }
  for (const segment of segments) {
    if (segment === "." || segment === "..") {
      throw new Error("A document path cannot contain traversal segments.");
    }
  }
  const normalized = segments.join("/");
  if (normalized.length > 1024) {
    throw new Error("A document path cannot exceed 1024 characters.");
  }
  return normalized;
}

export type GitHubReleaseUrl = {
  readonly repository: string;
  readonly tag: string;
};

/** Parses a GitHub Release URL into its repository and tag. */
export function parseGitHubReleaseUrl(value: string): GitHubReleaseUrl {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("Enter a full GitHub Release URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("GitHub Release URLs must use HTTP or HTTPS.");
  }
  const segments = url.pathname.split("/").filter(Boolean).map(decodeSegment);
  const releasesIndex = segments.indexOf("releases");
  if (releasesIndex < 2 || segments[releasesIndex + 1] !== "tag") {
    throw new Error(
      'The GitHub Release URL must end with "/releases/tag/<tag>".',
    );
  }
  const owner = segments[releasesIndex - 2]!;
  const repo = segments[releasesIndex - 1]!;
  const tag = segments[releasesIndex + 2];
  if (tag === undefined || tag.length === 0) {
    throw new Error("The GitHub Release URL must include a tag name.");
  }
  return { repository: `${owner}/${repo}`, tag };
}

const repositoryValueSchema = z
  .string()
  .min(1, "A repository target cannot be empty.")
  .transform((value, context) => {
    try {
      return parseRepositoryText(value);
    } catch (error) {
      context.addIssue({
        code: "custom",
        message:
          error instanceof Error ? error.message : "Invalid repository target.",
      });
      return z.NEVER;
    }
  });

const orgValueSchema = z
  .string()
  .min(1, "An organization target cannot be empty.")
  .transform((value, context) => {
    try {
      return parseOrgText(value);
    } catch (error) {
      context.addIssue({
        code: "custom",
        message:
          error instanceof Error
            ? error.message
            : "Invalid organization target.",
      });
      return z.NEVER;
    }
  });

const orgTargetSchema = z
  .union([
    orgValueSchema,
    z
      .object({
        org: orgValueSchema,
        excludeRepoPattern: z.string().min(1).max(1024).optional(),
      })
      .strict()
      .superRefine((value, context) => {
        if (value.excludeRepoPattern === undefined) return;
        try {
          void new RegExp(value.excludeRepoPattern);
        } catch {
          context.addIssue({
            code: "custom",
            path: ["excludeRepoPattern"],
            message: "excludeRepoPattern must be a valid regular expression.",
          });
        }
      }),
  ])
  .transform((value) =>
    typeof value === "string"
      ? { org: value, excludeRepoPattern: null }
      : {
          org: value.org,
          excludeRepoPattern: value.excludeRepoPattern ?? null,
        },
  );

const releaseTargetSchema = z
  .union([
    repositoryValueSchema,
    z
      .object({
        repository: repositoryValueSchema,
        includePrereleases: z.boolean().default(false),
      })
      .strict(),
  ])
  .transform((value) =>
    typeof value === "string"
      ? { repository: value, includePrereleases: false }
      : value,
  );

const commitTargetSchema = z
  .union([
    repositoryValueSchema,
    z
      .object({
        repository: repositoryValueSchema,
        branch: z.string().trim().min(1).max(256).optional(),
        maxCommitsPerSync: z.number().int().min(1).max(100).default(20),
        skipMergeCommits: z.boolean().default(true),
      })
      .strict(),
  ])
  .transform((value) =>
    typeof value === "string"
      ? {
          repository: value,
          branch: null,
          maxCommitsPerSync: 20,
          skipMergeCommits: true,
        }
      : {
          repository: value.repository,
          branch: value.branch ?? null,
          maxCommitsPerSync: value.maxCommitsPerSync,
          skipMergeCommits: value.skipMergeCommits,
        },
  );

const documentTargetSchema = z
  .object({
    repository: repositoryValueSchema,
    path: z
      .string()
      .min(1)
      .transform((value, context) => {
        try {
          return normalizeDocumentPath(value);
        } catch (error) {
          context.addIssue({
            code: "custom",
            message:
              error instanceof Error ? error.message : "Invalid document path.",
          });
          return z.NEVER;
        }
      }),
    branch: z.string().trim().min(1).max(256).optional(),
  })
  .strict()
  .transform((value) => ({
    repository: value.repository,
    path: value.path,
    branch: value.branch ?? null,
  }));

const configInputSchema = z
  .object({
    apiBaseUrl: httpBaseUrlSchema("apiBaseUrl", DEFAULT_API_BASE_URL),
    rawBaseUrl: httpBaseUrlSchema("rawBaseUrl", DEFAULT_RAW_BASE_URL),
    webBaseUrl: httpBaseUrlSchema("webBaseUrl", DEFAULT_WEB_BASE_URL),
    orgs: z.array(orgTargetSchema).max(100).optional(),
    releases: z.array(releaseTargetSchema).max(100).optional(),
    commits: z.array(commitTargetSchema).max(100).optional(),
    documents: z.array(documentTargetSchema).max(100).optional(),
    perPage: z.number().int().min(1).max(100).default(30),
    maxBackfillPages: z.number().int().min(1).max(20).default(5),
    maxRetryAfterMs: z.number().int().min(0).max(60_000).default(15_000),
    sourceAccess: sourceAccessConfigSchema.optional(),
  })
  .strict()
  .superRefine((input, context) => {
    const presentScopes = scopeKeys.filter((key) => input[key] !== undefined);
    if (
      presentScopes.length > 0 &&
      presentScopes.every((key) => (input[key]?.length ?? 0) === 0)
    ) {
      context.addIssue({
        code: "custom",
        path: [presentScopes[0]!],
        message:
          "An explicitly configured GitHub scope must include at least one target.",
      });
    }

    const duplicateCheck = <T>(
      items: readonly T[],
      keyOf: (item: T) => string,
      pathKey: (typeof scopeKeys)[number],
      message: string,
    ) => {
      const seen = new Set<string>();
      for (const [index, item] of items.entries()) {
        const key = keyOf(item).toLowerCase();
        if (seen.has(key)) {
          context.addIssue({
            code: "custom",
            path: [pathKey, index],
            message,
          });
        }
        seen.add(key);
      }
    };

    duplicateCheck(
      input.orgs ?? [],
      (item) => item.org,
      "orgs",
      "Organization targets must be unique regardless of case.",
    );
    duplicateCheck(
      input.releases ?? [],
      (item) => item.repository,
      "releases",
      "Release repository targets must be unique regardless of case.",
    );
    duplicateCheck(
      input.commits ?? [],
      (item) => `${item.repository}@${item.branch ?? "*"}`,
      "commits",
      "Commit targets for the same repository and branch must be unique regardless of case.",
    );
    duplicateCheck(
      input.documents ?? [],
      (item) => `${item.repository}:${item.branch ?? "*"}:${item.path}`,
      "documents",
      "Document targets for the same repository, branch, and path must be unique regardless of case.",
    );
  })
  .transform((input) => {
    const hasExplicitNonEmptyScope = scopeKeys.some(
      (key) => (input[key]?.length ?? 0) > 0,
    );
    return {
      apiBaseUrl: input.apiBaseUrl,
      rawBaseUrl: input.rawBaseUrl,
      webBaseUrl: input.webBaseUrl,
      orgs: input.orgs ?? [],
      releases: hasExplicitNonEmptyScope
        ? (input.releases ?? [])
        : DEFAULT_RELEASE_REPOSITORIES.map((repository) => ({
            repository,
            includePrereleases: false,
          })),
      commits: input.commits ?? [],
      documents: input.documents ?? [],
      perPage: input.perPage,
      maxBackfillPages: input.maxBackfillPages,
      maxRetryAfterMs: input.maxRetryAfterMs,
      sourceAccess:
        input.sourceAccess ??
        sourceAccessConfigSchema.parse({
          groups: {
            github: {
              sources: ["site", "media"],
              minimumIntervalMs: 250,
              maxConcurrency: 2,
            },
          },
        }),
    };
  });

/** Persistent, non-secret GitHub bin configuration. Access tokens are read from the runtime environment. */
export const configSchema = configInputSchema;

export type GitHubBinConfig = z.output<typeof configSchema>;
export type GitHubReleaseTarget = GitHubBinConfig["releases"][number];
export type GitHubOrgTarget = GitHubBinConfig["orgs"][number];
