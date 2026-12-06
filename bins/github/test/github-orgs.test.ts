import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  isBinActionError,
  type SourceAccessClient,
} from "@boringparts/binny-sdk";

import { binDefinition } from "../src/index.ts";
import {
  base64,
  createHarness,
  jsonResponse,
  pngBytes,
  startServer,
  textResponse,
} from "./support.ts";

type RepoFixture = {
  readonly repository?: string;
  readonly name: string;
  readonly description?: string | null;
  readonly fork?: boolean;
  readonly archived?: boolean;
  readonly disabled?: boolean;
  readonly size?: number;
  readonly defaultBranch?: string | null;
  readonly createdAt?: string;
  readonly pushedAt?: string | null;
  readonly language?: string | null;
  readonly topics?: readonly string[];
};

function repoPayload(fixture: RepoFixture) {
  const repository = fixture.repository ?? "acme";
  return {
    id: fixture.name.length,
    name: fixture.name,
    full_name: `${repository}/${fixture.name}`,
    owner: { login: repository },
    description: fixture.description ?? null,
    fork: fixture.fork ?? false,
    archived: fixture.archived ?? false,
    disabled: fixture.disabled ?? false,
    size: fixture.size ?? 12,
    stargazers_count: 42,
    forks_count: 3,
    open_issues_count: 1,
    language: fixture.language ?? "TypeScript",
    topics: [...(fixture.topics ?? [])],
    license: { spdx_id: "MIT" },
    homepage: `https://${repository}.example.test/${fixture.name}`,
    default_branch:
      fixture.defaultBranch === undefined ? "main" : fixture.defaultBranch,
    created_at: fixture.createdAt ?? "2026-11-20T10:00:00Z",
    pushed_at:
      fixture.pushedAt === undefined
        ? "2026-11-21T10:00:00Z"
        : fixture.pushedAt,
    updated_at: "2026-11-22T10:00:00Z",
    html_url: `https://github.com/${repository}/${fixture.name}`,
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

void describe("github organization repositories scope", () => {
  void it("establishes a baseline, filters excluded repositories, archives README media and badges safely, and recovers pending empty repositories", async () => {
    let phase: 1 | 2 | 3 = 1;
    const external = await startServer((_request, response) => {
      response.writeHead(200, { "content-type": "image/png" });
      response.end(pngBytes());
    });
    let serverBase = "";

    const readyRepo = repoPayload({
      name: "ready",
      description: "Ready repo",
      topics: ["llm", "runtime"],
    });
    const plainRepo = repoPayload({
      name: "plain",
      description: null,
    });
    const emptyRepo = repoPayload({
      name: "empty",
      description: "Waiting for first commit",
      size: 0,
      defaultBranch: null,
      createdAt: "2026-11-19T10:00:00Z",
      pushedAt: null,
    });
    const newRepo = repoPayload({
      name: "newrepo",
      description: "New public repository",
      createdAt: "2026-11-25T10:00:00Z",
      pushedAt: "2026-11-26T10:00:00Z",
    });
    const newReadme = [
      "# New Repo",
      "",
      "[![CI]({server}/acme/newrepo/actions/workflows/ci.yml/badge.svg)](https://ci.example.test)",
      "![coverage](https://codecov.io/gh/acme/newrepo/branch/main/graph/badge.svg)",
      "![license](https://img.shields.io/badge/license-MIT-blue)",
      "![architecture](docs/new.png)",
      `![external](${external.base}/logo.png)`,
      "",
      "## Usage",
      "",
      "Run the new thing.",
    ].join("\n");

    const server = await startServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/orgs/acme/repos") {
        const page = Number(url.searchParams.get("page") ?? "1");
        if (page !== 1) {
          jsonResponse(response, 200, []);
          return;
        }
        if (phase === 1) {
          jsonResponse(response, 200, [
            readyRepo,
            plainRepo,
            repoPayload({ name: "forked", fork: true }),
            repoPayload({ name: "archived", archived: true }),
            repoPayload({ name: "disabled", disabled: true }),
            repoPayload({ name: "internal-tools", description: "Internal" }),
            emptyRepo,
          ]);
          return;
        }
        jsonResponse(response, 200, [newRepo, readyRepo, plainRepo, emptyRepo]);
        return;
      }
      if (url.pathname === "/api/repos/acme/empty") {
        jsonResponse(
          response,
          200,
          phase === 1
            ? emptyRepo
            : repoPayload({
                name: "empty",
                description: "Now has code",
                size: 3,
                pushedAt: "2026-11-26T10:00:00Z",
              }),
        );
        return;
      }
      if (url.pathname === "/api/repos/acme/ready/readme") {
        jsonResponse(response, 200, readmePayload("README.md", "# Ready"));
        return;
      }
      if (url.pathname === "/api/repos/acme/plain/readme") {
        textResponse(response, 404, "");
        return;
      }
      if (url.pathname === "/api/repos/acme/empty/readme") {
        if (phase === 1) {
          textResponse(response, 404, "");
          return;
        }
        jsonResponse(
          response,
          200,
          readmePayload("README.md", "# Now ready\n\n![arch](docs/arch.png)"),
        );
        return;
      }
      if (url.pathname === "/api/repos/acme/newrepo/readme") {
        jsonResponse(
          response,
          200,
          readmePayload("README.md", newReadme.replace("{server}", serverBase)),
        );
        return;
      }
      if (url.pathname === "/raw/acme/empty/main/docs/arch.png") {
        response.writeHead(200, { "content-type": "image/png" });
        response.end(pngBytes());
        return;
      }
      if (url.pathname === "/raw/acme/newrepo/main/docs/new.png") {
        response.writeHead(200, { "content-type": "image/png" });
        response.end(pngBytes());
        return;
      }
      textResponse(response, 404, "");
    });
    serverBase = server.base;

    try {
      const rawConfig = {
        apiBaseUrl: `${server.base}/api`,
        rawBaseUrl: `${server.base}/raw`,
        webBaseUrl: server.base,
        orgs: [{ org: "acme", excludeRepoPattern: "^internal-" }],
      };

      const admissions: { source: string; groupId: string }[] = [];
      const sourceAccess: SourceAccessClient = {
        async withAdmission(request, operation) {
          admissions.push({
            source: request.source,
            groupId: request.groupId,
          });
          return await operation();
        },
        async observeResponse(_request, response) {
          return {
            status: response.status as 429 | 503,
            observedAtEpochMs: Date.now(),
            outcome: "cooled",
          };
        },
        snapshot() {
          return {
            admittedAttempts: admissions.length,
            waitedMs: 0,
            bySource: {
              site: admissions.filter((entry) => entry.source === "site")
                .length,
              media: admissions.filter((entry) => entry.source === "media")
                .length,
            },
          };
        },
      };
      const baseline = createHarness({ rawConfig, sourceAccess });
      const baselineResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(baseline.context, {}),
      );
      assert.deepEqual(baselineResult.initializedScopes, ["orgs:acme"]);
      assert.equal(baselineResult.archivedCount, 0);
      assert.equal(baseline.submissions.length, 0);
      assert.equal(
        server.requests.filter((request) =>
          request.path.startsWith("/raw/acme/"),
        ).length,
        0,
      );
      assert.equal(
        server.requests.some((request) =>
          request.path.includes("/api/repos/acme/ready/readme"),
        ),
        false,
      );
      assert.equal(
        server.requests.some((request) =>
          request.path.includes("/api/repos/acme/plain/readme"),
        ),
        false,
      );
      // A zero-size repository is probed once during the baseline only to tell
      // an empty repository apart from a tiny code-only one.
      assert.equal(
        server.requests.filter((request) =>
          request.path.includes("/api/repos/acme/empty/readme"),
        ).length,
        1,
      );

      const stateAfterBaseline = baseline.getState() as {
        orgs: Record<
          string,
          {
            archivedRepos: Record<string, { completeness: string }>;
            pendingEmptyRepos: Record<string, unknown>;
            newestCreatedAt: string | null;
          }
        >;
      };
      const orgState = stateAfterBaseline.orgs["acme"];
      assert.deepEqual(Object.keys(orgState?.archivedRepos ?? {}).sort(), [
        "acme/plain",
        "acme/ready",
      ]);
      assert.deepEqual(Object.keys(orgState?.pendingEmptyRepos ?? {}), [
        "acme/empty",
      ]);
      assert.equal(orgState?.newestCreatedAt, "2026-11-20T10:00:00Z");

      const skipped = ["forked", "archived", "disabled", "internal-tools"];
      for (const name of skipped) {
        assert.equal(
          server.requests.some((request) =>
            request.path.includes(`/api/repos/acme/${name}/readme`),
          ),
          false,
          name,
        );
      }
      assert.ok(
        admissions.some(
          (entry) => entry.source === "site" && entry.groupId === "github",
        ),
      );

      phase = 2;
      const incremental = createHarness({
        rawConfig,
        storedState: baseline.getState(),
        sourceAccess,
      });
      const incrementalResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(incremental.context, {}),
      );
      assert.equal(incrementalResult.archivedCount, 2);
      const incrementalItems = incremental.submissions
        .flatMap((submission) => submission.items)
        .toSorted((left, right) =>
          left.sourceKey.key.localeCompare(right.sourceKey.key),
        );
      assert.deepEqual(
        incrementalItems.map((item) => item.sourceKey.key),
        ["acme/empty", "acme/newrepo"],
      );
      const recovered = incrementalItems.find(
        (item) => item.sourceKey.key === "acme/empty",
      );
      assert.ok(recovered);
      assert.equal(recovered.title, "acme/empty: Now has code");
      assert.equal(recovered.resources?.length, 1);
      const newRepository = incrementalItems.find(
        (item) => item.sourceKey.key === "acme/newrepo",
      );
      assert.ok(newRepository);
      assert.equal(newRepository.title, "acme/newrepo: New public repository");
      assert.equal(newRepository.extensions.recordType, "repo");
      assert.equal(newRepository.extensions.repository, "acme/newrepo");
      assert.equal(newRepository.extensions.branch, "main");
      assert.equal(newRepository.capture.completeness, "complete");
      assert.equal(newRepository.resources?.length, 2);
      assert.ok(newRepository.body?.markdown?.includes("| Field | Value |"));
      assert.ok(newRepository.body?.markdown?.includes("binny://resource/"));
      assert.equal(newRepository.body?.markdown?.includes("badge.svg"), false);
      assert.equal(newRepository.body?.markdown?.includes("codecov.io"), false);
      assert.equal(
        server.requests.filter((request) =>
          request.path.includes("/acme/newrepo/actions/workflows/ci.yml"),
        ).length,
        0,
      );
      const rawRequest = server.requests.find(
        (request) => request.path === "/raw/acme/newrepo/main/docs/new.png",
      );
      assert.ok(rawRequest);
      assert.equal(rawRequest.authorization, "Bearer ghp_token");
      assert.equal(external.requests.length, 1);
      assert.equal(external.requests[0]?.authorization, undefined);
      assert.equal(external.requests[0]?.apiVersion, undefined);
      assert.ok(
        admissions.some(
          (entry) => entry.source === "media" && entry.groupId === "github",
        ),
      );
      const stateAfterIncremental = incremental.getState() as {
        orgs: Record<
          string,
          {
            archivedRepos: Record<string, unknown>;
            pendingEmptyRepos: Record<string, unknown>;
            newestCreatedAt: string | null;
          }
        >;
      };
      assert.deepEqual(
        Object.keys(
          stateAfterIncremental.orgs["acme"]?.archivedRepos ?? {},
        ).sort(),
        ["acme/empty", "acme/newrepo", "acme/plain", "acme/ready"],
      );
      assert.deepEqual(
        Object.keys(
          stateAfterIncremental.orgs["acme"]?.pendingEmptyRepos ?? {},
        ),
        [],
      );
      assert.equal(
        stateAfterIncremental.orgs["acme"]?.newestCreatedAt,
        "2026-11-25T10:00:00Z",
      );

      phase = 3;
      const second = createHarness({
        rawConfig,
        storedState: incremental.getState(),
      });
      const secondResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(second.context, {}),
      );
      assert.equal(secondResult.archivedCount, 0);
      assert.equal(second.submissions.length, 0);
    } finally {
      await server.close();
      await external.close();
    }
  });

  void it("falls back to the users repository listing for personal accounts", async () => {
    const project = repoPayload({
      repository: "userlab",
      name: "project",
      description: "Personal project",
    });
    const server = await startServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/orgs/userlab/repos") {
        jsonResponse(response, 404, { message: "Not Found" });
        return;
      }
      if (url.pathname === "/api/users/userlab/repos") {
        jsonResponse(response, 200, [project]);
        return;
      }
      if (url.pathname === "/api/repos/userlab/project/readme") {
        jsonResponse(response, 200, readmePayload("README.md", "# Project"));
        return;
      }
      textResponse(response, 404, "");
    });
    try {
      const harness = createHarness({
        rawConfig: {
          apiBaseUrl: `${server.base}/api`,
          rawBaseUrl: `${server.base}/raw`,
          webBaseUrl: server.base,
          orgs: ["userlab"],
        },
      });
      const result = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(harness.context, {}),
      );
      assert.deepEqual(result.initializedScopes, ["orgs:userlab"]);
      assert.equal(result.archivedCount, 0);
      assert.equal(harness.submissions.length, 0);
      const usersRequest = server.requests.find(
        (request) =>
          request.path.startsWith("/api/users/userlab/repos") &&
          request.path.includes("type=owner"),
      );
      assert.ok(usersRequest);
      const state = harness.getState() as {
        orgs: Record<string, { archivedRepos: Record<string, unknown> }>;
      };
      assert.deepEqual(
        Object.keys(state.orgs["userlab"]?.archivedRepos ?? {}),
        ["userlab/project"],
      );
    } finally {
      await server.close();
    }
  });

  void it("explicitly collects a repository outside the configured discovery list", async () => {
    const extra = repoPayload({
      name: "extra",
      description: "Extra repository",
      createdAt: "2026-10-01T10:00:00Z",
    });
    const server = await startServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/repos/acme/extra") {
        jsonResponse(response, 200, extra);
        return;
      }
      if (url.pathname === "/api/repos/acme/extra/readme") {
        jsonResponse(response, 200, readmePayload("README.md", "# Extra"));
        return;
      }
      textResponse(response, 404, "");
    });
    try {
      const harness = createHarness({
        rawConfig: {
          apiBaseUrl: `${server.base}/api`,
          rawBaseUrl: `${server.base}/raw`,
          webBaseUrl: server.base,
          orgs: ["acme"],
        },
      });
      const result = await withToken("ghp_token", () =>
        binDefinition.actions.collect.execute(harness.context, {
          orgs: { repositories: ["https://github.com/acme/extra"] },
        }),
      );
      assert.deepEqual(result.completedScopes, ["orgs:acme"]);
      assert.equal(result.archivedCount, 1);
      assert.equal(
        harness.submissions[0]?.items[0]?.sourceKey.key,
        "acme/extra",
      );
    } finally {
      await server.close();
    }
  });

  void it("retains partial README media, reports only the affected target, and rejects the scope as completed", async () => {
    let phase: 1 | 2 = 1;
    const project = repoPayload({
      name: "project",
      description: "Media project",
    });
    const server = await startServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/orgs/acme/repos") {
        jsonResponse(response, 200, phase === 1 ? [] : [project]);
        return;
      }
      if (url.pathname === "/api/repos/acme/project/readme") {
        jsonResponse(
          response,
          200,
          readmePayload("README.md", "![missing](docs/missing.png)"),
        );
        return;
      }
      if (url.pathname === "/raw/acme/project/main/docs/missing.png") {
        textResponse(response, 404, "missing");
        return;
      }
      textResponse(response, 404, "");
    });
    try {
      const rawConfig = {
        apiBaseUrl: `${server.base}/api`,
        rawBaseUrl: `${server.base}/raw`,
        webBaseUrl: server.base,
        orgs: ["acme"],
      };
      const baseline = createHarness({ rawConfig });
      const baselineResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(baseline.context, {}),
      );
      assert.deepEqual(baselineResult.initializedScopes, ["orgs:acme"]);
      assert.equal(baselineResult.archivedCount, 0);

      phase = 2;
      const harness = createHarness({
        rawConfig,
        storedState: baseline.getState(),
      });
      await assert.rejects(
        () =>
          withToken("ghp_token", () =>
            binDefinition.actions.sync.execute(harness.context, {}),
          ),
        (error: unknown) => {
          assert.ok(isBinActionError(error));
          assert.equal(error.failure.code, "github_collection_incomplete");
          assert.deepEqual(error.completedScopes, []);
          assert.match(error.failure.impact, /Affected targets: orgs:acme/u);
          assert.match(error.failure.message, /missing\.png/u);
          return true;
        },
      );
      assert.equal(harness.submissions.length, 1);
      const item = harness.submissions[0]?.items[0];
      assert.equal(item?.sourceKey.key, "acme/project");
      assert.equal(item?.capture.completeness, "partial");
      assert.equal(item?.capture.missing[0]?.path, "media.0");
    } finally {
      await server.close();
    }
  });

  void it("records baseline zero-size repositories with commits without archiving them and still archives newly discovered ones", async () => {
    let phase: 1 | 2 | 3 = 1;
    const tinyExisting = repoPayload({
      name: "tiny-existing",
      description: "Existing tiny repository",
      size: 0,
      pushedAt: "2026-11-10T10:00:00Z",
    });
    const baselineRepos = [
      tinyExisting,
      repoPayload({ name: "forks-later", size: 0, pushedAt: null }),
      repoPayload({ name: "archived-later", size: 0, pushedAt: null }),
      repoPayload({ name: "disabled-later", size: 0, pushedAt: null }),
      repoPayload({ name: "old-name", size: 0, pushedAt: null }),
      repoPayload({ name: "seen", description: "Existing repository" }),
    ];
    const codeOnly = repoPayload({
      name: "code-only",
      description: "Tiny code repository",
      size: 0,
      pushedAt: "2026-11-10T10:00:00Z",
    });
    const newEmpty = repoPayload({
      name: "new-empty",
      description: "Large but empty",
      createdAt: "2026-11-22T10:00:00Z",
      pushedAt: "2026-11-22T10:00:00Z",
    });
    const noBranch = repoPayload({
      name: "no-branch",
      description: "No default branch yet",
      defaultBranch: null,
      createdAt: "2026-11-21T10:00:00Z",
      pushedAt: "2026-11-21T10:00:00Z",
    });
    const server = await startServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/orgs/acme/repos") {
        const page = Number(url.searchParams.get("page") ?? "1");
        if (page !== 1) {
          jsonResponse(response, 200, []);
          return;
        }
        if (phase === 1) {
          jsonResponse(response, 200, baselineRepos);
          return;
        }
        if (phase === 2) {
          jsonResponse(response, 200, [codeOnly, newEmpty, noBranch]);
          return;
        }
        jsonResponse(response, 200, []);
        return;
      }
      if (url.pathname === "/api/repos/acme/tiny-existing") {
        jsonResponse(response, 200, tinyExisting);
        return;
      }
      if (url.pathname === "/api/repos/acme/tiny-existing/readme") {
        textResponse(response, 404, "missing");
        return;
      }
      if (url.pathname === "/api/repos/acme/tiny-existing/commits") {
        jsonResponse(response, 200, [
          { sha: "b000000000000000000000000000000000000001" },
        ]);
        return;
      }
      if (url.pathname === "/api/repos/acme/code-only/readme") {
        textResponse(response, 404, "missing");
        return;
      }
      if (url.pathname === "/api/repos/acme/code-only/commits") {
        jsonResponse(response, 200, [
          { sha: "a000000000000000000000000000000000000001" },
        ]);
        return;
      }
      if (url.pathname === "/api/repos/acme/forks-later") {
        jsonResponse(
          response,
          200,
          repoPayload({
            name: "forks-later",
            size: 0,
            pushedAt: null,
            fork: true,
          }),
        );
        return;
      }
      if (url.pathname === "/api/repos/acme/archived-later") {
        jsonResponse(
          response,
          200,
          repoPayload({
            name: "archived-later",
            size: 0,
            pushedAt: null,
            archived: true,
          }),
        );
        return;
      }
      if (url.pathname === "/api/repos/acme/disabled-later") {
        jsonResponse(
          response,
          200,
          repoPayload({
            name: "disabled-later",
            size: 0,
            pushedAt: null,
            disabled: true,
          }),
        );
        return;
      }
      if (url.pathname === "/api/repos/acme/old-name") {
        jsonResponse(
          response,
          200,
          repoPayload({ name: "internal-tools", description: "Renamed" }),
        );
        return;
      }
      if (url.pathname === "/api/repos/acme/new-empty") {
        jsonResponse(
          response,
          200,
          repoPayload({
            name: "new-empty",
            description: "Now has code",
            size: 3,
            createdAt: "2026-11-22T10:00:00Z",
            pushedAt: "2026-11-26T10:00:00Z",
          }),
        );
        return;
      }
      if (url.pathname === "/api/repos/acme/new-empty/readme") {
        if (phase === 3) {
          jsonResponse(
            response,
            200,
            readmePayload("README.md", "# Now ready"),
          );
          return;
        }
        textResponse(response, 404, "missing");
        return;
      }
      if (url.pathname === "/api/repos/acme/new-empty/commits") {
        jsonResponse(response, 409, { message: "Git Repository is empty." });
        return;
      }
      if (url.pathname === "/api/repos/acme/no-branch") {
        jsonResponse(response, 200, noBranch);
        return;
      }
      if (url.pathname === "/api/repos/acme/no-branch/readme") {
        textResponse(response, 404, "missing");
        return;
      }
      textResponse(response, 404, "");
    });

    try {
      const rawConfig = {
        apiBaseUrl: `${server.base}/api`,
        rawBaseUrl: `${server.base}/raw`,
        webBaseUrl: server.base,
        orgs: [{ org: "acme", excludeRepoPattern: "^internal-" }],
      };
      const baseline = createHarness({ rawConfig });
      const baselineResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(baseline.context, {}),
      );
      assert.deepEqual(baselineResult.initializedScopes, ["orgs:acme"]);
      assert.equal(baselineResult.archivedCount, 0);
      assert.equal(baseline.submissions.length, 0);
      // Only zero-size or unpushed repositories need a README/commit probe to
      // separate existing code from a genuinely empty repository.
      for (const name of [
        "tiny-existing",
        "forks-later",
        "archived-later",
        "disabled-later",
        "old-name",
      ]) {
        assert.equal(
          server.requests.filter((request) =>
            request.path.includes(`/api/repos/acme/${name}/readme`),
          ).length,
          1,
          name,
        );
      }
      assert.equal(
        server.requests.some((request) =>
          request.path.includes("/api/repos/acme/seen/readme"),
        ),
        false,
      );
      const baselineState = baseline.getState() as {
        orgs: Record<
          string,
          {
            archivedRepos: Record<string, unknown>;
            pendingEmptyRepos: Record<string, unknown>;
          }
        >;
      };
      assert.deepEqual(
        Object.keys(baselineState.orgs["acme"]?.archivedRepos ?? {}).sort(),
        ["acme/seen", "acme/tiny-existing"],
      );
      assert.deepEqual(
        Object.keys(baselineState.orgs["acme"]?.pendingEmptyRepos ?? {}).sort(),
        [
          "acme/archived-later",
          "acme/disabled-later",
          "acme/forks-later",
          "acme/old-name",
        ],
      );

      // An unchanged sync must not archive a repository that was already part
      // of the baseline just because its size is below one kilobyte.
      const unchanged = createHarness({
        rawConfig,
        storedState: structuredClone(baseline.getState()),
      });
      const unchangedResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(unchanged.context, {}),
      );
      assert.equal(unchangedResult.archivedCount, 0);
      assert.equal(unchanged.submissions.length, 0);

      phase = 2;
      const incremental = createHarness({
        rawConfig,
        storedState: structuredClone(unchanged.getState()),
      });
      const result = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(incremental.context, {}),
      );
      assert.deepEqual(result.completedScopes, ["orgs:acme"]);
      assert.equal(result.archivedCount, 1);
      assert.deepEqual(
        incremental.submissions
          .flatMap((submission) => submission.items)
          .map((item) => item.sourceKey.key),
        ["acme/code-only"],
      );
      const codeOnlyItem = incremental.submissions[0]?.items[0];
      assert.equal(codeOnlyItem?.title, "acme/code-only: Tiny code repository");
      assert.ok(
        codeOnlyItem?.body?.markdown?.includes(
          "| Repository | acme/code-only |",
        ),
      );

      const state = incremental.getState() as {
        orgs: Record<
          string,
          {
            archivedRepos: Record<string, unknown>;
            pendingEmptyRepos: Record<string, unknown>;
            newestCreatedAt: string | null;
          }
        >;
      };
      const orgState = state.orgs["acme"];
      assert.deepEqual(Object.keys(orgState?.pendingEmptyRepos ?? {}).sort(), [
        "acme/new-empty",
        "acme/no-branch",
      ]);
      assert.deepEqual(Object.keys(orgState?.archivedRepos ?? {}).sort(), [
        "acme/code-only",
        "acme/seen",
        "acme/tiny-existing",
      ]);
      assert.equal(orgState?.newestCreatedAt, "2026-11-22T10:00:00Z");
      assert.equal(
        server.requests.some((request) =>
          request.path.includes("/api/repos/acme/no-branch/commits"),
        ),
        false,
      );

      phase = 3;
      const recovered = createHarness({
        rawConfig,
        storedState: structuredClone(incremental.getState()),
      });
      const recoveredResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(recovered.context, {}),
      );
      assert.equal(recoveredResult.archivedCount, 1);
      assert.deepEqual(
        recovered.submissions
          .flatMap((submission) => submission.items)
          .map((item) => item.sourceKey.key),
        ["acme/new-empty"],
      );
      const recoveredState = recovered.getState() as {
        orgs: Record<
          string,
          {
            archivedRepos: Record<string, unknown>;
            pendingEmptyRepos: Record<string, unknown>;
          }
        >;
      };
      assert.deepEqual(
        Object.keys(
          recoveredState.orgs["acme"]?.pendingEmptyRepos ?? {},
        ).sort(),
        ["acme/no-branch"],
      );
      assert.ok(
        recoveredState.orgs["acme"]?.archivedRepos["acme/new-empty"] !==
          undefined,
      );
    } finally {
      await server.close();
    }
  });

  void it("keeps repositories created in the same second as the baseline boundary", async () => {
    let phase: 1 | 2 = 1;
    const createdAt = "2026-11-20T10:00:00Z";
    const anchor = repoPayload({
      name: "anchor",
      description: "Baseline repository",
      createdAt,
    });
    const sameSecondA = repoPayload({
      name: "same-second-a",
      description: "Same second A",
      createdAt,
    });
    const sameSecondB = repoPayload({
      name: "same-second-b",
      description: "Same second B",
      createdAt,
    });
    const server = await startServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/orgs/acme/repos") {
        const page = Number(url.searchParams.get("page") ?? "1");
        if (page !== 1) {
          jsonResponse(response, 200, []);
          return;
        }
        jsonResponse(
          response,
          200,
          phase === 1 ? [anchor] : [sameSecondA, sameSecondB, anchor],
        );
        return;
      }
      if (url.pathname === "/api/repos/acme/same-second-a/readme") {
        jsonResponse(response, 200, readmePayload("README.md", "# A"));
        return;
      }
      if (url.pathname === "/api/repos/acme/same-second-b/readme") {
        jsonResponse(response, 200, readmePayload("README.md", "# B"));
        return;
      }
      textResponse(response, 404, "");
    });

    try {
      const rawConfig = {
        apiBaseUrl: `${server.base}/api`,
        rawBaseUrl: `${server.base}/raw`,
        webBaseUrl: server.base,
        orgs: ["acme"],
      };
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
      assert.deepEqual(
        incremental.submissions
          .flatMap((submission) => submission.items)
          .map((item) => item.sourceKey.key)
          .sort(),
        ["acme/same-second-a", "acme/same-second-b"],
      );
      assert.equal(
        server.requests.some((request) =>
          request.path.includes("/api/repos/acme/anchor/readme"),
        ),
        false,
      );
    } finally {
      await server.close();
    }
  });
});
