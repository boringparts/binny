import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isBinActionError } from "@boringparts/binny-sdk";

import { binDefinition } from "../src/index.ts";
import {
  base64,
  createHarness,
  jsonResponse,
  pngBytes,
  startServer,
  textResponse,
  type TestServer,
} from "./support.ts";

type CommitFixture = {
  readonly sha: string;
  readonly message: string;
  readonly omitHtmlUrl?: boolean;
  readonly parents?: readonly string[];
  readonly authorDate?: string;
  readonly committerDate?: string;
  readonly files?: readonly {
    readonly filename: string;
    readonly status?: string;
    readonly additions?: number;
    readonly deletions?: number;
    readonly changes?: number;
    readonly previousFilename?: string;
    readonly patch?: string;
  }[];
  readonly stats?: {
    readonly additions: number;
    readonly deletions: number;
    readonly total: number;
  };
};

async function withToken<T>(
  value: string | undefined,
  operation: () => Promise<T>,
): Promise<T> {
  const previous = process.env.GITHUB_TOKEN;
  if (value === undefined) delete process.env.GITHUB_TOKEN;
  else process.env.GITHUB_TOKEN = value;
  try {
    return await operation();
  } finally {
    if (previous === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = previous;
  }
}

function config(server: TestServer, overrides: Record<string, unknown> = {}) {
  return {
    apiBaseUrl: `${server.base}/api`,
    rawBaseUrl: `${server.base}/raw`,
    webBaseUrl: server.base,
    ...overrides,
  };
}

function commitHtmlUrl(repository: string, sha: string): string {
  return `https://github.com/${repository}/commit/${sha}`;
}

function commitPayload(
  repository: string,
  fixture: CommitFixture,
  detail: boolean,
) {
  const authorDate = fixture.authorDate ?? "2026-11-01T10:00:00Z";
  const base = {
    sha: fixture.sha,
    ...(fixture.omitHtmlUrl === true
      ? {}
      : { html_url: commitHtmlUrl(repository, fixture.sha) }),
    parents: (fixture.parents ?? []).map((sha) => ({ sha })),
    commit: {
      message: fixture.message,
      author: { name: "Alice", date: authorDate },
      committer: {
        name: "Alice",
        date: fixture.committerDate ?? authorDate,
      },
    },
    author: { login: "alice" },
    committer: { login: "alice" },
  };
  if (!detail) return base;
  const files = fixture.files ?? [
    {
      filename: "src/index.ts",
      status: "modified",
      additions: 5,
      deletions: 2,
      changes: 7,
    },
  ];
  return {
    ...base,
    stats: fixture.stats ?? { additions: 5, deletions: 2, total: 7 },
    files: files.map((file) => ({
      filename: file.filename,
      status: file.status ?? "modified",
      additions: file.additions ?? 0,
      deletions: file.deletions ?? 0,
      changes: file.changes ?? 0,
      ...(file.previousFilename === undefined
        ? {}
        : { previous_filename: file.previousFilename }),
      patch: file.patch ?? "@@ -1 +1 @@",
    })),
  };
}

function contentsPayload(input: {
  readonly path: string;
  readonly repository: string;
  readonly branch: string;
  readonly sha: string;
  readonly markdown?: string;
  readonly inline?: boolean;
  readonly size?: number;
}) {
  const htmlUrl = `https://github.com/${input.repository}/blob/${input.branch}/${input.path}`;
  if (input.inline === false) {
    return {
      type: "file",
      encoding: "none",
      size: input.size ?? 2_000_000,
      path: input.path,
      sha: input.sha,
      html_url: htmlUrl,
      download_url: `${input.repository}/${input.path}`,
    };
  }
  const markdown = input.markdown ?? "";
  return {
    type: "file",
    encoding: "base64",
    size: Buffer.byteLength(markdown, "utf8"),
    content: base64(markdown),
    path: input.path,
    sha: input.sha,
    html_url: htmlUrl,
    download_url: null,
  };
}

function readmePayload(path: string, markdown: string) {
  return {
    path,
    content: base64(markdown),
    encoding: "base64",
    size: Buffer.byteLength(markdown, "utf8"),
  };
}

function repoPayload(fixture: {
  readonly org: string;
  readonly name: string;
  readonly description?: string | null;
  readonly size?: number;
  readonly createdAt?: string;
  readonly defaultBranch?: string | null;
  readonly pushedAt?: string | null;
}) {
  return {
    id: fixture.name.length,
    name: fixture.name,
    full_name: `${fixture.org}/${fixture.name}`,
    owner: { login: fixture.org },
    description: fixture.description ?? null,
    fork: false,
    archived: false,
    disabled: false,
    size: fixture.size ?? 12,
    stargazers_count: 3,
    forks_count: 0,
    open_issues_count: 0,
    language: "TypeScript",
    topics: [],
    license: { spdx_id: "MIT" },
    homepage: null,
    default_branch: fixture.defaultBranch ?? "main",
    created_at: fixture.createdAt ?? "2026-11-20T10:00:00Z",
    pushed_at:
      fixture.pushedAt === undefined
        ? "2026-11-21T10:00:00Z"
        : fixture.pushedAt,
    updated_at: "2026-11-22T10:00:00Z",
    html_url: `https://github.com/${fixture.org}/${fixture.name}`,
  };
}

function releasePayload(input: {
  readonly repository: string;
  readonly id: number;
  readonly tag: string;
  readonly name?: string | null;
  readonly body?: string;
  readonly prerelease?: boolean;
  readonly publishedAt?: string;
}) {
  const publishedAt = input.publishedAt ?? "2026-11-10T10:00:00Z";
  return {
    id: input.id,
    tag_name: input.tag,
    name: input.name === undefined ? input.tag : input.name,
    body: input.body ?? `Notes for ${input.tag}`,
    draft: false,
    prerelease: input.prerelease ?? false,
    published_at: publishedAt,
    created_at: publishedAt,
    html_url: `https://github.com/${input.repository}/releases/tag/${input.tag}`,
    author: { login: "alice" },
    assets: [],
  };
}

void describe("github commits scope", () => {
  void it("establishes a head baseline, archives new commits oldest first, skips merge shells, keeps annotated merges, and truncates file stats at 100", async () => {
    const repository = "acme/flow";
    const c3 = "3333333333333333333333333333333333333333";
    const c4 = "4444444444444444444444444444444444444444";
    const c5 = "5555555555555555555555555555555555555555";
    const c6 = "6666666666666666666666666666666666666666";
    const c3Fixture: CommitFixture = {
      sha: c3,
      message: "chore: baseline",
      authorDate: "2026-11-01T10:00:00Z",
    };
    const c4Fixture: CommitFixture = {
      sha: c4,
      message: "feat: add streaming\n\nAdds streaming support with details.",
      parents: [c3],
      authorDate: "2026-11-02T10:00:00Z",
      committerDate: "2026-11-02T11:00:00Z",
      files: Array.from({ length: 101 }, (_, index) => ({
        filename: `src/file-${String(index).padStart(3, "0")}.ts`,
        status: "modified",
        additions: 1,
        deletions: 0,
        changes: 1,
        patch: `@@ -1 +1 @@\n-old line ${String(index)}\n+new line ${String(index)}`,
      })),
      stats: { additions: 101, deletions: 0, total: 101 },
    };
    const c5Fixture: CommitFixture = {
      sha: c5,
      message:
        "Merge pull request #6 from acme/other\n\nBring independent merge notes",
      parents: [c4, c3],
      authorDate: "2026-11-03T10:00:00Z",
    };
    const c6Fixture: CommitFixture = {
      sha: c6,
      message: "Merge pull request #7 from acme/feature",
      parents: [c5, c4],
      authorDate: "2026-11-04T10:00:00Z",
    };
    const details = new Map<string, unknown>([
      [c4, commitPayload(repository, c4Fixture, true)],
      [c5, commitPayload(repository, c5Fixture, true)],
    ]);
    let phase: 1 | 2 | 3 = 1;
    const server = await startServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === `/api/repos/${repository}`) {
        jsonResponse(response, 200, {
          full_name: repository,
          default_branch: "main",
        });
        return;
      }
      if (url.pathname === `/api/repos/${repository}/commits`) {
        const page = Number(url.searchParams.get("page") ?? "1");
        if (page !== 1) {
          jsonResponse(response, 200, []);
          return;
        }
        const items =
          phase === 1
            ? [c3Fixture]
            : [c6Fixture, c5Fixture, c4Fixture, c3Fixture];
        jsonResponse(
          response,
          200,
          items.map((fixture) => commitPayload(repository, fixture, false)),
        );
        return;
      }
      const detail = details.get(url.pathname.split("/").at(-1) ?? "");
      if (
        detail !== undefined &&
        url.pathname.startsWith(`/api/repos/${repository}/commits/`)
      ) {
        jsonResponse(response, 200, detail);
        return;
      }
      textResponse(response, 404, "");
    });

    try {
      const rawConfig = config(server, { commits: [repository] });
      const baseline = createHarness({ rawConfig });
      const baselineResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(baseline.context, {}),
      );
      assert.deepEqual(baselineResult.completedScopes, [
        `commits:${repository}`,
      ]);
      assert.deepEqual(baselineResult.initializedScopes, [
        `commits:${repository}`,
      ]);
      assert.equal(baselineResult.archivedCount, 0);
      assert.equal(baseline.submissions.length, 0);
      const baselineState = baseline.getState() as {
        commits: Record<
          string,
          {
            baselineEstablished: boolean;
            resolvedBranch: string;
            headSha: string;
          }
        >;
      };
      const commitStateKey = `${repository}@*`;
      assert.equal(
        baselineState.commits[commitStateKey]?.baselineEstablished,
        true,
      );
      assert.equal(
        baselineState.commits[commitStateKey]?.resolvedBranch,
        "main",
      );
      assert.equal(baselineState.commits[commitStateKey]?.headSha, c3);
      assert.ok(
        server.requests.some(
          (request) =>
            request.path.startsWith(`/api/repos/${repository}/commits?`) &&
            request.path.includes("sha=main") &&
            request.path.includes("per_page=1"),
        ),
      );

      phase = 2;
      const incremental = createHarness({
        rawConfig,
        storedState: baseline.getState(),
      });
      const incrementalResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(incremental.context, {}),
      );
      assert.equal(incrementalResult.archivedCount, 2);
      const items = incremental.submissions.flatMap(
        (submission) => submission.items,
      );
      assert.deepEqual(
        items.map((item) => item.sourceKey.key),
        [`${repository}@${c4}`, `${repository}@${c5}`],
      );

      const first = items[0];
      assert.ok(first);
      assert.equal(first.title, `${repository}@4444444: feat: add streaming`);
      assert.equal(first.sourceKey.namespace, "github:commit");
      assert.equal(first.extensions.recordType, "commit");
      assert.equal(first.extensions.repository, repository);
      assert.equal(first.extensions.owner, "acme");
      assert.equal(first.extensions.repo, "flow");
      assert.equal(first.extensions.branch, "main");
      assert.equal(first.extensions.commitSha, c4);
      assert.equal(first.extensions.htmlUrl, commitHtmlUrl(repository, c4));
      assert.equal(first.extensions.commitMeta?.filesTruncated, true);
      assert.equal(first.extensions.commitMeta?.changedFilesCount, 101);
      assert.equal(first.extensions.commitMeta?.files.length, 100);
      assert.equal(first.capture.completeness, "complete");
      assert.deepEqual(first.sourcePublishedAt, {
        precision: "instant",
        value: "2026-11-02T10:00:00.000Z",
      });
      assert.ok(
        first.body?.markdown?.includes("Adds streaming support with details."),
      );
      assert.ok(
        first.body?.markdown?.includes(
          "| src/file-000.ts | modified | 1 | 0 | 1 |",
        ),
      );
      assert.ok(
        first.body?.markdown?.includes(
          "Showing the first 100 of 101 changed files.",
        ),
      );
      assert.equal(first.body?.markdown?.includes("@@"), false);
      assert.equal(first.body?.text?.includes("@@"), false);

      const second = items[1];
      assert.ok(second);
      assert.equal(
        second.title,
        `${repository}@5555555: Merge pull request #6 from acme/other`,
      );
      assert.ok(
        second.body?.markdown?.includes("Bring independent merge notes"),
      );

      assert.equal(
        server.requests.filter(
          (request) =>
            request.path === `/api/repos/${repository}/commits/${c6}`,
        ).length,
        0,
      );
      const stateAfter = incremental.getState() as {
        commits: Record<string, { headSha: string }>;
      };
      assert.equal(stateAfter.commits[`${repository}@*`]?.headSha, c6);

      phase = 3;
      const secondSync = createHarness({
        rawConfig,
        storedState: incremental.getState(),
      });
      const secondResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(secondSync.context, {}),
      );
      assert.equal(secondResult.archivedCount, 0);
      assert.equal(secondSync.submissions.length, 0);
    } finally {
      await server.close();
    }
  });

  void it("bounds catch-up by maxCommitsPerSync, reports unconfirmed gaps, advances the head, and supports SHA, URL, and branch collect forms", async () => {
    const repository = "acme/limit";
    const shas = {
      f10: "a100000000000000000000000000000000000000",
      f11: "a110000000000000000000000000000000000000",
      f12: "a120000000000000000000000000000000000000",
      f13: "a130000000000000000000000000000000000000",
      f14: "a140000000000000000000000000000000000000",
      d1: "d100000000000000000000000000000000000000",
      d2: "d200000000000000000000000000000000000000",
      d3: "d300000000000000000000000000000000000000",
    };
    const fixtures = new Map<string, CommitFixture>();
    const add = (sha: string, message: string, parents: string[] = []) => {
      fixtures.set(sha, {
        sha,
        message,
        parents,
        authorDate: `2026-11-${String(1 + fixtures.size).padStart(2, "0")}T10:00:00Z`,
      });
    };
    add(shas.f10, "chore: baseline");
    add(shas.f11, "feat: eleven");
    add(shas.f12, "feat: twelve");
    add(shas.f13, "feat: thirteen");
    add(shas.f14, "feat: fourteen");
    add(shas.d1, "feat: dev one", []);
    add(shas.d2, "feat: dev two", [shas.d1]);
    add(shas.d3, "Merge branch 'main' into develop", [shas.d2, shas.d1]);
    let phase: 1 | 2 = 1;
    const server = await startServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === `/api/repos/${repository}`) {
        jsonResponse(response, 200, {
          full_name: repository,
          default_branch: "main",
        });
        return;
      }
      if (url.pathname === `/api/repos/${repository}/commits`) {
        const page = Number(url.searchParams.get("page") ?? "1");
        if (page !== 1) {
          jsonResponse(response, 200, []);
          return;
        }
        const branch = url.searchParams.get("sha");
        const list =
          branch === "dev"
            ? [shas.d3, shas.d2, shas.d1]
            : phase === 1
              ? [shas.f10]
              : [shas.f14, shas.f13, shas.f12, shas.f11, shas.f10];
        jsonResponse(
          response,
          200,
          list.map((sha) => {
            const fixture = fixtures.get(sha)!;
            return commitPayload(repository, fixture, false);
          }),
        );
        return;
      }
      const sha = url.pathname.split("/").at(-1) ?? "";
      const detail = fixtures.get(sha);
      if (
        detail !== undefined &&
        url.pathname.startsWith(`/api/repos/${repository}/commits/`)
      ) {
        jsonResponse(response, 200, commitPayload(repository, detail, true));
        return;
      }
      textResponse(response, 404, "");
    });

    try {
      const rawConfig = config(server, {
        commits: [{ repository, maxCommitsPerSync: 2 }],
      });
      const baseline = createHarness({ rawConfig });
      await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(baseline.context, {}),
      );

      phase = 2;
      const incremental = createHarness({
        rawConfig,
        storedState: baseline.getState(),
      });
      const result = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(incremental.context, {}),
      );
      assert.equal(result.archivedCount, 2);
      assert.equal(result.unconfirmedGaps?.length, 1);
      assert.match(
        result.unconfirmedGaps?.[0]?.message ?? "",
        /maxCommitsPerSync=2/u,
      );
      assert.deepEqual(
        incremental.submissions
          .flatMap((submission) => submission.items)
          .map((item) => item.sourceKey.key),
        [`${repository}@${shas.f13}`, `${repository}@${shas.f14}`],
      );
      const stateAfter = incremental.getState() as {
        commits: Record<string, { headSha: string }>;
      };
      assert.equal(stateAfter.commits[`${repository}@*`]?.headSha, shas.f14);

      const collectHarness = createHarness({
        rawConfig,
        storedState: incremental.getState(),
      });
      const collectResult = await withToken("ghp_token", () =>
        binDefinition.actions.collect.execute(collectHarness.context, {
          commits: {
            targets: [{ repository, branch: "dev", limit: 2 }],
            shas: [{ repository, sha: shas.f11 }],
            urls: [commitHtmlUrl(repository, shas.f13)],
          },
        }),
      );
      assert.equal(collectResult.archivedCount, 4);
      assert.deepEqual(
        collectHarness.submissions
          .flatMap((submission) => submission.items)
          .map((item) => item.sourceKey.key)
          .sort(),
        [
          `${repository}@${shas.f11}`,
          `${repository}@${shas.f13}`,
          `${repository}@${shas.d1}`,
          `${repository}@${shas.d2}`,
        ],
      );
      assert.equal(
        collectHarness.submissions.some((submission) =>
          submission.items.some((item) => item.sourceKey.key.includes(shas.d3)),
        ),
        false,
      );
    } finally {
      await server.close();
    }
  });

  void it("keeps the commit head at the latest contiguous success when a bounded catch-up fails", async () => {
    const repository = "acme/fail-gap";
    const baselineSha = "c100000000000000000000000000000000000000";
    const olderNewSha = "c200000000000000000000000000000000000000";
    const failedSha = "c300000000000000000000000000000000000000";
    const fixtures = new Map<string, CommitFixture>([
      [
        baselineSha,
        {
          sha: baselineSha,
          message: "chore: baseline",
          authorDate: "2026-11-01T10:00:00Z",
        },
      ],
      [
        olderNewSha,
        {
          sha: olderNewSha,
          message: "feat: older new commit",
          parents: [baselineSha],
          authorDate: "2026-11-02T10:00:00Z",
        },
      ],
      [
        failedSha,
        {
          sha: failedSha,
          message: "feat: newer failing commit",
          parents: [olderNewSha],
          authorDate: "2026-11-03T10:00:00Z",
        },
      ],
    ]);
    let phase: 1 | 2 = 1;
    const server = await startServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === `/api/repos/${repository}`) {
        jsonResponse(response, 200, {
          full_name: repository,
          default_branch: "main",
        });
        return;
      }
      if (url.pathname === `/api/repos/${repository}/commits`) {
        const items =
          phase === 1 ? [baselineSha] : [failedSha, olderNewSha, baselineSha];
        jsonResponse(
          response,
          200,
          items.map((sha) =>
            commitPayload(repository, fixtures.get(sha)!, false),
          ),
        );
        return;
      }
      if (url.pathname === `/api/repos/${repository}/commits/${failedSha}`) {
        textResponse(response, 502, "upstream failure");
        return;
      }
      const sha = url.pathname.split("/").at(-1) ?? "";
      const fixture = fixtures.get(sha);
      if (
        fixture !== undefined &&
        url.pathname.startsWith(`/api/repos/${repository}/commits/`)
      ) {
        jsonResponse(response, 200, commitPayload(repository, fixture, true));
        return;
      }
      textResponse(response, 404, "");
    });

    try {
      const rawConfig = config(server, {
        commits: [{ repository, maxCommitsPerSync: 2 }],
      });
      const baseline = createHarness({ rawConfig });
      await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(baseline.context, {}),
      );

      phase = 2;
      const incremental = createHarness({
        rawConfig,
        storedState: baseline.getState(),
      });
      await assert.rejects(
        () =>
          withToken("ghp_token", () =>
            binDefinition.actions.sync.execute(incremental.context, {}),
          ),
        (error: unknown) => {
          assert.ok(isBinActionError(error));
          assert.equal(error.failure.code, "github_collection_incomplete");
          assert.deepEqual(error.completedScopes, []);
          return true;
        },
      );
      assert.deepEqual(
        incremental.submissions
          .flatMap((submission) => submission.items)
          .map((item) => item.sourceKey.key),
        [`${repository}@${olderNewSha}`],
      );
      const state = incremental.getState() as {
        commits: Record<string, { headSha: string | null }>;
      };
      assert.equal(state.commits[`${repository}@*`]?.headSha, olderNewSha);
    } finally {
      await server.close();
    }
  });

  void it("does not report a gap when an empty-branch baseline later scans to genesis", async () => {
    const repository = "acme/empty-base";
    const firstCommit = "b100000000000000000000000000000000000000";
    const fixture: CommitFixture = {
      sha: firstCommit,
      message: "feat: first commit",
      omitHtmlUrl: true,
      authorDate: "2026-11-05T10:00:00Z",
    };
    let phase: 1 | 2 = 1;
    const server = await startServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === `/api/repos/${repository}`) {
        jsonResponse(response, 200, {
          full_name: repository,
          default_branch: "main",
        });
        return;
      }
      if (url.pathname === `/api/repos/${repository}/commits`) {
        if (phase === 1) {
          jsonResponse(response, 409, { message: "Git Repository is empty." });
          return;
        }
        jsonResponse(response, 200, [
          commitPayload(repository, fixture, false),
        ]);
        return;
      }
      if (url.pathname === `/api/repos/${repository}/commits/${firstCommit}`) {
        jsonResponse(response, 200, commitPayload(repository, fixture, true));
        return;
      }
      textResponse(response, 404, "");
    });

    try {
      const rawConfig = config(server, { commits: [repository] });
      const baseline = createHarness({ rawConfig });
      const baselineResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(baseline.context, {}),
      );
      assert.equal(baselineResult.archivedCount, 0);
      assert.equal(baselineResult.unconfirmedGaps, undefined);
      const baselineState = baseline.getState() as {
        commits: Record<string, { headSha: string | null }>;
      };
      assert.equal(baselineState.commits[`${repository}@*`]?.headSha, null);

      phase = 2;
      const incremental = createHarness({
        rawConfig,
        storedState: baseline.getState(),
      });
      const result = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(incremental.context, {}),
      );
      assert.equal(result.archivedCount, 1);
      assert.equal(result.unconfirmedGaps, undefined);
      assert.deepEqual(result.completedScopes, [`commits:${repository}`]);
      assert.equal(
        incremental.submissions[0]?.items[0]?.extensions.htmlUrl,
        `${server.base}/${repository}/commit/${firstCommit}`,
      );
      const state = incremental.getState() as {
        commits: Record<string, { headSha: string | null }>;
      };
      assert.equal(state.commits[`${repository}@*`]?.headSha, firstCommit);
    } finally {
      await server.close();
    }
  });
});

