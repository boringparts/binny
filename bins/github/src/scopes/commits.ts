import * as z from "zod";

import type { GitHubBinContext, GitHubExtensions } from "../bin.ts";
import type { GitHubClient } from "../client.ts";
import type { GitHubBinConfig } from "../config.ts";
import { parseRepositoryText } from "../config.ts";
import type { CollectionProblem, UnconfirmedGap } from "../problems.ts";
import { problemFromError } from "../problems.ts";
import {
  repositoryFromHtmlUrl,
  resolveRepositoryBranch,
  splitRepository,
} from "../repository.ts";
import type { GitHubPersistentState } from "../state.ts";
import { saveGitHubState } from "../state.ts";
import { instantSourceTime } from "../time.ts";
import { buildCommitTitle } from "../titles.ts";

const commitSummarySchema = z.object({
  sha: z.string().min(1),
  html_url: z.string().optional(),
  parents: z
    .array(
      z.object({
        sha: z.string().min(1),
      }),
    )
    .default([]),
  commit: z.object({
    message: z.string().default(""),
    author: z
      .object({
        name: z.string().nullable().optional(),
        date: z.string().nullable().optional(),
      })
      .nullable()
      .optional(),
    committer: z
      .object({
        name: z.string().nullable().optional(),
        date: z.string().nullable().optional(),
      })
      .nullable()
      .optional(),
  }),
  author: z.object({ login: z.string() }).nullable().optional(),
  committer: z.object({ login: z.string() }).nullable().optional(),
});

const commitFileSchema = z.object({
  filename: z.string().min(1),
  status: z.string().min(1),
  additions: z.number().int().nonnegative().default(0),
  deletions: z.number().int().nonnegative().default(0),
  changes: z.number().int().nonnegative().default(0),
  previous_filename: z.string().optional(),
});

const commitDetailSchema = commitSummarySchema.extend({
  stats: z
    .object({
      additions: z.number().int().nonnegative(),
      deletions: z.number().int().nonnegative(),
      total: z.number().int().nonnegative(),
    })
    .optional(),
  files: z.array(commitFileSchema).optional(),
});

type CommitSummary = z.output<typeof commitSummarySchema>;
type CommitDetail = z.output<typeof commitDetailSchema>;
type CommitFile = z.output<typeof commitFileSchema>;

const maximumArchivedFiles = 100;
const mergeShellPattern =
  /^Merge\s+(?:pull request\b|branch\b|remote-tracking branch\b|tag\b)/iu;

export type CommitCollectParams = {
  readonly targets?:
    | readonly {
        readonly repository: string;
        readonly branch?: string | undefined;
        readonly limit?: number | undefined;
      }[]
    | undefined;
  readonly shas?:
    | readonly {
        readonly repository: string;
        readonly sha: string;
      }[]
    | undefined;
  readonly urls?: readonly string[] | undefined;
};

type CommitCollectionInput = {
  readonly context: GitHubBinContext;
  readonly config: GitHubBinConfig;
  readonly client: GitHubClient;
  readonly state: GitHubPersistentState;
  readonly problems: CollectionProblem[];
  readonly completedScopes: string[];
  readonly initializedScopes: string[];
};

function commitScope(repository: string, branch: string | null): string {
  return branch === null
    ? `commits:${repository}`
    : `commits:${repository}@${branch}`;
}

function commitStateKey(repository: string, branch: string | null): string {
  return `${repository.toLowerCase()}@${(branch ?? "*").toLowerCase()}`;
}

/** Returns true for a two-parent merge wrapper with no independent body text. */
export function isMergeShell(commit: {
  readonly parents: readonly { readonly sha: string }[];
  readonly commit: { readonly message: string };
}): boolean {
  if (commit.parents.length < 2) return false;
  const [first = "", ...rest] = commit.commit.message
    .replace(/\r\n/gu, "\n")
    .split("\n");
  if (!mergeShellPattern.test(first.trim())) return false;
  return rest.join("\n").trim().length === 0;
}

async function resolveBranch(input: {
  readonly client: GitHubClient;
  readonly repository: string;
  readonly branch: string | null;
}): Promise<string | undefined> {
  return await resolveRepositoryBranch(
    input.client,
    input.repository,
    input.branch,
  );
}

