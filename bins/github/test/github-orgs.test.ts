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
    default_branch: fixture.defaultBranch ?? "main",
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
    const readyReadme = [
      "# Ready",
      "",
      "[![CI]({server}/acme/ready/actions/workflows/ci.yml/badge.svg)](https://ci.example.test)",
      "![coverage](https://codecov.io/gh/acme/ready/branch/main/graph/badge.svg)",
      "![license](https://img.shields.io/badge/license-MIT-blue)",
      "![architecture](docs/arch.png)",
      `![external](${external.base}/logo.png)`,
      "",
      "## Usage",
      "",
      "Run the thing.",
    ].join("\n");

    let serverBase = "";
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
        jsonResponse(
          response,
          200,
          readmePayload(
            "README.md",
            readyReadme.replace("{server}", serverBase),
          ),
        );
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
          readmePayload("README.md", "![logo](docs/new.png)"),
        );
        return;
      }
      if (url.pathname === "/raw/acme/ready/main/docs/arch.png") {
        response.writeHead(200, { "content-type": "image/png" });
        response.end(pngBytes());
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
      assert.equal(baselineResult.archivedCount, 2);
      const baselineItems = baseline.submissions
        .flatMap((submission) => submission.items)
        .toSorted((left, right) =>
          left.sourceKey.key.localeCompare(right.sourceKey.key),
        );
      assert.deepEqual(
        baselineItems.map((item) => item.sourceKey.key),
        ["acme/plain", "acme/ready"],
      );
      const ready = baselineItems.find(
        (item) => item.sourceKey.key === "acme/ready",
      );
      assert.ok(ready);
      assert.equal(ready.title, "acme/ready: Ready repo");
      assert.equal(ready.extensions.recordType, "repo");
      assert.equal(ready.extensions.repository, "acme/ready");
      assert.equal(ready.extensions.branch, "main");
      assert.equal(ready.extensions.language, "TypeScript");
      assert.deepEqual(ready.extensions.topics, ["llm", "runtime"]);
      assert.equal(ready.extensions.repoMeta?.stars, 42);
      assert.equal(ready.extensions.repoMeta?.licenseSpdxId, "MIT");
      assert.equal(ready.capture.completeness, "complete");
      assert.equal(ready.resources?.length, 2);
      assert.ok(ready.body?.markdown?.includes("| Field | Value |"));
      assert.ok(ready.body?.markdown?.includes("binny://resource/"));
      assert.equal(ready.body?.markdown?.includes("badge.svg"), false);
      assert.equal(ready.body?.markdown?.includes("codecov.io"), false);

      const plain = baselineItems.find(
        (item) => item.sourceKey.key === "acme/plain",
      );
      assert.ok(plain);
      assert.equal(plain.title, "acme/plain");
      assert.equal(plain.resources, undefined);
      assert.ok(plain.body?.markdown?.includes("| Repository | acme/plain |"));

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
      assert.equal(
        server.requests.filter((request) =>
          request.path.includes(
            "/acme/ready/actions/workflows/ci.yml/badge.svg",
          ),
        ).length,
        0,
      );
      const rawRequest = server.requests.find(
        (request) => request.path === "/raw/acme/ready/main/docs/arch.png",
      );
      assert.ok(rawRequest);
      assert.equal(rawRequest.authorization, "Bearer ghp_token");
      assert.equal(external.requests.length, 1);
      assert.equal(external.requests[0]?.authorization, undefined);
      assert.ok(
        admissions.some(
          (entry) => entry.source === "site" && entry.groupId === "github",
        ),
      );
      assert.ok(
        admissions.some(
          (entry) => entry.source === "media" && entry.groupId === "github",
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
      assert.equal(result.archivedCount, 1);
      const usersRequest = server.requests.find(
        (request) =>
          request.path.startsWith("/api/users/userlab/repos") &&
          request.path.includes("type=owner"),
      );
      assert.ok(usersRequest);
      assert.equal(
        harness.submissions[0]?.items[0]?.sourceKey.key,
        "userlab/project",
      );
      assert.equal(
        harness.submissions[0]?.items[0]?.title,
        "userlab/project: Personal project",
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

  void it("retains partial README media and reports github_collection_incomplete", async () => {
    const project = repoPayload({
      name: "project",
      description: "Media project",
    });
    const server = await startServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/orgs/acme/repos") {
        jsonResponse(response, 200, [project]);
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
      const harness = createHarness({
        rawConfig: {
          apiBaseUrl: `${server.base}/api`,
          rawBaseUrl: `${server.base}/raw`,
          webBaseUrl: server.base,
          orgs: ["acme"],
        },
      });
      await assert.rejects(
        () =>
          withToken("ghp_token", () =>
            binDefinition.actions.sync.execute(harness.context, {}),
          ),
        (error: unknown) => {
          assert.ok(isBinActionError(error));
          assert.equal(error.failure.code, "github_collection_incomplete");
          assert.deepEqual(error.completedScopes, ["orgs:acme"]);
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
});
