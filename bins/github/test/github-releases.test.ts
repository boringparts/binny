import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { isBinActionError } from "@boringparts/binny-sdk";

import { binDefinition } from "../src/index.ts";
import {
  createHarness,
  jsonResponse,
  pngBytes,
  startServer,
  textResponse,
  type TestServer,
} from "./support.ts";

type ReleaseFixture = {
  readonly id: number;
  readonly tag: string;
  readonly repository?: string;
  readonly name?: string | null;
  readonly body?: string;
  readonly draft?: boolean;
  readonly prerelease?: boolean;
  readonly publishedAt?: string;
  readonly assets?: readonly {
    readonly id: number;
    readonly name: string;
    readonly label?: string | null;
    readonly contentType?: string | null;
    readonly size?: number;
    readonly downloadCount?: number;
  }[];
};

function releasePayload(fixture: ReleaseFixture) {
  const repository = fixture.repository ?? "acme/repo";
  return {
    id: fixture.id,
    tag_name: fixture.tag,
    name: fixture.name === undefined ? fixture.tag : fixture.name,
    body: fixture.body ?? `Notes for ${fixture.tag}`,
    draft: fixture.draft ?? false,
    prerelease: fixture.prerelease ?? false,
    published_at: fixture.publishedAt ?? "2026-11-10T10:00:00Z",
    created_at: fixture.publishedAt ?? "2026-11-10T10:00:00Z",
    html_url: `https://github.com/${repository}/releases/tag/${fixture.tag}`,
    author: { login: "alice" },
    assets: (fixture.assets ?? []).map((asset) => ({
      id: asset.id,
      name: asset.name,
      label: asset.label ?? null,
      content_type: asset.contentType ?? "application/octet-stream",
      size: asset.size ?? 1024,
      download_count: asset.downloadCount ?? 5,
      browser_download_url: `https://github.com/${repository}/releases/download/${fixture.tag}/${asset.name}`,
    })),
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

function config(server: TestServer, overrides: Record<string, unknown> = {}) {
  return {
    apiBaseUrl: `${server.base}/api`,
    rawBaseUrl: `${server.base}/raw`,
    webBaseUrl: server.base,
    releases: ["acme/repo"],
    ...overrides,
  };
}

void describe("github releases scope", () => {
  void it("establishes a baseline, archives new and revised releases, filters draft/prerelease entries, and stays idempotent", async () => {
    let phase: 1 | 2 | 3 = 1;
    let listCalls = 0;
    const releaseTwo = (body: string, name = "v1.1.0") =>
      releasePayload({
        id: 2,
        tag: "v1.1.0",
        name,
        body,
        publishedAt: "2026-11-10T10:00:00Z",
        assets: [
          {
            id: 21,
            name: "wheel.whl",
            label: null,
            size: 4096,
            downloadCount: 12,
          },
        ],
      });
    const releaseOne = releasePayload({
      id: 1,
      tag: "v1.0.0",
      name: null,
      publishedAt: "2026-11-01T10:00:00Z",
    });
    const releaseFive = releasePayload({
      id: 5,
      tag: "v1.2.0",
      name: "Release v1.2.0",
      body: "## Highlights\n\n- Faster startup",
      publishedAt: "2026-11-20T10:00:00Z",
    });

    const server = await startServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/repos/acme/repo/releases") {
        listCalls += 1;
        const page = Number(url.searchParams.get("page") ?? "1");
        if (page !== 1) {
          jsonResponse(response, 200, []);
          return;
        }
        if (phase === 1) {
          jsonResponse(response, 200, [
            releaseTwo("Original notes"),
            releaseOne,
            releasePayload({ id: 3, tag: "v1.1.0-rc.1", draft: true }),
            releasePayload({
              id: 4,
              tag: "v1.1.0-rc.2",
              prerelease: true,
            }),
          ]);
          return;
        }
        jsonResponse(response, 200, [
          releaseFive,
          releaseTwo(
            "Original notes\n\n![chart](assets/chart.png)",
            "acme/repo v1.1.0: Stability fixes",
          ),
          releasePayload({ id: 3, tag: "v1.1.0-rc.1", draft: true }),
          releasePayload({
            id: 4,
            tag: "v1.1.0-rc.2",
            prerelease: true,
          }),
          releaseOne,
        ]);
        return;
      }
      if (url.pathname === "/api/repos/acme/repo/releases/tags/v1.0.0") {
        jsonResponse(response, 200, releaseOne);
        return;
      }
      if (url.pathname === "/api/repos/acme/repo/releases/tags/v1.2.0") {
        jsonResponse(response, 200, releaseFive);
        return;
      }
      if (url.pathname === "/raw/acme/repo/v1.1.0/assets/chart.png") {
        response.writeHead(200, { "content-type": "image/png" });
        response.end(pngBytes());
        return;
      }
      textResponse(response, 404, "");
    });

    try {
      const rawConfig = config(server);

      const baseline = createHarness({ rawConfig });
      const baselineResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(baseline.context, {}),
      );
      assert.deepEqual(baselineResult.initializedScopes, [
        "releases:acme/repo",
      ]);
      assert.equal(baselineResult.archivedCount, 0);
      assert.equal(baseline.submissions.length, 0);
      const baselineState = baseline.getState() as {
        releases: Record<
          string,
          {
            anchorReleaseId: number | null;
            knownReleases: Record<string, unknown>;
          }
        >;
      };
      assert.equal(baselineState.releases["acme/repo"]?.anchorReleaseId, 1);
      assert.deepEqual(
        Object.keys(
          baselineState.releases["acme/repo"]?.knownReleases ?? {},
        ).sort(),
        ["1", "2"],
      );

      phase = 2;
      const incremental = createHarness({
        rawConfig,
        storedState: baseline.getState(),
      });
      const incrementalResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(incremental.context, {}),
      );
      assert.deepEqual(incrementalResult.completedScopes, [
        "releases:acme/repo",
      ]);
      assert.equal(incrementalResult.archivedCount, 2);
      const submitted = incremental.submissions.flatMap(
        (submission) => submission.items,
      );
      assert.deepEqual(submitted.map((item) => item.sourceKey.key).sort(), [
        "acme/repo#2",
        "acme/repo#5",
      ]);

      const revised = submitted.find(
        (item) => item.sourceKey.key === "acme/repo#2",
      );
      assert.ok(revised);
      assert.equal(revised.title, "acme/repo v1.1.0: Stability fixes");
      assert.equal(revised.sourceKey.namespace, "github:release");
      assert.equal(revised.extensions.recordType, "release");
      assert.equal(revised.extensions.repository, "acme/repo");
      assert.equal(revised.extensions.owner, "acme");
      assert.equal(revised.extensions.repo, "repo");
      assert.equal(revised.extensions.tagName, "v1.1.0");
      assert.equal(revised.extensions.releaseMeta?.assets.length, 1);
      assert.equal(
        revised.extensions.releaseMeta?.assets[0]?.browserDownloadUrl,
        "https://github.com/acme/repo/releases/download/v1.1.0/wheel.whl",
      );
      assert.equal(revised.capture.completeness, "complete");
      assert.equal(revised.resources?.length, 1);
      assert.ok(revised.body?.markdown?.includes("binny://resource/"));
      assert.deepEqual(revised.sourcePublishedAt, {
        precision: "instant",
        value: "2026-11-10T10:00:00.000Z",
      });

      const newRelease = submitted.find(
        (item) => item.sourceKey.key === "acme/repo#5",
      );
      assert.ok(newRelease);
      assert.equal(newRelease.title, "acme/repo v1.2.0");
      assert.equal(newRelease.extensions.prerelease, false);
      const stateAfterIncremental = incremental.getState() as {
        releases: Record<string, { anchorReleaseId: number | null }>;
      };
      // The anchor stays on the oldest eligible release of page one so later
      // syncs can re-read every recent release for revisions.
      assert.equal(
        stateAfterIncremental.releases["acme/repo"]?.anchorReleaseId,
        1,
      );

      assert.equal(
        server.requests.some((request) =>
          request.path.startsWith("/downloads"),
        ),
        false,
      );
      const rawRequests = server.requests.filter(
        (request) => request.path === "/raw/acme/repo/v1.1.0/assets/chart.png",
      );
      assert.equal(rawRequests.length, 1);
      assert.equal(rawRequests[0]?.authorization, "Bearer ghp_token");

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

      const collectByTag = createHarness({
        rawConfig,
        storedState: secondSync.getState(),
      });
      const collectResult = await withToken("ghp_token", () =>
        binDefinition.actions.collect.execute(collectByTag.context, {
          releases: {
            tags: [{ repository: "acme/repo", tag: "v1.0.0" }],
            urls: ["https://github.com/acme/repo/releases/tag/v1.2.0"],
          },
        }),
      );
      assert.deepEqual(collectResult.completedScopes, ["releases:acme/repo"]);
      assert.equal(collectResult.archivedCount, 2);
      assert.deepEqual(
        collectByTag.submissions
          .flatMap((submission) => submission.items)
          .map((item) => item.sourceKey.key)
          .sort(),
        ["acme/repo#1", "acme/repo#5"],
      );

      const collectLatest = createHarness({
        rawConfig,
        storedState: collectByTag.getState(),
      });
      const latestResult = await withToken("ghp_token", () =>
        binDefinition.actions.collect.execute(collectLatest.context, {
          releases: {
            repositories: ["acme/repo"],
            perRepositoryLimit: 1,
          },
        }),
      );
      assert.equal(latestResult.archivedCount, 1);
      assert.equal(
        collectLatest.submissions[0]?.items[0]?.sourceKey.key,
        "acme/repo#5",
      );

      assert.ok(listCalls >= 4);
    } finally {
      await server.close();
    }
  });

  void it("honors per-repository prerelease opt-in and records unconfirmed gaps when the backfill page limit is hit", async () => {
    let betaPhase: 1 | 2 = 1;
    let gapPhase: 1 | 2 | 3 = 1;
    const betaFormal = (id: number, tag: string, publishedAt: string) =>
      releasePayload({ id, tag, repository: "acme/beta", publishedAt });
    const betaPre = (id: number, tag: string, publishedAt: string) =>
      releasePayload({
        id,
        tag,
        repository: "acme/beta",
        prerelease: true,
        publishedAt,
      });
    const gapRelease = (id: number, tag: string, publishedAt: string) =>
      releasePayload({ id, tag, repository: "acme/gap", publishedAt });

    const server = await startServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/repos/acme/beta/releases") {
        if (betaPhase === 1) {
          jsonResponse(response, 200, [
            betaPre(11, "v2.0.0-rc.1", "2026-11-18T10:00:00Z"),
            betaFormal(10, "v1.9.0", "2026-11-10T10:00:00Z"),
          ]);
          return;
        }
        jsonResponse(response, 200, [
          betaPre(12, "v2.0.0-rc.2", "2026-11-22T10:00:00Z"),
          betaPre(11, "v2.0.0-rc.1", "2026-11-18T10:00:00Z"),
          betaFormal(10, "v1.9.0", "2026-11-10T10:00:00Z"),
        ]);
        return;
      }
      if (url.pathname === "/api/repos/acme/gap/releases") {
        const page = Number(url.searchParams.get("page") ?? "1");
        if (page !== 1) {
          jsonResponse(response, 200, []);
          return;
        }
        if (gapPhase === 1) {
          jsonResponse(response, 200, [
            gapRelease(100, "v1.0.0", "2026-11-01T10:00:00Z"),
          ]);
          return;
        }
        jsonResponse(response, 200, [
          gapRelease(103, "v1.3.0", "2026-11-23T10:00:00Z"),
        ]);
        return;
      }
      textResponse(response, 404, "");
    });

    try {
      const betaConfig = config(server, {
        releases: [{ repository: "acme/beta", includePrereleases: true }],
      });
      const betaBaseline = createHarness({ rawConfig: betaConfig });
      const baselineResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(betaBaseline.context, {}),
      );
      assert.deepEqual(baselineResult.initializedScopes, [
        "releases:acme/beta",
      ]);

      betaPhase = 2;
      const betaSync = createHarness({
        rawConfig: betaConfig,
        storedState: betaBaseline.getState(),
      });
      const betaResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(betaSync.context, {}),
      );
      assert.equal(betaResult.archivedCount, 1);
      const betaItem = betaSync.submissions[0]?.items[0];
      assert.equal(betaItem?.extensions.tagName, "v2.0.0-rc.2");
      assert.equal(betaItem?.extensions.prerelease, true);
      assert.equal(betaItem?.title, "acme/beta v2.0.0-rc.2");

      const gapConfig = config(server, {
        releases: ["acme/gap"],
        perPage: 1,
        maxBackfillPages: 1,
      });
      const gapBaseline = createHarness({ rawConfig: gapConfig });
      await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(gapBaseline.context, {}),
      );

      gapPhase = 2;
      const gapSync = createHarness({
        rawConfig: gapConfig,
        storedState: gapBaseline.getState(),
      });
      const gapResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(gapSync.context, {}),
      );
      assert.equal(gapResult.archivedCount, 1);
      assert.equal(gapResult.unconfirmedGaps?.length, 1);
      assert.match(gapResult.unconfirmedGaps?.[0]?.message ?? "", /page 1/u);
      const gapState = gapSync.getState() as {
        releases: Record<string, { anchorReleaseId: number | null }>;
      };
      assert.equal(gapState.releases["acme/gap"]?.anchorReleaseId, 103);

      gapPhase = 3;
      const gapSecond = createHarness({
        rawConfig: gapConfig,
        storedState: gapSync.getState(),
      });
      const gapSecondResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(gapSecond.context, {}),
      );
      assert.equal(gapSecondResult.archivedCount, 0);
      assert.equal(gapSecondResult.unconfirmedGaps, undefined);
      assert.equal(gapSecond.submissions.length, 0);
    } finally {
      await server.close();
    }
  });

  void it("follows the release anchor across multiple pages without declaring a gap", async () => {
    let phase: 1 | 2 = 1;
    const makeRelease = (id: number, tag: string, publishedAt: string) =>
      releasePayload({ id, tag, publishedAt });
    const server = await startServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/api/repos/acme/repo/releases") {
        textResponse(response, 404, "");
        return;
      }
      const page = Number(url.searchParams.get("page") ?? "1");
      if (phase === 1) {
        jsonResponse(
          response,
          200,
          page === 1
            ? [
                makeRelease(4, "v1.4.0", "2026-11-14T10:00:00Z"),
                makeRelease(3, "v1.3.0", "2026-11-13T10:00:00Z"),
              ]
            : [],
        );
        return;
      }
      if (page === 1) {
        jsonResponse(response, 200, [
          makeRelease(6, "v1.6.0", "2026-11-23T10:00:00Z"),
          makeRelease(5, "v1.5.0", "2026-11-22T10:00:00Z"),
        ]);
        return;
      }
      if (page === 2) {
        jsonResponse(response, 200, [
          makeRelease(4, "v1.4.0", "2026-11-14T10:00:00Z"),
          makeRelease(3, "v1.3.0", "2026-11-13T10:00:00Z"),
        ]);
        return;
      }
      jsonResponse(response, 200, []);
    });
    try {
      const rawConfig = config(server, {
        perPage: 2,
        maxBackfillPages: 3,
      });
      const baseline = createHarness({ rawConfig });
      await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(baseline.context, {}),
      );
      const state = baseline.getState() as {
        releases: Record<string, { anchorReleaseId: number | null }>;
      };
      assert.equal(state.releases["acme/repo"]?.anchorReleaseId, 3);

      phase = 2;
      const incremental = createHarness({
        rawConfig,
        storedState: baseline.getState(),
      });
      const result = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(incremental.context, {}),
      );
      assert.equal(result.archivedCount, 2);
      assert.equal(result.unconfirmedGaps, undefined);
      assert.deepEqual(
        incremental.submissions
          .flatMap((submission) => submission.items)
          .map((item) => item.sourceKey.key)
          .sort(),
        ["acme/repo#5", "acme/repo#6"],
      );
      assert.ok(
        server.requests.some((request) => request.path.includes("page=2")),
      );
    } finally {
      await server.close();
    }
  });

  void it("isolates a failed release target while retaining other archived targets", async () => {
    const goodRelease = releasePayload({
      id: 1,
      tag: "v1.0.0",
      repository: "acme/good",
      publishedAt: "2026-11-01T10:00:00Z",
    });
    const server = await startServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/repos/acme/good/releases/tags/v1.0.0") {
        jsonResponse(response, 200, goodRelease);
        return;
      }
      if (url.pathname === "/api/repos/acme/bad/releases/tags/v1.0.0") {
        jsonResponse(response, 404, { message: "Not Found" });
        return;
      }
      textResponse(response, 404, "");
    });
    try {
      const harness = createHarness({
        rawConfig: config(server, {
          releases: ["acme/good", "acme/bad"],
        }),
      });
      await assert.rejects(
        () =>
          withToken("ghp_token", () =>
            binDefinition.actions.collect.execute(harness.context, {
              releases: {
                tags: [
                  { repository: "acme/good", tag: "v1.0.0" },
                  { repository: "acme/bad", tag: "v1.0.0" },
                ],
              },
            }),
          ),
        (error: unknown) => {
          assert.ok(isBinActionError(error));
          assert.equal(error.failure.code, "github_collection_incomplete");
          assert.deepEqual(error.completedScopes, ["releases:acme/good"]);
          assert.match(error.failure.message, /acme\/bad/u);
          return true;
        },
      );
      assert.equal(
        harness.submissions[0]?.items[0]?.sourceKey.key,
        "acme/good#1",
      );
    } finally {
      await server.close();
    }
  });

  void it("retains partial media archives and reports github_collection_incomplete", async () => {
    const first = releasePayload({
      id: 1,
      tag: "v1.0.0",
      publishedAt: "2026-11-01T10:00:00Z",
    });
    const second = releasePayload({
      id: 2,
      tag: "v1.1.0",
      body: "![missing](assets/missing.png)",
      publishedAt: "2026-11-10T10:00:00Z",
    });
    let phase: 1 | 2 = 1;
    const server = await startServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/repos/acme/repo/releases") {
        jsonResponse(response, 200, phase === 1 ? [first] : [second, first]);
        return;
      }
      if (url.pathname === "/raw/acme/repo/v1.1.0/assets/missing.png") {
        textResponse(response, 404, "missing");
        return;
      }
      textResponse(response, 404, "");
    });
    try {
      const rawConfig = config(server);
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
          assert.match(
            error.failure.impact,
            /Affected targets: releases:acme\/repo/u,
          );
          assert.match(error.failure.message, /missing\.png/u);
          return true;
        },
      );
      assert.equal(incremental.submissions.length, 1);
      const item = incremental.submissions[0]?.items[0];
      assert.equal(item?.sourceKey.key, "acme/repo#2");
      assert.equal(item?.capture.completeness, "partial");
      assert.equal(item?.capture.missing[0]?.path, "media.0");
      const state = incremental.getState() as {
        releases: Record<string, { anchorReleaseId: number | null }>;
      };
      assert.equal(state.releases["acme/repo"]?.anchorReleaseId, 1);
    } finally {
      await server.close();
    }
  });

  void it("does not advance a null release anchor when an initial catch-up fails", async () => {
    let phase: 1 | 2 = 1;
    const failed = releasePayload({
      id: 2,
      tag: "v1.1.0",
      body: "![missing](assets/missing.png)",
      publishedAt: "2026-11-10T10:00:00Z",
    });
    const first = releasePayload({
      id: 1,
      tag: "v1.0.0",
      publishedAt: "2026-11-01T10:00:00Z",
    });
    const server = await startServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/api/repos/acme/repo/releases") {
        jsonResponse(response, 200, phase === 1 ? [] : [failed, first]);
        return;
      }
      if (url.pathname === "/raw/acme/repo/v1.1.0/assets/missing.png") {
        textResponse(response, 404, "missing");
        return;
      }
      textResponse(response, 404, "");
    });
    try {
      const rawConfig = config(server);
      const baseline = createHarness({ rawConfig });
      const baselineResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(baseline.context, {}),
      );
      assert.equal(baselineResult.archivedCount, 0);
      const baselineState = baseline.getState() as {
        releases: Record<string, { anchorReleaseId: number | null }>;
      };
      assert.equal(baselineState.releases["acme/repo"]?.anchorReleaseId, null);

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
          assert.match(error.failure.message, /missing\.png/u);
          return true;
        },
      );
      const state = incremental.getState() as {
        releases: Record<string, { anchorReleaseId: number | null }>;
      };
      assert.equal(state.releases["acme/repo"]?.anchorReleaseId, null);
    } finally {
      await server.close();
    }
  });

  void it("keeps the release anchor on eligible page-one entries so a prerelease that turns formal is still archived", async () => {
    let phase: 1 | 2 | 3 = 1;
    const older = releasePayload({
      id: 5,
      tag: "v1.5.0",
      publishedAt: "2026-11-05T10:00:00Z",
    });
    const pendingPrerelease = releasePayload({
      id: 6,
      tag: "v1.6.0-rc.1",
      prerelease: true,
      publishedAt: "2026-11-10T10:00:00Z",
    });
    const formalRelease = releasePayload({
      id: 6,
      tag: "v1.6.0",
      publishedAt: "2026-11-10T10:00:00Z",
    });
    const server = await startServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/api/repos/acme/repo/releases") {
        textResponse(response, 404, "");
        return;
      }
      if (phase === 1) {
        jsonResponse(response, 200, [older]);
        return;
      }
      jsonResponse(
        response,
        200,
        phase === 2 ? [pendingPrerelease, older] : [formalRelease, older],
      );
    });
    try {
      const rawConfig = config(server);
      const baseline = createHarness({ rawConfig });
      const baselineResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(baseline.context, {}),
      );
      assert.deepEqual(baselineResult.initializedScopes, [
        "releases:acme/repo",
      ]);
      assert.equal(baselineResult.archivedCount, 0);
      const baselineState = baseline.getState() as {
        releases: Record<
          string,
          {
            anchorReleaseId: number | null;
            knownReleases: Record<string, unknown>;
          }
        >;
      };
      assert.equal(baselineState.releases["acme/repo"]?.anchorReleaseId, 5);

      phase = 2;
      const prereleaseSync = createHarness({
        rawConfig,
        storedState: baseline.getState(),
      });
      const prereleaseResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(prereleaseSync.context, {}),
      );
      assert.equal(prereleaseResult.archivedCount, 0);
      assert.deepEqual(prereleaseResult.completedScopes, [
        "releases:acme/repo",
      ]);
      assert.equal(prereleaseSync.submissions.length, 0);
      const prereleaseState = prereleaseSync.getState() as {
        releases: Record<
          string,
          {
            anchorReleaseId: number | null;
            knownReleases: Record<string, unknown>;
          }
        >;
      };
      // The filtered prerelease id must never become the anchor, otherwise the
      // release would be skipped forever once GitHub marks it as formal.
      assert.equal(prereleaseState.releases["acme/repo"]?.anchorReleaseId, 5);
      assert.deepEqual(
        Object.keys(prereleaseState.releases["acme/repo"]?.knownReleases ?? {}),
        ["5"],
      );

      phase = 3;
      const formalSync = createHarness({
        rawConfig,
        storedState: prereleaseSync.getState(),
      });
      const formalResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(formalSync.context, {}),
      );
      assert.equal(formalResult.archivedCount, 1);
      assert.deepEqual(
        formalSync.submissions
          .flatMap((submission) => submission.items)
          .map((item) => item.sourceKey.key),
        ["acme/repo#6"],
      );
      const formalState = formalSync.getState() as {
        releases: Record<
          string,
          {
            anchorReleaseId: number | null;
            knownReleases: Record<string, unknown>;
          }
        >;
      };
      assert.equal(formalState.releases["acme/repo"]?.anchorReleaseId, 5);
      assert.deepEqual(
        Object.keys(
          formalState.releases["acme/repo"]?.knownReleases ?? {},
        ).sort((left, right) => Number(left) - Number(right)),
        ["5", "6"],
      );
    } finally {
      await server.close();
    }
  });

  void it("re-reads every page-one release after a quiet sync so a later body revision is archived", async () => {
    let phase: 1 | 2 | 3 = 1;
    const newest = releasePayload({
      id: 10,
      tag: "v1.10.0",
      publishedAt: "2026-11-10T10:00:00Z",
    });
    const older = (body: string) =>
      releasePayload({
        id: 9,
        tag: "v1.9.0",
        body,
        publishedAt: "2026-11-09T10:00:00Z",
      });
    const server = await startServer((request, response) => {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/api/repos/acme/repo/releases") {
        textResponse(response, 404, "");
        return;
      }
      jsonResponse(response, 200, [
        newest,
        older(phase === 3 ? "Revised notes" : "Original notes"),
      ]);
    });
    try {
      const rawConfig = config(server);
      const baseline = createHarness({ rawConfig });
      await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(baseline.context, {}),
      );
      const baselineState = baseline.getState() as {
        releases: Record<
          string,
          {
            anchorReleaseId: number | null;
            knownReleases: Record<string, unknown>;
          }
        >;
      };
      assert.equal(baselineState.releases["acme/repo"]?.anchorReleaseId, 9);

      phase = 2;
      const quiet = createHarness({
        rawConfig,
        storedState: baseline.getState(),
      });
      const quietResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(quiet.context, {}),
      );
      assert.equal(quietResult.archivedCount, 0);
      assert.equal(quiet.submissions.length, 0);
      const quietState = quiet.getState() as {
        releases: Record<string, { anchorReleaseId: number | null }>;
      };
      // An unchanged sync must keep the boundary at the older page-one release
      // rather than jumping to the newest id and hiding later entries.
      assert.equal(quietState.releases["acme/repo"]?.anchorReleaseId, 9);

      phase = 3;
      const revised = createHarness({
        rawConfig,
        storedState: quiet.getState(),
      });
      const revisedResult = await withToken("ghp_token", () =>
        binDefinition.actions.sync.execute(revised.context, {}),
      );
      assert.equal(revisedResult.archivedCount, 1);
      const revisedItems = revised.submissions.flatMap(
        (submission) => submission.items,
      );
      assert.deepEqual(
        revisedItems.map((item) => item.sourceKey.key),
        ["acme/repo#9"],
      );
      assert.ok(revisedItems[0]?.body?.markdown?.includes("Revised notes"));
      const revisedState = revised.getState() as {
        releases: Record<string, { anchorReleaseId: number | null }>;
      };
      assert.equal(revisedState.releases["acme/repo"]?.anchorReleaseId, 9);
    } finally {
      await server.close();
    }
  });
});