async function fetchCommitPage(input: {
  readonly client: GitHubClient;
  readonly repository: string;
  readonly branch: string;
  readonly page: number;
  readonly perPage: number;
}): Promise<CommitSummary[]> {
  const { owner, repo } = splitRepository(input.repository);
  const response = await input.client.requestJson(
    `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits?sha=${encodeURIComponent(input.branch)}&per_page=${String(input.perPage)}&page=${String(input.page)}`,
    { stage: "listing-commits", allowStatuses: [409] },
  );
  if (response.status === 409) return [];
  const parsed = z.array(commitSummarySchema).safeParse(response.data);
  if (!parsed.success) {
    throw new Error("GitHub returned an unexpected commit list.");
  }
  return parsed.data;
}

async function fetchCommitDetail(input: {
  readonly client: GitHubClient;
  readonly repository: string;
  readonly sha: string;
}): Promise<CommitDetail> {
  const { owner, repo } = splitRepository(input.repository);
  const response = await input.client.requestJson(
    `repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(input.sha)}`,
    { stage: "reading-commit" },
  );
  const parsed = commitDetailSchema.safeParse(response.data);
  if (!parsed.success) {
    throw new Error("GitHub returned an unexpected commit record.");
  }
  return parsed.data;
}

function tableCell(value: string | number): string {
  return String(value).replace(/\|/gu, "\\|").replace(/\r?\n/gu, " ");
}

function commitMetadataTable(detail: CommitDetail): string {
  const author = detail.commit.author;
  const committer = detail.commit.committer;
  const authorLabel = [
    author?.name ?? null,
    detail.author?.login === undefined ? null : `@${detail.author.login}`,
  ]
    .filter((value): value is string => value !== null && value.length > 0)
    .join(" ");
  return [
    "| Field | Value |",
    "| --- | --- |",
    `| Author | ${tableCell(authorLabel.length === 0 ? "-" : authorLabel)} |`,
    `| Committed at | ${tableCell(committer?.date ?? author?.date ?? "-")} |`,
    `| Parents | ${tableCell(detail.parents.map((parent) => parent.sha).join(", ") || "-")} |`,
    `| Additions | ${String(detail.stats?.additions ?? 0)} |`,
    `| Deletions | ${String(detail.stats?.deletions ?? 0)} |`,
    `| Total changes | ${String(detail.stats?.total ?? 0)} |`,
    `| Changed files | ${String(detail.files?.length ?? 0)} |`,
  ].join("\n");
}

function changedFilesSection(detail: CommitDetail): string {
  const files = detail.files ?? [];
  if (files.length === 0) return "No file changes were reported.";
  const shown = files.slice(0, maximumArchivedFiles);
  const rows = shown.map(
    (file: CommitFile) =>
      `| ${tableCell(file.filename)} | ${tableCell(file.status)} | ${String(file.additions)} | ${String(file.deletions)} | ${String(file.changes)} |`,
  );
  const lines = [
    "| File | Status | Additions | Deletions | Changes |",
    "| --- | --- | --- | --- | --- |",
    ...rows,
  ];
  if (files.length > maximumArchivedFiles) {
    lines.push(
      "",
      `Showing the first ${String(maximumArchivedFiles)} of ${String(files.length)} changed files.`,
    );
  }
  return lines.join("\n");
}

function commitExtensions(input: {
  readonly client: GitHubClient;
  readonly detail: CommitDetail;
  readonly repository: string;
  readonly branch: string;
}): GitHubExtensions {
  const { owner, repo } = splitRepository(input.repository);
  const files = input.detail.files ?? [];
  const shownFiles = files.slice(0, maximumArchivedFiles);
  return {
    recordType: "commit",
    repository: input.repository,
    owner,
    repo,
    htmlUrl:
      input.detail.html_url ??
      `${input.client.webRepositoryUrl(owner, repo)}/commit/${encodeURIComponent(input.detail.sha)}`,
    branch: input.branch,
    commitSha: input.detail.sha,
    commitMeta: {
      authorName: input.detail.commit.author?.name ?? null,
      authorLogin: input.detail.author?.login ?? null,
      committerLogin: input.detail.committer?.login ?? null,
      parentShas: input.detail.parents.map((parent) => parent.sha),
      additions: input.detail.stats?.additions ?? 0,
      deletions: input.detail.stats?.deletions ?? 0,
      totalChanges: input.detail.stats?.total ?? 0,
      changedFilesCount: files.length,
      filesTruncated: files.length > maximumArchivedFiles,
      files: shownFiles.map((file: CommitFile) => ({
        filename: file.filename,
        status: file.status,
        additions: file.additions,
        deletions: file.deletions,
        changes: file.changes,
        ...(file.previous_filename === undefined
          ? {}
          : { previousFilename: file.previous_filename }),
      })),
    },
  };
}

