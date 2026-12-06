import {
  binActionError,
  type BinContext,
  type JsonObject,
} from "@boringparts/binny-sdk";
import * as z from "zod";

const completenessSchema = z.enum(["complete", "partial"]);

const archivedRepoRecordSchema = z
  .object({
    archivedAt: z.string().min(1),
    completeness: completenessSchema,
  })
  .strict();

const pendingEmptyRepoRecordSchema = z
  .object({
    firstSeenAt: z.string().min(1),
    lastCheckedAt: z.string().min(1),
  })
  .strict();

// `archivedRepos` also carries repositories recorded by the baseline scan. The
// baseline only marks existing repositories as already seen; it never archives
// them (ADR-0013). Explicit collect handles intentional backfill.
const orgScopeStateSchema = z
  .object({
    initializedAt: z.string().min(1),
    baselineEstablished: z.boolean().default(false),
    newestCreatedAt: z.string().min(1).nullable().default(null),
    archivedRepos: z.record(z.string(), archivedRepoRecordSchema).default({}),
    pendingEmptyRepos: z
      .record(z.string(), pendingEmptyRepoRecordSchema)
      .default({}),
  })
  .strict();

const knownReleaseRecordSchema = z
  .object({
    fingerprint: z.string().min(1),
    completeness: completenessSchema,
  })
  .strict();

const releaseScopeStateSchema = z
  .object({
    initializedAt: z.string().min(1),
    baselineEstablished: z.boolean().default(false),
    anchorReleaseId: z.number().int().positive().nullable().default(null),
    knownReleases: z.record(z.string(), knownReleaseRecordSchema).default({}),
  })
  .strict();

const commitScopeStateSchema = z
  .object({
    initializedAt: z.string().min(1),
    baselineEstablished: z.boolean().default(false),
    resolvedBranch: z.string().min(1),
    headSha: z.string().nullable(),
    recentArchivedShas: z.record(z.string(), z.literal(true)).default({}),
  })
  .strict();

const documentScopeStateSchema = z
  .object({
    initializedAt: z.string().min(1),
    resolvedBranch: z.string().min(1),
    blobSha: z.string().min(1),
    substantiveHash: z.string().min(1),
    completeness: completenessSchema,
  })
  .strict();

export const githubPersistentStateSchema = z
  .object({
    version: z.literal(1),
    orgs: z.record(z.string(), orgScopeStateSchema).default({}),
    releases: z.record(z.string(), releaseScopeStateSchema).default({}),
    commits: z.record(z.string(), commitScopeStateSchema).default({}),
    documents: z.record(z.string(), documentScopeStateSchema).default({}),
  })
  .strict();

export type GitHubPersistentState = z.output<
  typeof githubPersistentStateSchema
>;
export type GitHubOrgScopeState = z.output<typeof orgScopeStateSchema>;
export type GitHubReleaseScopeState = z.output<typeof releaseScopeStateSchema>;

export function createEmptyGitHubState(): GitHubPersistentState {
  return {
    version: 1,
    orgs: {},
    releases: {},
    commits: {},
    documents: {},
  };
}

type StateContext = Pick<BinContext, "persistentState">;

/** Loads and validates GitHub incremental state without resetting on corruption. */
export async function loadGitHubState(
  context: StateContext,
): Promise<GitHubPersistentState> {
  if (context.persistentState === undefined) {
    throw binActionError({
      code: "github_state_unavailable",
      message:
        "The current runtime does not provide persistent bin definition state.",
      impact: "GitHub collection stopped before reading or updating state.",
      requiresHuman: false,
    });
  }
  let saved: JsonObject | undefined;
  try {
    saved = await context.persistentState.load();
  } catch (error) {
    throw binActionError({
      code: "github_state_unavailable",
      message: `Could not read persistent bin definition state: ${
        error instanceof Error ? error.message : "unknown storage failure"
      }`,
      impact: "GitHub collection stopped before reading or updating state.",
      requiresHuman: true,
    });
  }
  if (saved === undefined) return createEmptyGitHubState();
  const parsed = githubPersistentStateSchema.safeParse(saved);
  if (!parsed.success) {
    throw binActionError({
      code: "github_state_unavailable",
      message:
        "Persistent bin definition state does not match the declared schema.",
      impact:
        "GitHub collection stopped without resetting or advancing any scope.",
      requiresHuman: true,
    });
  }
  return parsed.data;
}

/** Validates and persists GitHub incremental state. */
export async function saveGitHubState(
  context: StateContext,
  state: GitHubPersistentState,
): Promise<void> {
  if (context.persistentState === undefined) {
    throw binActionError({
      code: "github_state_unavailable",
      message:
        "The current runtime does not provide persistent bin definition state.",
      impact: "GitHub collection stopped without saving its state.",
      requiresHuman: false,
    });
  }
  const parsed = githubPersistentStateSchema.safeParse(state);
  if (!parsed.success) {
    throw binActionError({
      code: "github_state_unavailable",
      message: "The persistent bin definition state to save is invalid.",
      impact: "GitHub collection stopped without saving its state.",
      requiresHuman: false,
    });
  }
  try {
    await context.persistentState.save(parsed.data);
  } catch (error) {
    throw binActionError({
      code: "github_state_unavailable",
      message: `Could not save persistent bin definition state: ${
        error instanceof Error ? error.message : "unknown storage failure"
      }`,
      impact: "GitHub collection stopped without saving its state.",
      requiresHuman: true,
    });
  }
}