void describe("github documents scope", () => {
  void it("establishes a baseline, ignores display-only changes, archives substantive revisions with raw media, and strips badges without downloads", async () => {
    const repository = "acme/docs";
    const path = "docs/guide.md";
    const baseMarkdown = (text: string, image: string, badge: string) =>
      [
        `# ${text}`,
        "",
        `![architecture](${image})`,
        `![build](${badge})`,
        "",
        "Tracked document body.",
      ].join("\n");
    let markdown = "";
    let blobSha = "";
    let badgeUrl = "";
    const server = await startServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === `/api/repos/${repository}`) {
        jsonResponse(response, 200, {
          full_name: repository,
          default_branch: "main",
        });
        return;
      }
      if (url.pathname === `/api/repos/${repository}/contents/${path}`) {
        jsonResponse(
          response,
          200,
          contentsPayload({
            repository,
            branch: "main",
            path,
            sha: blobSha,
            markdown,
          }),
        );
        return;
      }
      if (
        url.pathname === `/raw/${repository}/main/docs/images/arch.png` ||
        url.pathname === `/raw/${repository}/main/docs/images/arch-v2.png` ||
        url.pathname === `/raw/${repository}/main/docs/images/arch-v3.png`
      ) {
        response.writeHead(200, { "content-type": "image/png" });
        response.end(pngBytes());
        return;
      }
      textResponse(response, 404, "");
    });

    try {
      const rawConfig = config(server, {
        documents: [{ repository, path }],
      });
      badgeUrl = `${server.base}/${repository}/actions/workflows/ci.yml/badge.svg`;

      const baseline = createHarness({ rawConfig });
      markdown = baseMarkdown("Guide", "images/arch.png", badgeUrl);
      blobSha = "blob-0001";
      const baselineResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(baseline.context, {}),
      );
      assert.deepEqual(baselineResult.initializedScopes, [
        `documents:${repository}:${path}`,
      ]);
      assert.equal(baselineResult.archivedCount, 0);
      assert.equal(baseline.submissions.length, 0);
      assert.equal(baseline.uploads.length, 0);
      assert.equal(
        server.requests.filter((request) => request.path.startsWith("/raw/"))
          .length,
        0,
      );

      const unchanged = createHarness({
        rawConfig,
        storedState: baseline.getState(),
      });
      const unchangedResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(unchanged.context, {}),
      );
      assert.equal(unchangedResult.archivedCount, 0);
      assert.equal(unchanged.submissions.length, 0);

      markdown = baseMarkdown(
        "Guide",
        "images/arch.png?raw=true&width=600",
        badgeUrl,
      );
      blobSha = "blob-0002";
      const displayOnly = createHarness({
        rawConfig,
        storedState: unchanged.getState(),
      });
      const displayOnlyResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(displayOnly.context, {}),
      );
      assert.equal(displayOnlyResult.archivedCount, 0);
      assert.equal(displayOnly.submissions.length, 0);
      assert.equal(displayOnly.uploads.length, 0);
      assert.equal(
        server.requests.filter((request) => request.path.startsWith("/raw/"))
          .length,
        0,
      );
      const displayState = displayOnly.getState() as {
        documents: Record<string, { blobSha: string }>;
      };
      assert.equal(
        displayState.documents[`${repository}:*:${path}`]?.blobSha,
        "blob-0002",
      );

      markdown = baseMarkdown("Guide v2", "images/arch-v2.png", badgeUrl);
      blobSha = "blob-0003";
      const revised = createHarness({
        rawConfig,
        storedState: displayOnly.getState(),
      });
      const revisedResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(revised.context, {}),
      );
      assert.equal(revisedResult.archivedCount, 1);
      const item = revised.submissions[0]?.items[0];
      assert.ok(item);
      assert.equal(item.title, `${repository} (${path})`);
      assert.equal(item.sourceKey.namespace, "github:document");
      assert.equal(item.sourceKey.key, `${repository}:main:${path}`);
      assert.equal(item.extensions.recordType, "document");
      assert.equal(item.extensions.repository, repository);
      assert.equal(item.extensions.owner, "acme");
      assert.equal(item.extensions.repo, "docs");
      assert.equal(item.extensions.branch, "main");
      assert.equal(item.extensions.documentPath, path);
      assert.equal(item.extensions.documentMeta?.blobSha, "blob-0003");
      assert.equal(
        item.extensions.htmlUrl,
        `https://github.com/${repository}/blob/main/${path}`,
      );
      assert.equal(item.capture.completeness, "complete");
      assert.equal(item.resources?.length, 1);
      assert.ok(item.body?.markdown?.includes("binny://resource/"));
      assert.equal(
        server.requests.filter(
          (request) =>
            request.path === `/raw/${repository}/main/docs/images/arch-v2.png`,
        ).length,
        1,
      );
      assert.equal(
        server.requests.filter((request) => request.path.includes("badge.svg"))
          .length,
        0,
      );

      blobSha = "blob-0003";
      const second = createHarness({
        rawConfig,
        storedState: revised.getState(),
      });
      const secondResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(second.context, {}),
      );
      assert.equal(secondResult.archivedCount, 0);
      assert.equal(second.submissions.length, 0);

      markdown = baseMarkdown("Guide v2", "images/arch-v3.png", badgeUrl);
      blobSha = "blob-0004";
      const imageRevision = createHarness({
        rawConfig,
        storedState: second.getState(),
      });
      const imageRevisionResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(imageRevision.context, {}),
      );
      assert.equal(imageRevisionResult.archivedCount, 1);
      assert.equal(imageRevision.submissions.length, 1);
      assert.equal(
        server.requests.filter(
          (request) =>
            request.path === `/raw/${repository}/main/docs/images/arch-v3.png`,
        ).length,
        1,
      );
    } finally {
      await server.close();
    }
  });

  void it("falls back to the branch raw URL for oversized documents and supports explicit document collect", async () => {
    const repository = "acme/big";
    const path = "docs/large.md";
    const markdown = "# Large\n\n![logo](images/logo.png)";
    const server = await startServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === `/api/repos/${repository}`) {
        jsonResponse(response, 200, {
          full_name: repository,
          default_branch: "main",
        });
        return;
      }
      if (url.pathname === `/api/repos/${repository}/contents/${path}`) {
        jsonResponse(
          response,
          200,
          contentsPayload({
            repository,
            branch: "main",
            path,
            sha: "blob-large-1",
            inline: false,
            size: 2_000_000,
          }),
        );
        return;
      }
      if (url.pathname === `/raw/${repository}/main/${path}`) {
        textResponse(response, 200, markdown);
        return;
      }
      if (url.pathname === `/raw/${repository}/main/docs/images/logo.png`) {
        response.writeHead(200, { "content-type": "image/png" });
        response.end(pngBytes());
        return;
      }
      textResponse(response, 404, "");
    });

    try {
      const rawConfig = config(server, {
        documents: [{ repository, path }],
      });
      const baseline = createHarness({ rawConfig });
      const baselineResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(baseline.context, {}),
      );
      assert.deepEqual(baselineResult.initializedScopes, [
        `documents:${repository}:${path}`,
      ]);
      assert.equal(baseline.submissions.length, 0);
      assert.ok(
        server.requests.some(
          (request) => request.path === `/raw/${repository}/main/${path}`,
        ),
      );
      assert.equal(
        server.requests.some((request) =>
          request.path.includes("/docs/images/logo.png"),
        ),
        false,
      );

      const collect = createHarness({
        rawConfig,
        storedState: baseline.getState(),
      });
      const collectResult = await withToken("ghp_token", () =>
        binDefinition.actions.collect.execute(collect.context, {
          documents: {
            targets: [{ repository, path }],
          },
        }),
      );
      assert.deepEqual(collectResult.completedScopes, [
        `documents:${repository}:${path}`,
      ]);
      assert.equal(collectResult.archivedCount, 1);
      const item = collect.submissions[0]?.items[0];
      assert.equal(item?.title, `${repository} (${path})`);
      assert.equal(item?.sourceKey.key, `${repository}:main:${path}`);
      assert.equal(item?.resources?.length, 1);
      assert.equal(item?.capture.completeness, "complete");
    } finally {
      await server.close();
    }
  });
});