async function submitCommit(input: {
  readonly context: GitHubBinContext;
  readonly client: GitHubClient;
  readonly repository: string;
  readonly branch: string;
  readonly detail: CommitDetail;
}): Promise<void> {
  const canonicalRepository = repositoryFromHtmlUrl(
    input.detail.html_url,
    input.repository,
  );
  const title = buildCommitTitle({
    repository: canonicalRepository,
    sha: input.detail.sha,
    message: input.detail.commit.message,
  });
  const fullMessage = input.detail.commit.message
    .replace(/\r\n/gu, "\n")
    .trim();
  const bodyMarkdown = [
    commitMetadataTable(input.detail),
    "## Commit message",
    fullMessage.length === 0 ? "(no commit message)" : fullMessage,
    "## Changed files",
    changedFilesSection(input.detail),
  ].join("\n\n");
  const searchText = [title, fullMessage].join("\n");
  const authorDate =
    input.detail.commit.author?.date ?? input.detail.commit.committer?.date;

  await input.context.archive.submit({
    items: [
      {
        sourceKey: {
          namespace: "github:commit",
          key: `${canonicalRepository.toLowerCase()}@${input.detail.sha.toLowerCase()}`,
        },
        ...(input.detail.html_url === undefined
          ? {}
          : { sourceRef: input.detail.html_url }),
        title,
        sourcePublishedAt: instantSourceTime(authorDate),
        sourceModifiedAt: instantSourceTime(
          input.detail.commit.committer?.date ?? authorDate,
        ),
        extensions: commitExtensions({
          client: input.client,
          detail: input.detail,
          repository: canonicalRepository,
          branch: input.branch,
        }),
        body: {
          markdown: bodyMarkdown,
          ...(fullMessage.length === 0 ? {} : { text: fullMessage }),
          searchText,
        },
        capture: {
          scope: {
            recordType: "commit",
            repository: canonicalRepository,
            branch: input.branch,
            commitSha: input.detail.sha,
            changedFilesCount: input.detail.files?.length ?? 0,
          },
          completeness: "complete",
          missing: [],
        },
      },
    ],
  });
}

function rememberArchivedSha(
  scopeState: GitHubPersistentState["commits"][string],
  sha: string,
): void {
  scopeState.recentArchivedShas[sha.toLowerCase()] = true;
  const keys = Object.keys(scopeState.recentArchivedShas);
  const maximumRememberedShas = 500;
  if (keys.length > maximumRememberedShas) {
    for (const key of keys.slice(0, keys.length - maximumRememberedShas)) {
      delete scopeState.recentArchivedShas[key];
    }
  }
}

type NewCommitScan = {
  readonly headSha: string | undefined;
  readonly commits: readonly CommitSummary[];
  readonly gap: boolean;
  readonly listingFailure: boolean;
  readonly listingError: unknown;
  readonly oldestCollectedSha: string | undefined;
  readonly newestCollectedSha: string | undefined;
};

