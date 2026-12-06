import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
  binManifest,
  isBinActionError,
  type SourceAccessClient,
} from "@boringparts/binny-sdk";

import { binDefinition } from "../src/index.ts";
import {
  base64,
  createHarness,
  jsonResponse,
  startServer,
  textResponse,
} from "./support.ts";

const defaultRepositories = [
  "vllm-project/vllm",
  "sgl-project/sglang",
  "ollama/ollama",
];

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

function createRateLimitHandler(tokenEcho = "") {
  return (
    request: import("node:http").IncomingMessage,
    response: import("node:http").ServerResponse,
  ) => {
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
    if (
      url.pathname.startsWith("/api/repos/") ||
      url.pathname.startsWith("/api/orgs/")
    ) {
      if (tokenEcho.length > 0 && url.pathname.includes("acme/repo")) {
        textResponse(response, 500, `upstream rejected ${tokenEcho}`);
        return;
      }
      jsonResponse(response, 200, { full_name: "acme/repo" });
      return;
    }
    textResponse(response, 404, "");
  };
}

void describe("github bin definition configuration and authentication", () => {
  void it("publishes the github definition and defaults to three release repositories", () => {
    assert.equal(binDefinition.id, "github");
    assert.equal(binDefinition.version, "0.1.0");
    const manifest = binDefinition.actions;
    assert.ok(manifest.check);
    assert.ok(manifest.collect);
    assert.ok(manifest.sync);

    const published = binManifest(binDefinition);
    assert.equal(published.id, "github");
    assert.ok(published.actions.check);
    assert.ok(published.actions.sync);
    assert.ok(published.actions.collect);
    for (const field of [
      "htmlUrl",
      "owner",
      "recordType",
      "repo",
      "repository",
    ]) {
      assert.ok(published.searchSummaryFields?.includes(field), field);
    }
    assert.ok(published.stateSchema);

    const config = binDefinition.configSchema.parse({});
    assert.deepEqual(
      config.releases.map((target) => target.repository),
      defaultRepositories,
    );
    assert.deepEqual(config.orgs, []);
    assert.deepEqual(config.commits, []);
    assert.deepEqual(config.documents, []);
    assert.equal(config.apiBaseUrl, "https://api.github.com");
    assert.equal(config.rawBaseUrl, "https://raw.githubusercontent.com");
    assert.equal(config.webBaseUrl, "https://github.com");
    assert.equal(config.perPage, 30);
    assert.equal(config.maxBackfillPages, 5);
    assert.equal(config.maxRetryAfterMs, 15_000);
    assert.deepEqual(config.sourceAccess.groups.github, {
      sources: ["site", "media"],
      minimumIntervalMs: 250,
      maxConcurrency: 2,
    });
  });

  void it("treats an explicit non-empty scope as excluding the default release targets", () => {
    const orgOnly = binDefinition.configSchema.parse({
      orgs: ["DeepSeek-AI"],
    });
    assert.deepEqual(orgOnly.releases, []);
    assert.deepEqual(orgOnly.commits, []);
    assert.deepEqual(orgOnly.documents, []);
    assert.equal(orgOnly.orgs[0]?.org, "DeepSeek-AI");
    assert.equal(orgOnly.orgs[0]?.excludeRepoPattern, null);

    const releaseWithPrereleases = binDefinition.configSchema.parse({
      releases: [
        "acme/repo",
        {
          repository: "https://github.com/acme/other",
          includePrereleases: true,
        },
      ],
    });
    assert.deepEqual(
      releaseWithPrereleases.releases.map((target) => ({
        repository: target.repository,
        includePrereleases: target.includePrereleases,
      })),
      [
        { repository: "acme/repo", includePrereleases: false },
        { repository: "acme/other", includePrereleases: true },
      ],
    );
  });

  void it("rejects empty release selectors in collect parameters", () => {
    const schema = binDefinition.actions.collect.params;
    assert.throws(() => schema.parse({ releases: {} }));
    assert.throws(() => schema.parse({ releases: { repositories: [] } }));
    assert.throws(() => schema.parse({ releases: { tags: [] } }));
    assert.throws(() => schema.parse({ releases: { urls: [] } }));
    assert.ok(schema.parse({ releases: { repositories: ["acme/repo"] } }));
    assert.ok(schema.parse({}));
  });

  void it("rejects explicit empty scopes, duplicate targets, invalid patterns, and secret fields", () => {
    assert.throws(() => binDefinition.configSchema.parse({ releases: [] }));
    assert.throws(() =>
      binDefinition.configSchema.parse({
        orgs: [],
        releases: [],
        commits: [],
        documents: [],
      }),
    );
    assert.throws(() =>
      binDefinition.configSchema.parse({
        releases: ["acme/repo", "ACME/Repo"],
      }),
    );
    assert.throws(() =>
      binDefinition.configSchema.parse({
        orgs: ["acme", "ACME"],
      }),
    );
    assert.throws(() =>
      binDefinition.configSchema.parse({
        releases: ["acme/repo"],
        commits: [
          { repository: "acme/repo", branch: "main" },
          { repository: "ACME/REPO", branch: "MAIN" },
        ],
      }),
    );
    assert.throws(() =>
      binDefinition.configSchema.parse({
        orgs: [{ org: "acme", excludeRepoPattern: "(" }],
      }),
    );
    assert.throws(() =>
      binDefinition.configSchema.parse({ token: "must-not-be-config" }),
    );
    assert.throws(() =>
      binDefinition.configSchema.parse({
        releases: ["acme/repo"],
        authorization: "must-not-be-config",
      }),
    );
  });

  void it("reads bare, Bearer-prefixed, and token-prefixed GITHUB_TOKEN values and falls back to anonymous access", async () => {
    const server = await startServer(createRateLimitHandler());
    try {
      const cases: readonly {
        readonly env: string | undefined;
        readonly authorization: string | undefined;
        readonly authenticated: boolean;
      }[] = [
        {
          env: "ghp_bare_token",
          authorization: "Bearer ghp_bare_token",
          authenticated: true,
        },
        {
          env: "Bearer ghp_bearer_token",
          authorization: "Bearer ghp_bearer_token",
          authenticated: true,
        },
        {
          env: "token ghp_token_prefix",
          authorization: "token ghp_token_prefix",
          authenticated: true,
        },
        {
          env: undefined,
          authorization: undefined,
          authenticated: false,
        },
        {
          env: "   ",
          authorization: undefined,
          authenticated: false,
        },
      ];

      for (const scenario of cases) {
        const harness = createHarness({
          rawConfig: {
            apiBaseUrl: `${server.base}/api`,
            releases: ["acme/repo"],
          },
        });
        await withToken(scenario.env, async () => {
          const result = await binDefinition.actions.check.execute(
            harness.context,
            {},
          );
          assert.equal(result.authenticated, scenario.authenticated);
          assert.equal(result.availability, "available");
          assert.equal(result.rateLimit?.limit, 5000);
          assert.equal(result.rateLimit?.remaining, 4992);
          const authHeaders = server.requests
            .slice(-2)
            .map((request) => request.authorization);
          assert.deepEqual(authHeaders, [
            scenario.authorization,
            scenario.authorization,
          ]);
          if (scenario.authenticated) {
            assert.match(result.basis, /Authenticated GitHub access/u);
          } else {
            assert.match(result.basis, /Anonymous GitHub access/u);
          }
        });
      }
    } finally {
      await server.close();
    }
  });

  void it("reports authenticated false when GITHUB_TOKEN cannot be used", async () => {
    const invalidToken = "Bearer not a usable token";
    const harness = createHarness({
      rawConfig: { apiBaseUrl: "https://api.github.com" },
    });
    const result = await withToken(invalidToken, () =>
      binDefinition.actions.check.execute(harness.context, {}),
    );
    assert.equal(result.availability, "unavailable");
    assert.equal(result.authenticated, false);
    assert.equal(result.rateLimit, null);
    assert.equal(result.problems[0]?.code, "github_auth_configuration_invalid");
    assert.equal(JSON.stringify(result).includes(invalidToken), false);
  });

  void it("does not send GitHub headers or shared cooldowns to third-party media hosts", async () => {
    const external = await startServer((_request, response) => {
      textResponse(response, 503, "temporarily unavailable", {
        "retry-after": "3600",
      });
    });
    const repositoryWithMedia = "acme/media";
    const plainRepository = "acme/plain";
    const path = "README.md";
    const contents = (
      repository: string,
      markdown: string,
    ): Record<string, unknown> => ({
      type: "file",
      encoding: "base64",
      size: Buffer.byteLength(markdown, "utf8"),
      content: base64(markdown),
      path,
      sha: `blob-${repository.split("/")[1]}`,
      html_url: `https://github.com/${repository}/blob/main/${path}`,
      download_url: null,
    });
    const server = await startServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === `/api/repos/${repositoryWithMedia}`) {
        jsonResponse(response, 200, {
          full_name: repositoryWithMedia,
          default_branch: "main",
        });
        return;
      }
      if (url.pathname === `/api/repos/${plainRepository}`) {
        jsonResponse(response, 200, {
          full_name: plainRepository,
          default_branch: "main",
        });
        return;
      }
      if (
        url.pathname === `/api/repos/${repositoryWithMedia}/contents/${path}`
      ) {
        jsonResponse(
          response,
          200,
          contents(
            repositoryWithMedia,
            `# Media\n\n![logo](${external.base}/logo.png)\n`,
          ),
        );
        return;
      }
      if (url.pathname === `/api/repos/${plainRepository}/contents/${path}`) {
        jsonResponse(response, 200, contents(plainRepository, "# Plain\n"));
        return;
      }
      textResponse(response, 404, "");
    });

    try {
      const admissions: string[] = [];
      const observations: {
        readonly status: number;
        readonly source: string;
      }[] = [];
      const sourceAccess: SourceAccessClient = {
        async withAdmission(request, operation) {
          admissions.push(request.source);
          return await operation();
        },
        async observeResponse(request, response) {
          observations.push({
            status: response.status,
            source: request.source,
          });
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
              site: admissions.filter((source) => source === "site").length,
              media: admissions.filter((source) => source === "media").length,
            },
          };
        },
      };
      const harness = createHarness({
        rawConfig: {
          apiBaseUrl: `${server.base}/api`,
          rawBaseUrl: `${server.base}/raw`,
          webBaseUrl: server.base,
          documents: [
            { repository: repositoryWithMedia, path },
            { repository: plainRepository, path },
          ],
        },
        sourceAccess,
      });
      await assert.rejects(
        () =>
          withToken("ghp_token", () =>
            binDefinition.actions.collect.execute(harness.context, {
              documents: {
                targets: [
                  { repository: repositoryWithMedia, path },
                  { repository: plainRepository, path },
                ],
              },
            }),
          ),
        (error: unknown) => {
          assert.ok(isBinActionError(error));
          assert.match(error.failure.message, /503/u);
          assert.deepEqual(error.completedScopes, [
            `documents:${plainRepository}:${path}`,
          ]);
          return true;
        },
      );

      assert.equal(external.requests.length, 1);
      assert.equal(external.requests[0]?.authorization, undefined);
      assert.equal(external.requests[0]?.apiVersion, undefined);
      assert.deepEqual(observations, []);
      assert.ok(
        server.requests.some((request) =>
          request.path.startsWith(
            `/api/repos/${plainRepository}/contents/${path}`,
          ),
        ),
      );
      const completeness = harness.submissions
        .flatMap((submission) => submission.items)
        .map((item) => item.capture.completeness)
        .sort();
      assert.deepEqual(completeness, ["complete", "partial"]);
    } finally {
      await server.close();
      await external.close();
    }
  });

  void it("reports quota and target failures without echoing GITHUB_TOKEN characters", async () => {
    const token = "ghp_super_secret_token_1234567890";
    const server = await startServer(createRateLimitHandler(token));
    try {
      const harness = createHarness({
        rawConfig: {
          apiBaseUrl: `${server.base}/api`,
          releases: ["acme/repo"],
        },
      });
      const result = await withToken(token, () =>
        binDefinition.actions.check.execute(harness.context, {}),
      );
      const serialized = JSON.stringify(result);
      assert.equal(serialized.includes(token), false);
      assert.equal(result.basis.includes(token), false);
      assert.notEqual(result.availability, "available");
      assert.equal(result.problems.length, 1);
      assert.match(result.problems[0]?.message ?? "", /HTTP 500/u);
      assert.equal(result.problems[0]?.message.includes(token), false);
    } finally {
      await server.close();
    }
  });

  void it("observes shared source cooldowns for Retry-After and exhausted 403 responses", async () => {
    let rateLimitMode: "retry-after" | "exhausted" | "recover" = "retry-after";
    let repoCalls = 0;
    const server = await startServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/rate_limit") {
        jsonResponse(response, 200, {
          resources: { core: { limit: 5000, remaining: 4992, reset: 1 } },
        });
        return;
      }
      if (url.pathname === "/api/repos/acme/repo") {
        repoCalls += 1;
        if (rateLimitMode === "recover" && repoCalls > 1) {
          jsonResponse(response, 200, { full_name: "acme/repo" });
          return;
        }
        if (rateLimitMode === "exhausted") {
          textResponse(response, 403, "rate limit exceeded", {
            "x-ratelimit-remaining": "0",
            "x-ratelimit-reset": String(Math.floor(Date.now() / 1000) + 60),
          });
          return;
        }
        textResponse(response, 429, "too many requests", {
          "retry-after": rateLimitMode === "recover" ? "0" : "30",
        });
        return;
      }
      textResponse(response, 404, "");
    });
    try {
      const admissions: string[] = [];
      const observations: { status: number; source: string }[] = [];
      const sourceAccess: SourceAccessClient = {
        async withAdmission(request, operation) {
          admissions.push(request.source);
          return await operation();
        },
        async observeResponse(request, response) {
          observations.push({
            status: response.status,
            source: request.source,
          });
          return {
            status: response.status as 429 | 503,
            observedAtEpochMs: Date.now(),
            outcome: "cooled",
            cooldownUntilEpochMs: Date.now() + 30_000,
          };
        },
        snapshot() {
          return {
            admittedAttempts: admissions.length,
            waitedMs: 0,
            bySource: { site: admissions.length, media: 0 },
          };
        },
      };
      const config = {
        apiBaseUrl: `${server.base}/api`,
        releases: ["acme/repo"],
        maxRetryAfterMs: 0,
      };

      rateLimitMode = "retry-after";
      const retryAfterHarness = createHarness({
        rawConfig: config,
        sourceAccess,
      });
      const retryAfterResult = await withToken("ghp_token", () =>
        binDefinition.actions.check.execute(retryAfterHarness.context, {}),
      );
      assert.equal(retryAfterResult.availability, "unavailable");
      assert.ok(observations.some((entry) => entry.status === 429));

      rateLimitMode = "exhausted";
      const exhaustedHarness = createHarness({
        rawConfig: config,
        sourceAccess,
      });
      const exhaustedResult = await withToken("ghp_token", () =>
        binDefinition.actions.check.execute(exhaustedHarness.context, {}),
      );
      assert.equal(exhaustedResult.availability, "unavailable");
      assert.ok(observations.some((entry) => entry.status === 429));

      rateLimitMode = "recover";
      repoCalls = 0;
      const recoverHarness = createHarness({
        rawConfig: { ...config, maxRetryAfterMs: 1000 },
        sourceAccess,
      });
      const recoverResult = await withToken("ghp_token", () =>
        binDefinition.actions.check.execute(recoverHarness.context, {}),
      );
      assert.equal(recoverResult.availability, "available");
      assert.equal(repoCalls, 2);
    } finally {
      await server.close();
    }
  });
});