void describe("github collection closure", () => {
  void it("collects one representative item from every configured scope when collect receives empty parameters", async () => {
    const repository = "acme/all";
    const org = "acmeorg";
    const release = releasePayload({
      repository,
      id: 1,
      tag: "v1.0.0",
      name: null,
      publishedAt: "2026-11-01T10:00:00Z",
    });
    const prerelease = releasePayload({
      repository,
      id: 2,
      tag: "v2.0.0-rc.1",
      prerelease: true,
      publishedAt: "2026-11-20T10:00:00Z",
    });
    const mergeShell = "eeee000000000000000000000000000000000001";
    const normalCommit = "eeee000000000000000000000000000000000002";
    const commitFixtures: readonly CommitFixture[] = [
      {
        sha: mergeShell,
        message: "Merge branch 'feature' into main",
        parents: [
          "eeee000000000000000000000000000000000003",
          "eeee000000000000000000000000000000000004",
        ],
        authorDate: "2026-11-22T10:00:00Z",
      },
      {
        sha: normalCommit,
        message: "feat: representative commit",
        authorDate: "2026-11-21T10:00:00Z",
      },
    ];
    const emptyRepo = repoPayload({
      org,
      name: "empty",
      size: 0,
      defaultBranch: null,
      pushedAt: null,
      createdAt: "2026-11-25T10:00:00Z",
    });
    const readyRepo = repoPayload({
      org,
      name: "ready",
      description: "Ready public repo",
      createdAt: "2026-11-20T10:00:00Z",
    });
    const server = await startServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === `/api/orgs/${org}/repos`) {
        const page = Number(url.searchParams.get("page") ?? "1");
        jsonResponse(
          response,
          200,
          page === 1 ? [emptyRepo] : page === 2 ? [readyRepo] : [],
        );
        return;
      }
      if (url.pathname === `/api/repos/${org}/empty/readme`) {
        textResponse(response, 404, "");
        return;
      }
      if (url.pathname === `/api/repos/${org}/ready/readme`) {
        jsonResponse(response, 200, readmePayload("README.md", "# Ready"));
        return;
      }
      if (url.pathname === `/api/repos/${repository}`) {
        jsonResponse(response, 200, {
          full_name: repository,
          default_branch: "main",
        });
        return;
      }
      if (url.pathname === `/api/repos/${repository}/releases`) {
        const page = Number(url.searchParams.get("page") ?? "1");
        jsonResponse(
          response,
          200,
          page === 1 ? [prerelease] : page === 2 ? [release] : [],
        );
        return;
      }
      if (url.pathname === `/api/repos/${repository}/commits`) {
        const page = Number(url.searchParams.get("page") ?? "1");
        const fixtures =
          page === 1 ? [commitFixtures[0]!] : [commitFixtures[1]!];
        jsonResponse(
          response,
          200,
          page <= 2
            ? fixtures.map((fixture) =>
                commitPayload(repository, fixture, false),
              )
            : [],
        );
        return;
      }
      if (url.pathname === `/api/repos/${repository}/commits/${normalCommit}`) {
        jsonResponse(
          response,
          200,
          commitPayload(repository, commitFixtures[1]!, true),
        );
        return;
      }
      if (url.pathname === `/api/repos/${repository}/contents/README.md`) {
        jsonResponse(
          response,
          200,
          contentsPayload({
            repository,
            branch: "main",
            path: "README.md",
            sha: "blob-readme-1",
            markdown: "# All\n\nSee the guide.",
          }),
        );
        return;
      }
      textResponse(response, 404, "");
    });

    try {
      const harness = createHarness({
        rawConfig: config(server, {
          perPage: 1,
          orgs: [org],
          releases: [repository],
          commits: [repository],
          documents: [{ repository, path: "README.md" }],
        }),
      });
      const result = await withToken("ghp_token", () =>
        binDefinition.actions.collect.execute(harness.context, {}),
      );
      assert.equal(result.archivedCount, 4);
      const items = harness.submissions.flatMap(
        (submission) => submission.items,
      );
      assert.deepEqual(items.map((item) => item.sourceKey.namespace).sort(), [
        "github:commit",
        "github:document",
        "github:release",
        "github:repo",
      ]);
      for (const item of items) {
        assert.ok(item.extensions.recordType.length > 0);
        assert.ok(item.extensions.repository.length > 0);
        assert.equal(
          item.extensions.owner,
          item.extensions.repository.split("/")[0],
        );
        assert.equal(
          item.extensions.repo,
          item.extensions.repository.split("/")[1],
        );
        assert.ok(item.extensions.htmlUrl.startsWith("https://github.com/"));
      }
      const byNamespace = new Map(
        items.map((item) => [item.sourceKey.namespace, item]),
      );
      assert.equal(
        byNamespace.get("github:repo")?.title,
        `${org}/ready: Ready public repo`,
      );
      assert.equal(
        byNamespace.get("github:release")?.title,
        `${repository} v1.0.0`,
      );
      assert.equal(
        byNamespace.get("github:commit")?.title,
        `${repository}@eeee000: feat: representative commit`,
      );
      assert.equal(
        byNamespace.get("github:document")?.title,
        `${repository} (README.md)`,
      );
      assert.deepEqual(result.completedScopes.sort(), [
        `commits:${repository}`,
        `documents:${repository}:README.md`,
        `orgs:${org}`,
        `releases:${repository}`,
      ]);
    } finally {
      await server.close();
    }
  });

  void it("retains partial document captures, retries them on the next sync, and isolates failing targets with github_collection_incomplete", async () => {
    const partialRepository = "acme/notes";
    const partialPath = "docs/notes.md";
    let mediaAvailable = false;
    let partialPhase = 1;
    const partialMarkdown = (hasImage: boolean) =>
      hasImage ? "# Notes\n\n![missing](images/missing.png)" : "# Notes";
    const partialServer = await startServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === `/api/repos/${partialRepository}`) {
        jsonResponse(response, 200, {
          full_name: partialRepository,
          default_branch: "main",
        });
        return;
      }
      if (
        url.pathname ===
        `/api/repos/${partialRepository}/contents/${partialPath}`
      ) {
        jsonResponse(
          response,
          200,
          contentsPayload({
            repository: partialRepository,
            branch: "main",
            path: partialPath,
            sha: partialPhase === 1 ? "blob-notes-1" : "blob-notes-2",
            markdown: partialMarkdown(partialPhase > 1),
          }),
        );
        return;
      }
      if (
        url.pathname ===
        `/raw/${partialRepository}/main/docs/images/missing.png`
      ) {
        if (mediaAvailable) {
          response.writeHead(200, { "content-type": "image/png" });
          response.end(pngBytes());
        } else {
          textResponse(response, 404, "missing");
        }
        return;
      }
      textResponse(response, 404, "");
    });

    const goodRepository = "acme/good";
    const badRepository = "acme/bad";
    const goodCommit = "a000000000000000000000000000000000000001";
    const badCommit = "a000000000000000000000000000000000000002";
    const isolationServer = await startServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (
        url.pathname === `/api/repos/${goodRepository}` ||
        url.pathname === `/api/repos/${badRepository}`
      ) {
        jsonResponse(response, 200, {
          full_name: url.pathname.endsWith(goodRepository)
            ? goodRepository
            : badRepository,
          default_branch: "main",
        });
        return;
      }
      if (
        url.pathname === `/api/repos/${goodRepository}/commits/${goodCommit}`
      ) {
        jsonResponse(
          response,
          200,
          commitPayload(
            goodRepository,
            {
              sha: goodCommit,
              message: "feat: good commit",
              authorDate: "2026-11-01T10:00:00Z",
            },
            true,
          ),
        );
        return;
      }
      if (url.pathname === `/api/repos/${badRepository}/commits/${badCommit}`) {
        textResponse(response, 502, "upstream failure");
        return;
      }
      if (url.pathname === `/api/repos/${goodRepository}/contents/README.md`) {
        jsonResponse(
          response,
          200,
          contentsPayload({
            repository: goodRepository,
            branch: "main",
            path: "README.md",
            sha: "blob-good-1",
            markdown: "# Good",
          }),
        );
        return;
      }
      if (url.pathname === `/api/repos/${badRepository}/contents/missing.md`) {
        textResponse(response, 404, "missing");
        return;
      }
      textResponse(response, 404, "");
    });

    try {
      const partialConfig = config(partialServer, {
        documents: [{ repository: partialRepository, path: partialPath }],
      });
      const baseline = createHarness({ rawConfig: partialConfig });
      await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(baseline.context, {}),
      );

      partialPhase = 2;
      const partial = createHarness({
        rawConfig: partialConfig,
        storedState: baseline.getState(),
      });
      await assert.rejects(
        () =>
          withToken("ghp_token", () =>
            binDefinition.actions.sync.execute(partial.context, {}),
          ),
        (error: unknown) => {
          assert.ok(isBinActionError(error));
          assert.equal(error.failure.code, "github_collection_incomplete");
          assert.deepEqual(error.completedScopes, []);
          assert.match(
            error.failure.impact,
            new RegExp(
              `Affected targets: documents:${partialRepository}:${partialPath}`,
              "u",
            ),
          );
          assert.match(error.failure.message, /missing\.png/u);
          return true;
        },
      );
      assert.equal(partial.submissions.length, 1);
      const partialItem = partial.submissions[0]?.items[0];
      assert.equal(partialItem?.capture.completeness, "partial");
      assert.equal(partialItem?.capture.missing[0]?.path, "media.0");
      const partialState = partial.getState() as {
        documents: Record<string, { completeness: string }>;
      };
      assert.equal(
        partialState.documents[`${partialRepository}:*:${partialPath}`]
          ?.completeness,
        "partial",
      );

      mediaAvailable = true;
      const unchangedPartial = createHarness({
        rawConfig: partialConfig,
        storedState: partial.getState(),
      });
      const unchangedPartialResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(unchangedPartial.context, {}),
      );
      assert.equal(unchangedPartialResult.archivedCount, 0);
      assert.deepEqual(unchangedPartialResult.completedScopes, [
        `documents:${partialRepository}:${partialPath}`,
      ]);
      assert.equal(unchangedPartial.submissions.length, 0);
      const unchangedState = unchangedPartial.getState() as {
        documents: Record<string, { completeness: string }>;
      };
      assert.equal(
        unchangedState.documents[`${partialRepository}:*:${partialPath}`]
          ?.completeness,
        "partial",
      );

      const collected = createHarness({
        rawConfig: partialConfig,
        storedState: unchangedPartial.getState(),
      });
      const collectedResult = await withToken("ghp_token", () =>
        binDefinition.actions.collect.execute(collected.context, {
          documents: {
            targets: [{ repository: partialRepository, path: partialPath }],
          },
        }),
      );
      assert.equal(collectedResult.archivedCount, 1);
      assert.equal(collected.submissions.length, 1);
      assert.equal(
        collected.submissions[0]?.items[0]?.capture.completeness,
        "complete",
      );
      const collectedState = collected.getState() as {
        documents: Record<string, { completeness: string }>;
      };
      assert.equal(
        collectedState.documents[`${partialRepository}:*:${partialPath}`]
          ?.completeness,
        "complete",
      );

      const finalSync = createHarness({
        rawConfig: partialConfig,
        storedState: collected.getState(),
      });
      const finalResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(finalSync.context, {}),
      );
      assert.equal(finalResult.archivedCount, 0);
      assert.equal(finalSync.submissions.length, 0);

      const isolationConfig = config(isolationServer, {
        commits: [goodRepository],
        documents: [{ repository: goodRepository, path: "README.md" }],
      });
      const isolation = createHarness({ rawConfig: isolationConfig });
      await assert.rejects(
        () =>
          withToken("ghp_token", () =>
            binDefinition.actions.collect.execute(isolation.context, {
              commits: {
                shas: [
                  { repository: goodRepository, sha: goodCommit },
                  { repository: badRepository, sha: badCommit },
                ],
              },
              documents: {
                targets: [
                  { repository: goodRepository, path: "README.md" },
                  { repository: badRepository, path: "missing.md" },
                ],
              },
            }),
          ),
        (error: unknown) => {
          assert.ok(isBinActionError(error));
          assert.equal(error.failure.code, "github_collection_incomplete");
          assert.deepEqual([...error.completedScopes].sort(), [
            `commits:${goodRepository}`,
            `documents:${goodRepository}:README.md`,
          ]);
          assert.match(error.failure.message, /acme\/bad/u);
          assert.match(error.failure.message, /missing\.md/u);
          assert.match(
            error.failure.impact,
            /Successful scopes were retained/u,
          );
          assert.match(error.failure.impact, /Affected targets/u);
          return true;
        },
      );
      assert.deepEqual(
        isolation.submissions
          .flatMap((submission) => submission.items)
          .map((item) => item.sourceKey.namespace)
          .sort(),
        ["github:commit", "github:document"],
      );
    } finally {
      await partialServer.close();
      await isolationServer.close();
    }
  });

  void it("checks tracked commit branches and document paths without echoing GITHUB_TOKEN", async () => {
    const token = "ghp_check_secret_token_1234567890";
    const server = await startServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/rate_limit") {
        jsonResponse(response, 200, {
          resources: {
            core: {
              limit: 5000,
              remaining: 4992,
              reset: Math.floor(Date.now() / 1000) + 3600,
            },
          },
        });
        return;
      }
      if (url.pathname === "/api/repos/acme/repo") {
        jsonResponse(response, 200, {
          full_name: "acme/repo",
          default_branch: "main",
        });
        return;
      }
      if (url.pathname === "/api/repos/acme/repo/commits") {
        textResponse(response, 500, `upstream rejected ${token}`);
        return;
      }
      if (url.pathname === "/api/repos/acme/repo/contents/missing.md") {
        textResponse(response, 404, "not found");
        return;
      }
      textResponse(response, 404, "");
    });

    try {
      const harness = createHarness({
        rawConfig: config(server, {
          commits: [{ repository: "acme/repo", branch: "missing" }],
          documents: [{ repository: "acme/repo", path: "missing.md" }],
        }),
      });
      const result = await withToken(token, () =>
        binDefinition.actions.check.execute(harness.context, {}),
      );
      assert.equal(result.availability, "unavailable");
      assert.equal(JSON.stringify(result).includes(token), false);
      assert.ok(
        result.problems.some((problem) => problem.message.includes("HTTP 500")),
      );
      assert.ok(
        result.problems.some((problem) =>
          problem.message.includes("missing.md"),
        ),
      );
      assert.ok(
        server.requests.some(
          (request) =>
            request.path.startsWith("/api/repos/acme/repo/commits") &&
            request.authorization === `Bearer ${token}`,
        ),
      );
    } finally {
      await server.close();
    }
  });
});