async function scanNewCommits(input: {
  readonly client: GitHubClient;
  readonly repository: string;
  readonly branch: string;
  readonly anchorSha: string | null;
  readonly maxCommits: number;
  readonly perPage: number;
  readonly signal: AbortSignal;
}): Promise<NewCommitScan> {
  const perPage = Math.max(1, Math.min(input.perPage, input.maxCommits + 1));
  const commits: CommitSummary[] = [];
  let headSha: string | undefined;
  let reachedAnchor = false;
  let listingFailure = false;
  let listingError: unknown;
  let exhausted = false;
  let beyondLimit = false;

  for (let page = 1; page <= 100; page += 1) {
    let items: CommitSummary[];
    try {
      items = await fetchCommitPage({
        client: input.client,
        repository: input.repository,
        branch: input.branch,
        page,
        perPage,
      });
    } catch (error) {
      if (input.signal.aborted) throw input.signal.reason ?? error;
      listingFailure = true;
      listingError = error;
      break;
    }
    if (page === 1) headSha = items[0]?.sha;
    for (const item of items) {
      if (input.anchorSha !== null && item.sha === input.anchorSha) {
        reachedAnchor = true;
        break;
      }
      if (commits.length >= input.maxCommits) {
        // One lookahead entry distinguishes an exact-limit catch-up from a
        // truncated history before reporting an unconfirmed gap.
        beyondLimit = true;
        break;
      }
      commits.push(item);
    }
    if (reachedAnchor || beyondLimit) break;
    if (items.length < perPage) {
      exhausted = true;
      break;
    }
  }

  const gap =
    !reachedAnchor &&
    !listingFailure &&
    (beyondLimit ||
      (exhausted && commits.length > 0 && input.anchorSha !== null));
  return {
    headSha,
    commits,
    gap,
    listingFailure,
    listingError,
    oldestCollectedSha: commits.at(-1)?.sha,
    newestCollectedSha: commits[0]?.sha,
  };
}

async function syncRepositoryCommits(
  input: CommitCollectionInput,
  target: GitHubBinConfig["commits"][number],
): Promise<{
  readonly archivedCount: number;
  readonly unconfirmedGaps: readonly UnconfirmedGap[];
}> {
  const { context, client, state, problems } = input;
  const scope = commitScope(target.repository, target.branch);
  const stateKey = commitStateKey(target.repository, target.branch);
  const unconfirmedGaps: UnconfirmedGap[] = [];

  let branch: string | undefined;
  try {
    branch = await resolveBranch({
      client,
      repository: target.repository,
      branch: target.branch,
    });
  } catch (error) {
    if (context.signal.aborted) throw context.signal.reason ?? error;
    problems.push(
      problemFromError({
        scope,
        stage: "reading-repository",
        target: client.apiUrl(`repos/${target.repository}`),
        error,
        sanitize: (message) => client.sanitize(message),
      }),
    );
    return { archivedCount: 0, unconfirmedGaps };
  }
  if (branch === undefined) {
    problems.push({
      scope,
      stage: "reading-repository",
      message: `Repository ${target.repository} has no resolvable default branch for commit tracking.`,
      target: client.apiUrl(`repos/${target.repository}`),
    });
    return { archivedCount: 0, unconfirmedGaps };
  }

  const existing = state.commits[stateKey];
  if (existing === undefined || !existing.baselineEstablished) {
    let page: CommitSummary[];
    try {
      page = await fetchCommitPage({
        client,
        repository: target.repository,
        branch,
        page: 1,
        perPage: 1,
      });
    } catch (error) {
      if (context.signal.aborted) throw context.signal.reason ?? error;
      problems.push(
        problemFromError({
          scope,
          stage: "listing-commits",
          target: client.apiUrl(
            `repos/${target.repository}/commits?sha=${branch}`,
          ),
          error,
          sanitize: (message) => client.sanitize(message),
        }),
      );
      return { archivedCount: 0, unconfirmedGaps };
    }
    state.commits[stateKey] = {
      initializedAt: context.referenceTime,
      baselineEstablished: true,
      resolvedBranch: branch,
      headSha: page[0]?.sha ?? null,
      recentArchivedShas: {},
    };
    await saveGitHubState(context, state);
    input.completedScopes.push(scope);
    input.initializedScopes.push(scope);
    return { archivedCount: 0, unconfirmedGaps };
  }

  const scopeState = existing;
  if (scopeState.resolvedBranch !== branch) {
    // A default-branch rename or configuration change starts a new baseline so
    // the old branch's head SHA cannot suppress commits on the new branch.
    let page: CommitSummary[];
    try {
      page = await fetchCommitPage({
        client,
        repository: target.repository,
        branch,
        page: 1,
        perPage: 1,
      });
    } catch (error) {
      if (context.signal.aborted) throw context.signal.reason ?? error;
      problems.push(
        problemFromError({
          scope,
          stage: "listing-commits",
          target: client.apiUrl(
            `repos/${target.repository}/commits?sha=${branch}`,
          ),
          error,
          sanitize: (message) => client.sanitize(message),
        }),
      );
      return { archivedCount: 0, unconfirmedGaps };
    }
    state.commits[stateKey] = {
      initializedAt: context.referenceTime,
      baselineEstablished: true,
      resolvedBranch: branch,
      headSha: page[0]?.sha ?? null,
      recentArchivedShas: {},
    };
    await saveGitHubState(context, state);
    input.completedScopes.push(scope);
    input.initializedScopes.push(scope);
    return { archivedCount: 0, unconfirmedGaps };
  }

  const scan = await scanNewCommits({
    client,
    repository: target.repository,
    branch,
    anchorSha: scopeState.headSha,
    maxCommits: target.maxCommitsPerSync,
    perPage: input.config.perPage,
    signal: context.signal,
  });

  if (scan.listingFailure) {
    problems.push(
      problemFromError({
        scope,
        stage: "listing-commits",
        target: client.apiUrl(
          `repos/${target.repository}/commits?sha=${encodeURIComponent(branch)}`,
        ),
        error:
          scan.listingError ??
          new Error(
            `The commit list for ${target.repository} on ${branch} could not be read completely.`,
          ),
        sanitize: (message) => client.sanitize(message),
      }),
    );
  }

  if (scan.gap) {
    unconfirmedGaps.push({
      scope,
      stage: "commits",
      message:
        scan.oldestCollectedSha === undefined
          ? `Commit history for ${target.repository} on ${branch} could not be confirmed within maxCommitsPerSync=${String(target.maxCommitsPerSync)}.`
          : `Commit history for ${target.repository} on ${branch} between ${scan.oldestCollectedSha} and ${scan.newestCollectedSha ?? scan.oldestCollectedSha} was bounded by maxCommitsPerSync=${String(target.maxCommitsPerSync)}; older commits were not confirmed against the previous head.`,
    });
  }

  let archivedCount = 0;
  let anchorContiguous = true;
  let nextAnchor = scopeState.headSha;
  let targetFailure = scan.listingFailure;

  const ordered = [...scan.commits].reverse();
  for (const summary of ordered) {
    if (context.signal.aborted) throw context.signal.reason;
    const sha = summary.sha.toLowerCase();
    if (scopeState.recentArchivedShas[sha] === true) {
      if (anchorContiguous) nextAnchor = summary.sha;
      continue;
    }
    if (target.skipMergeCommits && isMergeShell(summary)) {
      if (anchorContiguous) nextAnchor = summary.sha;
      continue;
    }
    try {
      const detail = await fetchCommitDetail({
        client,
        repository: target.repository,
        sha: summary.sha,
      });
      await submitCommit({
        context,
        client,
        repository: target.repository,
        branch,
        detail,
      });
      rememberArchivedSha(scopeState, summary.sha);
      archivedCount += 1;
      if (anchorContiguous) nextAnchor = summary.sha;
      await saveGitHubState(context, state);
    } catch (error) {
      if (context.signal.aborted) throw context.signal.reason ?? error;
      anchorContiguous = false;
      targetFailure = true;
      problems.push(
        problemFromError({
          scope,
          stage: "archiving-commit",
          target: summary.html_url ?? summary.sha,
          error,
          sanitize: (message) => client.sanitize(message),
        }),
      );
    }
  }

  const newestHead = scan.headSha ?? nextAnchor;
  scopeState.headSha = scan.listingFailure
    ? scopeState.headSha
    : !anchorContiguous
      ? nextAnchor
      : scan.gap
        ? (scan.headSha ?? nextAnchor)
        : newestHead;
  scopeState.resolvedBranch = branch;
  await saveGitHubState(context, state);

  if (!targetFailure) input.completedScopes.push(scope);
  return { archivedCount, unconfirmedGaps };
}

export async function syncCommits(input: CommitCollectionInput): Promise<{
  readonly archivedCount: number;
  readonly unconfirmedGaps: readonly UnconfirmedGap[];
}> {
  let archivedCount = 0;
  const unconfirmedGaps: UnconfirmedGap[] = [];
  for (const target of input.config.commits) {
    if (input.context.signal.aborted) throw input.context.signal.reason;
    const result = await syncRepositoryCommits(input, target);
    archivedCount += result.archivedCount;
    unconfirmedGaps.push(...result.unconfirmedGaps);
  }
  return { archivedCount, unconfirmedGaps };
}

export function parseGitHubCommitUrl(value: string): {
  readonly repository: string;
  readonly sha: string;
} {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new Error("Enter a full GitHub Commit URL.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error("GitHub Commit URLs must use HTTP or HTTPS.");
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
  const commitIndex = segments.findIndex(
    (segment) => segment === "commit" || segment === "commits",
  );
  if (commitIndex < 2) {
    throw new Error(
      'The GitHub Commit URL must include "/owner/repo/commit/<sha>".',
    );
  }
  const owner = segments[commitIndex - 2]!;
  const repo = segments[commitIndex - 1]!;
  const sha = segments[commitIndex + 1];
  if (sha === undefined || !/^[0-9a-f]{7,40}$/iu.test(sha)) {
    throw new Error("The GitHub Commit URL must include a full commit SHA.");
  }
  return {
    repository: `${owner}/${repo}`,
    sha: sha.toLowerCase(),
  };
}

type CommitCollectTarget = {
  readonly repository: string;
  readonly branch: string | null;
  latest?: number;
  readonly shas: Set<string>;
};

export async function collectCommits(
  input: CommitCollectionInput & {
    readonly params: CommitCollectParams;
  },
): Promise<{ readonly archivedCount: number }> {
  const { params, context, client, state, problems } = input;
  const targets = new Map<string, CommitCollectTarget>();
  const addTarget = (
    repository: string,
    branch: string | null,
  ): CommitCollectTarget => {
    const key = commitStateKey(repository, branch);
    let target = targets.get(key);
    if (target === undefined) {
      target = { repository, branch, shas: new Set() };
      targets.set(key, target);
    }
    return target;
  };

  for (const target of params.targets ?? []) {
    try {
      addTarget(
        parseRepositoryText(target.repository),
        target.branch ?? null,
      ).latest = target.limit ?? 5;
    } catch (error) {
      problems.push(
        problemFromError({
          scope: "commits",
          stage: "parsing-collect-target",
          error,
          sanitize: (message) => client.sanitize(message),
        }),
      );
    }
  }
  for (const target of params.shas ?? []) {
    try {
      addTarget(parseRepositoryText(target.repository), null).shas.add(
        target.sha.toLowerCase(),
      );
    } catch (error) {
      problems.push(
        problemFromError({
          scope: "commits",
          stage: "parsing-collect-target",
          error,
          sanitize: (message) => client.sanitize(message),
        }),
      );
    }
  }
  for (const target of params.urls ?? []) {
    try {
      const parsed = parseGitHubCommitUrl(target);
      addTarget(parsed.repository, null).shas.add(parsed.sha);
    } catch (error) {
      problems.push(
        problemFromError({
          scope: "commits",
          stage: "parsing-collect-target",
          error,
          sanitize: (message) => client.sanitize(message),
        }),
      );
    }
  }

  const configTargetFor = (
    repository: string,
    branch: string | null,
  ): GitHubBinConfig["commits"][number] | undefined =>
    input.config.commits.find(
      (target) =>
        target.repository.toLowerCase() === repository.toLowerCase() &&
        (target.branch ?? "").toLowerCase() === (branch ?? "").toLowerCase(),
    ) ??
    input.config.commits.find(
      (target) => target.repository.toLowerCase() === repository.toLowerCase(),
    );

  let archivedCount = 0;
  for (const target of targets.values()) {
    const scope = commitScope(target.repository, target.branch);
    let failed = false;
    let branch: string | undefined;
    try {
      branch = await resolveBranch({
        client,
        repository: target.repository,
        branch: target.branch,
      });
    } catch (error) {
      if (context.signal.aborted) throw context.signal.reason ?? error;
      failed = true;
      problems.push(
        problemFromError({
          scope,
          stage: "reading-repository",
          target: client.apiUrl(`repos/${target.repository}`),
          error,
          sanitize: (message) => client.sanitize(message),
        }),
      );
    }

    const summaries: CommitSummary[] = [];
    if (branch !== undefined && target.latest !== undefined) {
      const configTarget = configTargetFor(target.repository, target.branch);
      const skipMergeCommits = configTarget?.skipMergeCommits ?? true;
      const wanted = target.latest;
      const perPage = Math.max(1, Math.min(input.config.perPage, wanted + 1));
      try {
        for (let page = 1; page <= 100; page += 1) {
          const items = await fetchCommitPage({
            client,
            repository: target.repository,
            branch,
            page,
            perPage,
          });
          for (const item of items) {
            if (skipMergeCommits && isMergeShell(item)) continue;
            summaries.push(item);
            if (summaries.length >= wanted) break;
          }
          if (summaries.length >= wanted || items.length < perPage) break;
        }
      } catch (error) {
        if (context.signal.aborted) throw context.signal.reason ?? error;
        failed = true;
        problems.push(
          problemFromError({
            scope,
            stage: "listing-commits",
            target: client.apiUrl(
              `repos/${target.repository}/commits?sha=${encodeURIComponent(branch)}`,
            ),
            error,
            sanitize: (message) => client.sanitize(message),
          }),
        );
      }
    }

    const collected: CommitDetail[] = [];
    for (const summary of summaries) {
      try {
        collected.push(
          await fetchCommitDetail({
            client,
            repository: target.repository,
            sha: summary.sha,
          }),
        );
      } catch (error) {
        if (context.signal.aborted) throw context.signal.reason ?? error;
        failed = true;
        problems.push(
          problemFromError({
            scope,
            stage: "reading-commit",
            target: summary.html_url ?? summary.sha,
            error,
            sanitize: (message) => client.sanitize(message),
          }),
        );
      }
    }
    for (const sha of target.shas) {
      try {
        collected.push(
          await fetchCommitDetail({
            client,
            repository: target.repository,
            sha,
          }),
        );
      } catch (error) {
        if (context.signal.aborted) throw context.signal.reason ?? error;
        failed = true;
        problems.push(
          problemFromError({
            scope,
            stage: "reading-commit",
            target: client.apiUrl(`repos/${target.repository}/commits/${sha}`),
            error,
            sanitize: (message) => client.sanitize(message),
          }),
        );
      }
    }

    const seen = new Set<string>();
    const ordered = collected.toSorted((left, right) => {
      const leftTime = Date.parse(
        left.commit.committer?.date ?? left.commit.author?.date ?? "",
      );
      const rightTime = Date.parse(
        right.commit.committer?.date ?? right.commit.author?.date ?? "",
      );
      if (
        Number.isFinite(leftTime) &&
        Number.isFinite(rightTime) &&
        leftTime !== rightTime
      ) {
        return leftTime - rightTime;
      }
      return left.sha.localeCompare(right.sha);
    });
    for (const detail of ordered) {
      const sha = detail.sha.toLowerCase();
      if (seen.has(sha)) continue;
      seen.add(sha);
      try {
        await submitCommit({
          context,
          client,
          repository: target.repository,
          branch: branch ?? target.branch ?? "HEAD",
          detail,
        });
        archivedCount += 1;
        const stateKey = commitStateKey(target.repository, target.branch);
        const scopeState = state.commits[stateKey];
        if (scopeState !== undefined) {
          rememberArchivedSha(scopeState, detail.sha);
          await saveGitHubState(context, state);
        }
      } catch (error) {
        if (context.signal.aborted) throw context.signal.reason ?? error;
        failed = true;
        problems.push(
          problemFromError({
            scope,
            stage: "archiving-commit",
            target: detail.html_url ?? detail.sha,
            error,
            sanitize: (message) => client.sanitize(message),
          }),
        );
      }
    }

    if (!failed) input.completedScopes.push(scope);
  }

  return { archivedCount };
}
