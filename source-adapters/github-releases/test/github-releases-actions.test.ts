import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { describe, it } from "node:test";

import {
  createSourceAccessClient,
  createSourceAdapterContext,
  isSourceAdapterActionError,
  sourceAccessConfigSchema,
  type ArchiveSubmissionInput,
  type IncrementalSyncState,
  type SourceAccessClient,
  type SourceAdapterApiClient,
} from "@binny/source-adapter-sdk";
import type { z } from "zod";

import { sourceAdapter } from "../src/index.ts";

type GitHubReleasesSubmission = ArchiveSubmissionInput<
  z.output<typeof sourceAdapter.extensionsSchema>
>;

function renderAtomFeed(input: {
  readonly feedUrl: string;
  readonly title: string;
  readonly entries: readonly {
    readonly id: string;
    readonly title: string;
    readonly updated: string;
    readonly url: string;
    readonly content?: string;
  }[];
}): string {
  const updated = input.entries[0]?.updated ?? "2026-11-20T00:00:00Z";
  const entriesXml = input.entries
    .map(
      (entry) => `  <entry>
    <id>${entry.id}</id>
    <updated>${entry.updated}</updated>
    <link rel="alternate" type="text/html" href="${entry.url}"/>
    <title>${entry.title}</title>
    <content type="html">${entry.content ?? entry.title}</content>
  </entry>`,
    )
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>${input.feedUrl}</id>
  <title>${input.title}</title>
  <updated>${updated}</updated>
${entriesXml}
</feed>`;
}

function createHarness(rawConfig: unknown, storedState?: IncrementalSyncState) {
  let state = storedState;
  const submissions: GitHubReleasesSubmission[] = [];
  const reports: unknown[] = [];
  let commitSeq = 0;
  const config = sourceAdapter.configSchema.parse(rawConfig);
  const controller = new AbortController();
  const mockClient = {
    archives: {
      $post: async ({ json }: { readonly json: GitHubReleasesSubmission }) => {
        submissions.push(json);
        commitSeq += 1;
        return {
          status: 201,
          async json() {
            return {
              commitId: `commit-${commitSeq}`,
              binId: json.binId,
              requestId: json.requestId,
              observedAt: "2026-11-23T12:00:00Z",
              items: json.items.map((item, idx) => ({
                itemId: `item-${commitSeq}-${idx}`,
                revisionId: `rev-${commitSeq}-${idx}`,
                sourceKey: item.sourceKey,
              })),
              relations: [],
            };
          },
        };
      },
    },
    resources: {
      $post: async () => {
        throw new Error("resources.upload should not be called.");
      },
      resolve: {
        $post: async () => {
          throw new Error("resources.resolve should not be called.");
        },
      },
    },
    bins: {
      ":binId": {
        runtime: {
          runs: {
            ":runId": {
              report: {
                $post: async () => ({ status: 200 }),
              },
            },
          },
        },
      },
    },
  } as unknown as SourceAdapterApiClient;

  const context = createSourceAdapterContext(
    mockClient,
    {
      binId: "github-releases",
      identityId: "github-releases-identity",
      runId: randomUUID(),
      referenceTime: "2026-11-23T12:00:00Z",
      sourceAdapterVersion: sourceAdapter.version,
      config,
      signal: controller.signal,
      persistentState: {
        async load() {
          return state;
        },
        async save(next) {
          state = next as IncrementalSyncState;
        },
      },
      async report(data) {
        reports.push(data);
      },
    },
    sourceAdapter.extensionsSchema,
  );
  return {
    context,
    submissions,
    reports,
    getState: () => state,
  };
}

void describe("github-releases source adapter actions", () => {
  void it("checks Atom feeds and Release API endpoints without archiving or writing state", async () => {
    const server: Server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/vllm-project/vllm/releases.atom") {
        res.writeHead(200, { "content-type": "application/atom+xml" });
        res.end(
          renderAtomFeed({
            feedUrl: `http://127.0.0.1${url.pathname}`,
            title: "vLLM Releases",
            entries: [
              {
                id: "tag:github.com,2008:Repository/1/v0.34.0",
                title: "v0.34.0",
                updated: "2026-11-18T00:00:00Z",
                url: "https://github.com/vllm-project/vllm/releases/tag/v0.34.0",
              },
            ],
          }),
        );
        return;
      }
      if (url.pathname === "/api/repos/vllm-project/vllm/releases") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify([
            {
              id: 447739190,
              tag_name: "v0.34.0",
              name: "v0.34.0",
              prerelease: false,
              draft: false,
              published_at: "2026-11-16T23:22:00Z",
              html_url:
                "https://github.com/vllm-project/vllm/releases/tag/v0.34.0",
              body: "Release notes",
              assets: [],
            },
          ]),
        );
        return;
      }
      if (url.pathname === "/sgl-project/sglang/releases.atom") {
        res.writeHead(503);
        res.end("Service Unavailable");
        return;
      }
      if (url.pathname === "/api/repos/sgl-project/sglang/releases") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify([]));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    if (addr === null || typeof addr === "string") {
      throw new Error("Expected TCP address.");
    }
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const okHarness = createHarness({
        apiBaseUrl: `${base}/api`,
        repositories: [
          {
            repository: "vllm-project/vllm",
            atomUrl: `${base}/vllm-project/vllm/releases.atom`,
          },
        ],
      });
      const okResult = await sourceAdapter.actions.check.execute(
        okHarness.context,
        {},
      );
      assert.equal(okResult.availability, "available");
      assert.deepEqual(okResult.scope, ["vllm-project/vllm"]);
      assert.equal(okResult.problems.length, 0);
      assert.equal(okHarness.getState(), undefined);

      const failHarness = createHarness({
        apiBaseUrl: `${base}/api`,
        repositories: [
          {
            repository: "vllm-project/vllm",
            atomUrl: `${base}/vllm-project/vllm/releases.atom`,
          },
          {
            repository: "sgl-project/sglang",
            atomUrl: `${base}/sgl-project/sglang/releases.atom`,
          },
        ],
      });
      const partialResult = await sourceAdapter.actions.check.execute(
        failHarness.context,
        {},
      );
      assert.notEqual(partialResult.availability, "available");
      assert.equal(partialResult.problems.length, 1);
      assert.ok(
        partialResult.problems[0]?.message.includes("sgl-project/sglang"),
      );
    } finally {
      server.close();
    }
  });

  void it("establishes baseline on initial sync, archives new and updated releases on subsequent sync, and honors 304", async () => {
    let phase: 1 | 2 | 3 = 1;
    let apiCalls = 0;

    const server: Server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if (url.pathname === "/vllm-project/vllm/releases.atom") {
        const etag = phase === 1 ? '"vllm-1"' : '"vllm-2"';
        if (phase === 3 && req.headers["if-none-match"] === etag) {
          res.writeHead(304, { etag });
          res.end();
          return;
        }
        const entries =
          phase === 1
            ? [
                {
                  id: "tag:github.com,2008:Repository/1/v0.34.0",
                  title: "v0.34.0",
                  updated: "2026-11-16T23:22:00Z",
                  url: "https://github.com/vllm-project/vllm/releases/tag/v0.34.0",
                  content: "Initial notes",
                },
              ]
            : [
                {
                  id: "tag:github.com,2008:Repository/1/v0.34.1",
                  title: "v0.34.1",
                  updated: "2026-11-19T10:00:00Z",
                  url: "https://github.com/vllm-project/vllm/releases/tag/v0.34.1",
                  content: "Link only patch",
                },
                {
                  id: "tag:github.com,2008:Repository/1/v0.34.0",
                  title: "v0.34.0",
                  updated: "2026-11-18T14:00:00Z",
                  url: "https://github.com/vllm-project/vllm/releases/tag/v0.34.0",
                  content: "Updated notes with contributors",
                },
              ];
        res.writeHead(200, { "content-type": "application/atom+xml", etag });
        res.end(
          renderAtomFeed({
            feedUrl: `http://127.0.0.1${url.pathname}`,
            title: "vLLM Releases",
            entries,
          }),
        );
        return;
      }

      if (url.pathname === "/sgl-project/sglang/releases.atom") {
        const etag = phase === 1 ? '"sgl-1"' : '"sgl-2"';
        if (phase === 3 && req.headers["if-none-match"] === etag) {
          res.writeHead(304, { etag });
          res.end();
          return;
        }
        const entries =
          phase === 1
            ? [
                {
                  id: "tag:github.com,2008:Repository/2/v0.5.22",
                  title: "v0.5.22",
                  updated: "2026-11-01T00:00:00Z",
                  url: "https://github.com/sgl-project/sglang/releases/tag/v0.5.22",
                },
              ]
            : [
                {
                  id: "tag:github.com,2008:Repository/2/v0.5.23",
                  title: "v0.5.23",
                  updated: "2026-11-02T22:14:10Z",
                  url: "https://github.com/sgl-project/sglang/releases/tag/v0.5.23",
                },
                {
                  id: "tag:github.com,2008:Repository/2/v0.5.22-empty",
                  title: "v0.5.22-empty",
                  updated: "2026-11-01T12:00:00Z",
                  url: "https://github.com/sgl-project/sglang/releases/tag/v0.5.22-empty",
                },
                {
                  id: "tag:github.com,2008:Repository/2/v0.5.22",
                  title: "v0.5.22",
                  updated: "2026-11-01T00:00:00Z",
                  url: "https://github.com/sgl-project/sglang/releases/tag/v0.5.22",
                },
              ];
        res.writeHead(200, { "content-type": "application/atom+xml", etag });
        res.end(
          renderAtomFeed({
            feedUrl: `http://127.0.0.1${url.pathname}`,
            title: "SGLang Releases",
            entries,
          }),
        );
        return;
      }

      if (url.pathname.startsWith("/api/")) {
        apiCalls += 1;
      }

      if (
        url.pathname === "/api/repos/vllm-project/vllm/releases/tags/v0.34.0"
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: 447739190,
            tag_name: "v0.34.0",
            name: "v0.34.0",
            prerelease: false,
            draft: false,
            published_at: "2026-11-16T23:22:00Z",
            html_url:
              "https://github.com/vllm-project/vllm/releases/tag/v0.34.0",
            body: "## Highlights\n\nSummary.\n\n## New Contributors\n* @alice made their first contribution in #1234",
            assets: [
              {
                id: 11,
                name: "vllm-0.34.0.whl",
                label: null,
                content_type: "application/octet-stream",
                size: 2048,
                state: "uploaded",
                download_count: 5,
                browser_download_url:
                  "https://github.com/vllm-project/vllm/releases/download/v0.34.0/vllm-0.34.0.whl",
              },
            ],
          }),
        );
        return;
      }

      if (
        url.pathname === "/api/repos/vllm-project/vllm/releases/tags/v0.34.1"
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: 447739999,
            tag_name: "v0.34.1",
            name: "v0.34.1",
            prerelease: true,
            draft: false,
            published_at: "2026-11-19T10:00:00Z",
            html_url:
              "https://github.com/vllm-project/vllm/releases/tag/v0.34.1",
            body: "https://github.com/vllm-project/vllm/compare/v0.34.0...v0.34.1",
            assets: [],
          }),
        );
        return;
      }

      if (
        url.pathname === "/api/repos/sgl-project/sglang/releases/tags/v0.5.23"
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: 432026534,
            tag_name: "v0.5.23",
            name: "Release v0.5.23",
            prerelease: false,
            draft: false,
            published_at: "2026-11-02T22:14:10Z",
            html_url:
              "https://github.com/sgl-project/sglang/releases/tag/v0.5.23",
            body: "## Model Support\n\n| Model | Backend |\n| --- | --- |\n| Qwen3 | FlashInfer |",
            assets: [],
          }),
        );
        return;
      }

      if (
        url.pathname ===
        "/api/repos/sgl-project/sglang/releases/tags/v0.5.22-empty"
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: 432026000,
            tag_name: "v0.5.22-empty",
            name: null,
            prerelease: false,
            draft: false,
            published_at: "2026-11-01T12:00:00Z",
            html_url:
              "https://github.com/sgl-project/sglang/releases/tag/v0.5.22-empty",
            body: "",
            assets: [],
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    if (addr === null || typeof addr === "string") {
      throw new Error("Expected TCP address.");
    }
    const base = `http://127.0.0.1:${addr.port}`;
    const rawConfig = {
      apiBaseUrl: `${base}/api`,
      repositories: [
        {
          repository: "vllm-project/vllm",
          atomUrl: `${base}/vllm-project/vllm/releases.atom`,
        },
        {
          repository: "sgl-project/sglang",
          atomUrl: `${base}/sgl-project/sglang/releases.atom`,
        },
      ],
    };

    try {
      // Phase 1: baseline sync archives 0 items and makes 0 Release API requests.
      const run1 = createHarness(rawConfig);
      const out1 = await sourceAdapter.actions.sync.execute(run1.context, {});
      assert.deepEqual(out1.initializedScopes, [
        "vllm-project/vllm",
        "sgl-project/sglang",
      ]);
      assert.equal(out1.archivedCount, 0);
      assert.equal(run1.submissions.length, 0);
      assert.equal(apiCalls, 0);

      // Phase 2: updated Atom entry (v0.34.0) + new releases (v0.34.1 link-only, v0.5.23 table, v0.5.22-empty).
      phase = 2;
      const run2 = createHarness(rawConfig, run1.getState());
      const out2 = await sourceAdapter.actions.sync.execute(run2.context, {});
      assert.deepEqual(out2.completedScopes, [
        "vllm-project/vllm",
        "sgl-project/sglang",
      ]);
      assert.equal(out2.archivedCount, 4);

      const submittedItems = run2.submissions.flatMap((sub) => sub.items);
      assert.equal(submittedItems.length, 4);

      const vllmUpdated = submittedItems.find(
        (item) => item.sourceKey.key === "vllm-project/vllm#447739190",
      );
      assert.ok(vllmUpdated);
      assert.equal(vllmUpdated.sourceKey.namespace, "github-releases");
      assert.deepEqual(vllmUpdated.sourcePublishedAt, {
        precision: "instant",
        value: "2026-11-16T23:22:00Z",
      });
      assert.deepEqual(vllmUpdated.sourceModifiedAt, {
        precision: "instant",
        value: "2026-11-18T14:00:00Z",
      });
      assert.equal(
        vllmUpdated.extensions.atomUpdatedAt,
        "2026-11-18T14:00:00Z",
      );
      assert.equal(vllmUpdated.extensions.assetCount, 1);
      assert.ok(
        vllmUpdated.body?.markdown?.endsWith(
          "* @alice made their first contribution in #1234",
        ),
      );

      const vllmLinkOnly = submittedItems.find(
        (item) => item.sourceKey.key === "vllm-project/vllm#447739999",
      );
      assert.ok(vllmLinkOnly);
      assert.equal(vllmLinkOnly.extensions.prerelease, true);
      assert.equal(
        vllmLinkOnly.body?.markdown,
        "https://github.com/vllm-project/vllm/compare/v0.34.0...v0.34.1",
      );

      const sglangTable = submittedItems.find(
        (item) => item.sourceKey.key === "sgl-project/sglang#432026534",
      );
      assert.ok(sglangTable);
      assert.ok(sglangTable.body?.markdown?.includes("| Model | Backend |"));

      const sglangEmpty = submittedItems.find(
        (item) => item.sourceKey.key === "sgl-project/sglang#432026000",
      );
      assert.ok(sglangEmpty);
      assert.equal(sglangEmpty.title, "v0.5.22-empty");
      assert.equal(sglangEmpty.body?.markdown, "");
      assert.equal(sglangEmpty.capture.completeness, "complete");

      // Phase 3: 304 Not Modified skips API requests completely.
      phase = 3;
      const callsBefore304 = apiCalls;
      const run3 = createHarness(rawConfig, run2.getState());
      const out3 = await sourceAdapter.actions.sync.execute(run3.context, {});
      assert.equal(out3.archivedCount, 0);
      assert.deepEqual(out3.completedScopes, [
        "vllm-project/vllm",
        "sgl-project/sglang",
      ]);
      assert.equal(apiCalls, callsBefore304);
    } finally {
      server.close();
    }
  });

  void it("explicitly collects historical releases by repository, tag, and release URL", async () => {
    let vllmNotesVersion: 1 | 2 = 1;

    const server: Server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if (url.pathname === "/vllm-project/vllm/releases.atom") {
        res.writeHead(200, { "content-type": "application/atom+xml" });
        res.end(
          renderAtomFeed({
            feedUrl: `http://127.0.0.1${url.pathname}`,
            title: "vLLM Releases",
            entries: [
              {
                id: "tag:github.com,2008:Repository/1/v0.34.0",
                title: "v0.34.0",
                updated: "2026-11-18T14:00:00Z",
                url: "https://github.com/vllm-project/vllm/releases/tag/v0.34.0",
              },
            ],
          }),
        );
        return;
      }

      if (url.pathname === "/ollama/ollama/releases.atom") {
        res.writeHead(200, { "content-type": "application/atom+xml" });
        res.end(
          renderAtomFeed({
            feedUrl: `http://127.0.0.1${url.pathname}`,
            title: "Ollama Releases",
            entries: [],
          }),
        );
        return;
      }

      if (
        url.pathname === "/api/repos/vllm-project/vllm/releases/tags/v0.34.0"
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: 447739190,
            tag_name: "v0.34.0",
            name: "v0.34.0",
            prerelease: false,
            draft: false,
            published_at: "2026-11-16T23:22:00Z",
            html_url:
              "https://github.com/vllm-project/vllm/releases/tag/v0.34.0",
            body:
              vllmNotesVersion === 1
                ? "## Highlights\nVersion 1 notes"
                : "## Highlights\nVersion 2 notes",
            assets: [],
          }),
        );
        return;
      }

      if (url.pathname === "/api/repos/ollama/ollama/releases/tags/v0.40.17") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: 440983764,
            tag_name: "v0.40.17",
            name: "v0.40.17",
            prerelease: false,
            draft: false,
            published_at: "2026-11-10T22:25:00Z",
            html_url: "https://github.com/ollama/ollama/releases/tag/v0.40.17",
            body: "Historical Ollama release notes",
            assets: [],
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    if (addr === null || typeof addr === "string") {
      throw new Error("Expected TCP address.");
    }
    const base = `http://127.0.0.1:${addr.port}`;
    const rawConfig = {
      apiBaseUrl: `${base}/api`,
      repositories: [
        {
          repository: "vllm-project/vllm",
          atomUrl: `${base}/vllm-project/vllm/releases.atom`,
        },
        {
          repository: "ollama/ollama",
          atomUrl: `${base}/ollama/ollama/releases.atom`,
        },
      ],
    };

    try {
      // Collect by repository + tag (picks up Atom updated timestamp too).
      const run1 = createHarness(rawConfig);
      const out1 = await sourceAdapter.actions.collect.execute(run1.context, {
        repositories: ["vllm-project/vllm"],
        tags: ["v0.34.0"],
      });
      assert.deepEqual(out1.completedScopes, ["vllm-project/vllm"]);
      assert.equal(out1.archivedCount, 1);
      const item1 = run1.submissions[0]?.items[0];
      assert.equal(item1?.body?.markdown, "## Highlights\nVersion 1 notes");
      assert.equal(item1?.extensions.atomUpdatedAt, "2026-11-18T14:00:00Z");

      // Collect modified release notes again -> submits updated body while prior version remains immutable in archive.
      vllmNotesVersion = 2;
      const run2 = createHarness(rawConfig, run1.getState());
      const out2 = await sourceAdapter.actions.collect.execute(run2.context, {
        urls: ["https://github.com/vllm-project/vllm/releases/tag/v0.34.0"],
      });
      assert.equal(out2.archivedCount, 1);
      assert.equal(
        run2.submissions[0]?.items[0]?.body?.markdown,
        "## Highlights\nVersion 2 notes",
      );

      // Collect historical release not present in Atom feed by URL.
      const run3 = createHarness(rawConfig, run2.getState());
      const out3 = await sourceAdapter.actions.collect.execute(run3.context, {
        urls: ["https://github.com/ollama/ollama/releases/tag/v0.40.17"],
      });
      assert.deepEqual(out3.completedScopes, ["ollama/ollama"]);
      assert.equal(out3.archivedCount, 1);
      const ollamaItem = run3.submissions[0]?.items[0];
      assert.equal(ollamaItem?.sourceKey.key, "ollama/ollama#440983764");
      assert.equal(ollamaItem?.extensions.atomUpdatedAt, null);
      assert.equal(ollamaItem?.extensions.discoverySource, "explicit-collect");
    } finally {
      server.close();
    }
  });

  void it("paginates official releases list when Atom window overflows and reports unconfirmed gaps when page limit is hit", async () => {
    let phase: 1 | 2 = 1;

    const makeRelease = (num: number, tag: string, publishedAt: string) => ({
      id: 1000 + num,
      tag_name: tag,
      name: tag,
      prerelease: false,
      draft: false,
      published_at: publishedAt,
      html_url: `https://github.com/vllm-project/vllm/releases/tag/${tag}`,
      body: `Notes for ${tag}`,
      assets: [],
    });

    const allReleases = [
      makeRelease(4, "v1.3.0", "2026-11-23T10:00:00Z"),
      makeRelease(3, "v1.2.0", "2026-11-22T10:00:00Z"),
      makeRelease(2, "v1.1.0", "2026-11-21T10:00:00Z"),
      makeRelease(1, "v1.0.0", "2026-11-20T10:00:00Z"),
    ];

    const server: Server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/vllm-project/vllm/releases.atom") {
        const entries =
          phase === 1
            ? [
                {
                  id: "tag:github.com,2008:Repository/1/v1.0.0",
                  title: "v1.0.0",
                  updated: "2026-11-20T10:00:00Z",
                  url: "https://github.com/vllm-project/vllm/releases/tag/v1.0.0",
                },
              ]
            : [
                {
                  id: "tag:github.com,2008:Repository/1/v1.3.0",
                  title: "v1.3.0",
                  updated: "2026-11-23T10:00:00Z",
                  url: "https://github.com/vllm-project/vllm/releases/tag/v1.3.0",
                },
                {
                  id: "tag:github.com,2008:Repository/1/v1.2.0",
                  title: "v1.2.0",
                  updated: "2026-11-22T10:00:00Z",
                  url: "https://github.com/vllm-project/vllm/releases/tag/v1.2.0",
                },
              ];
        res.writeHead(200, { "content-type": "application/atom+xml" });
        res.end(
          renderAtomFeed({
            feedUrl: `http://127.0.0.1${url.pathname}`,
            title: "vLLM Releases",
            entries,
          }),
        );
        return;
      }

      if (url.pathname === "/api/repos/vllm-project/vllm/releases") {
        const page = Number(url.searchParams.get("page") ?? "1");
        const perPage = Number(url.searchParams.get("per_page") ?? "2");
        const slice = allReleases.slice((page - 1) * perPage, page * perPage);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(slice));
        return;
      }

      const tagPrefix = "/api/repos/vllm-project/vllm/releases/tags/";
      if (url.pathname.startsWith(tagPrefix)) {
        const tag = decodeURIComponent(url.pathname.slice(tagPrefix.length));
        const match = allReleases.find((entry) => entry.tag_name === tag);
        if (match !== undefined) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify(match));
          return;
        }
      }

      res.writeHead(404);
      res.end();
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    if (addr === null || typeof addr === "string") {
      throw new Error("Expected TCP address.");
    }
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      // Sub-case A: maxBackfillPages = 3 finds v1.0.0 on page 2 and recovers v1.1.0.
      const configWithBackfill = {
        apiBaseUrl: `${base}/api`,
        perPage: 2,
        maxBackfillPages: 3,
        repositories: [
          {
            repository: "vllm-project/vllm",
            atomUrl: `${base}/vllm-project/vllm/releases.atom`,
          },
        ],
      };

      phase = 1;
      const baseRun = createHarness(configWithBackfill);
      await sourceAdapter.actions.sync.execute(baseRun.context, {});

      phase = 2;
      const backfillRun = createHarness(configWithBackfill, baseRun.getState());
      const backfillOut = await sourceAdapter.actions.sync.execute(
        backfillRun.context,
        {},
      );
      assert.deepEqual(backfillOut.completedScopes, ["vllm-project/vllm"]);
      assert.equal(backfillOut.archivedCount, 3);
      const archivedTags = backfillRun.submissions
        .flatMap((s) => s.items)
        .map((item) => item.extensions.tagName);
      assert.deepEqual(archivedTags.sort(), ["v1.1.0", "v1.2.0", "v1.3.0"]);
      const backfilledV110 = backfillRun.submissions
        .flatMap((s) => s.items)
        .find((item) => item.extensions.tagName === "v1.1.0");
      assert.equal(
        backfilledV110?.extensions.discoverySource,
        "api-pagination",
      );

      // Sub-case B: maxBackfillPages = 1 stops at page 1 without reaching v1.0.0 and surfaces unconfirmed gap.
      const limitedConfig = {
        ...configWithBackfill,
        maxBackfillPages: 1,
      };
      const limitedRun = createHarness(limitedConfig, baseRun.getState());
      await assert.rejects(
        () => sourceAdapter.actions.sync.execute(limitedRun.context, {}),
        (error: unknown) => {
          assert.ok(isSourceAdapterActionError(error));
          assert.deepEqual(error.completedScopes, []);
          assert.ok(error.failure.message.includes("vllm-project/vllm"));
          assert.ok(error.failure.message.includes("v1.2.0"));
          assert.ok(
            error.failure.message.toLowerCase().includes("unconfirmed") ||
              error.failure.message.toLowerCase().includes("page limit"),
          );
          return true;
        },
      );
      // Releases from page 1 were still archived and saved.
      assert.equal(limitedRun.submissions.length, 2);
      assert.ok(limitedRun.reports.length >= 1);
    } finally {
      server.close();
    }
  });

  void it("continues archiving independent releases and repositories when one tag returns 404, skips unchanged gap on next sync, and retries on explicit collect", async () => {
    let phase: 1 | 2 = 1;
    let routerApiAvailable = false;
    let routerApiCalls = 0;

    const server: Server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");

      if (url.pathname === "/sgl-project/sglang/releases.atom") {
        const entries =
          phase === 1
            ? [
                {
                  id: "tag:github.com,2008:Repository/2/v0.5.22",
                  title: "v0.5.22",
                  updated: "2026-11-01T00:00:00Z",
                  url: "https://github.com/sgl-project/sglang/releases/tag/v0.5.22",
                },
              ]
            : [
                {
                  id: "tag:github.com,2008:Repository/2/router-v0.1.0",
                  title: "router-v0.1.0",
                  updated: "2026-11-23T09:00:00Z",
                  url: "https://github.com/sgl-project/sglang/releases/tag/router-v0.1.0",
                  content: "SGLang router release placeholder",
                },
                {
                  id: "tag:github.com,2008:Repository/2/v0.5.23",
                  title: "v0.5.23",
                  updated: "2026-11-02T22:14:10Z",
                  url: "https://github.com/sgl-project/sglang/releases/tag/v0.5.23",
                },
                {
                  id: "tag:github.com,2008:Repository/2/v0.5.22",
                  title: "v0.5.22",
                  updated: "2026-11-01T00:00:00Z",
                  url: "https://github.com/sgl-project/sglang/releases/tag/v0.5.22",
                },
              ];
        res.writeHead(200, { "content-type": "application/atom+xml" });
        res.end(
          renderAtomFeed({
            feedUrl: `http://127.0.0.1${url.pathname}`,
            title: "SGLang Releases",
            entries,
          }),
        );
        return;
      }

      if (url.pathname === "/ollama/ollama/releases.atom") {
        const entries =
          phase === 1
            ? []
            : [
                {
                  id: "tag:github.com,2008:Repository/3/v0.40.17",
                  title: "v0.40.17",
                  updated: "2026-11-10T22:25:00Z",
                  url: "https://github.com/ollama/ollama/releases/tag/v0.40.17",
                },
              ];
        res.writeHead(200, { "content-type": "application/atom+xml" });
        res.end(
          renderAtomFeed({
            feedUrl: `http://127.0.0.1${url.pathname}`,
            title: "Ollama Releases",
            entries,
          }),
        );
        return;
      }

      if (
        url.pathname ===
        "/api/repos/sgl-project/sglang/releases/tags/router-v0.1.0"
      ) {
        routerApiCalls += 1;
        if (!routerApiAvailable) {
          res.writeHead(404, { "content-type": "application/json" });
          res.end(JSON.stringify({ message: "Not Found" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: 499000001,
            tag_name: "router-v0.1.0",
            name: "router-v0.1.0",
            prerelease: false,
            draft: false,
            published_at: "2026-11-23T09:00:00Z",
            html_url:
              "https://github.com/sgl-project/sglang/releases/tag/router-v0.1.0",
            body: "Recovered router release",
            assets: [],
          }),
        );
        return;
      }

      if (
        url.pathname === "/api/repos/sgl-project/sglang/releases/tags/v0.5.23"
      ) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: 432026534,
            tag_name: "v0.5.23",
            name: "Release v0.5.23",
            prerelease: false,
            draft: false,
            published_at: "2026-11-02T22:14:10Z",
            html_url:
              "https://github.com/sgl-project/sglang/releases/tag/v0.5.23",
            body: "Full SGLang notes",
            assets: [],
          }),
        );
        return;
      }

      if (url.pathname === "/api/repos/ollama/ollama/releases/tags/v0.40.17") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: 440983764,
            tag_name: "v0.40.17",
            name: "v0.40.17",
            prerelease: false,
            draft: false,
            published_at: "2026-11-10T22:25:00Z",
            html_url: "https://github.com/ollama/ollama/releases/tag/v0.40.17",
            body: "Ollama notes",
            assets: [],
          }),
        );
        return;
      }

      res.writeHead(404);
      res.end();
    });

    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    if (addr === null || typeof addr === "string") {
      throw new Error("Expected TCP address.");
    }
    const base = `http://127.0.0.1:${addr.port}`;
    const rawConfig = {
      apiBaseUrl: `${base}/api`,
      repositories: [
        {
          repository: "sgl-project/sglang",
          atomUrl: `${base}/sgl-project/sglang/releases.atom`,
        },
        {
          repository: "ollama/ollama",
          atomUrl: `${base}/ollama/ollama/releases.atom`,
        },
      ],
    };

    try {
      phase = 1;
      const run1 = createHarness(rawConfig);
      await sourceAdapter.actions.sync.execute(run1.context, {});

      phase = 2;
      const run2 = createHarness(rawConfig, run1.getState());
      await assert.rejects(
        () => sourceAdapter.actions.sync.execute(run2.context, {}),
        (error: unknown) => {
          assert.ok(isSourceAdapterActionError(error));
          assert.deepEqual(error.completedScopes, ["ollama/ollama"]);
          assert.ok(error.failure.message.includes("sgl-project/sglang"));
          assert.ok(error.failure.message.includes("router-v0.1.0"));
          assert.ok(error.failure.message.includes("404"));
          return true;
        },
      );
      const archivedKeys = run2.submissions
        .flatMap((s) => s.items)
        .map((item) => item.sourceKey.key);
      assert.deepEqual(archivedKeys.sort(), [
        "ollama/ollama#440983764",
        "sgl-project/sglang#432026534",
      ]);
      assert.equal(routerApiCalls, 1);

      // Next sync with unchanged Atom skips router-v0.1.0 without hammering the 404 URL.
      const run3 = createHarness(rawConfig, run2.getState());
      const out3 = await sourceAdapter.actions.sync.execute(run3.context, {});
      assert.equal(out3.archivedCount, 0);
      assert.equal(routerApiCalls, 1);

      // Explicit collect retries router-v0.1.0 and clears bodyGap once available.
      routerApiAvailable = true;
      const run4 = createHarness(rawConfig, run3.getState());
      const out4 = await sourceAdapter.actions.collect.execute(run4.context, {
        repositories: ["sgl-project/sglang"],
        tags: ["router-v0.1.0"],
      });
      assert.equal(out4.archivedCount, 1);
      assert.equal(routerApiCalls, 2);
      assert.equal(
        run4.getState()?.scopes["sgl-project/sglang"]?.entries["router-v0.1.0"]
          ?.bodyGap,
        undefined,
      );
    } finally {
      server.close();
    }
  });

  void it("records unconfirmedGaps, preserves prior ETag, and retains unbridgedAnchorKeys when page 2 fails before reaching baseline", async () => {
    let phase: "baseline" | "page2-fail" | "page2-recover" = "baseline";
    const server: Server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/acme/repo/releases.atom") {
        const tag = phase === "baseline" ? "v1.0.0" : "v2.0.0";
        const etag = phase === "baseline" ? '"gh-v1"' : '"gh-v2"';
        res.writeHead(200, { "content-type": "application/atom+xml", etag });
        res.end(`<feed xmlns="http://www.w3.org/2005/Atom">
          <id>tag:github.com,2008:https://github.com/acme/repo/releases</id>
          <entry><id>tag:github.com,2008:Repository/1/${tag}</id><updated>2026-11-20T10:00:00Z</updated><link rel="alternate" href="https://github.com/acme/repo/releases/tag/${tag}" /><title>${tag}</title></entry>
        </feed>`);
        return;
      }
      if (url.pathname === "/api/repos/acme/repo/releases") {
        const page = Number(url.searchParams.get("page") ?? "1");
        if (page === 1) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify([
              {
                id: 200,
                tag_name: "v2.0.0",
                name: "v2.0.0",
                body: "v2 notes",
                draft: false,
                prerelease: false,
                html_url: "https://github.com/acme/repo/releases/tag/v2.0.0",
                published_at: "2026-11-20T10:00:00Z",
                created_at: "2026-11-20T10:00:00Z",
                assets: [],
              },
              {
                id: 150,
                tag_name: "v1.5.0",
                name: "v1.5.0",
                body: "v1.5 notes",
                draft: false,
                prerelease: false,
                html_url: "https://github.com/acme/repo/releases/tag/v1.5.0",
                published_at: "2026-11-19T10:00:00Z",
                created_at: "2026-11-19T10:00:00Z",
                assets: [],
              },
            ]),
          );
          return;
        }
        if (phase === "page2-fail") {
          res.writeHead(500);
          res.end("API failure");
          return;
        }
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify([
            {
              id: 100,
              tag_name: "v1.0.0",
              name: "v1.0.0",
              body: "v1 notes",
              draft: false,
              prerelease: false,
              html_url: "https://github.com/acme/repo/releases/tag/v1.0.0",
              published_at: "2026-11-18T10:00:00Z",
              created_at: "2026-11-18T10:00:00Z",
              assets: [],
            },
          ]),
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const cfg = {
        apiBaseUrl: `${base}/api`,
        perPage: 2,
        maxBackfillPages: 3,
        repositories: [
          {
            repository: "acme/repo",
            atomUrl: `${base}/acme/repo/releases.atom`,
          },
        ],
      };

      const run1 = createHarness(cfg);
      await sourceAdapter.actions.sync.execute(run1.context, {});

      phase = "page2-fail";
      const run2 = createHarness(cfg, run1.getState());
      await assert.rejects(() =>
        sourceAdapter.actions.sync.execute(run2.context, {}),
      );
      const lastReport = run2.reports.at(-1) as
        | { unconfirmedGaps?: readonly unknown[] }
        | undefined;
      assert.equal(lastReport?.unconfirmedGaps?.length, 1);
      const scopeAfterFail = run2.getState()?.scopes["acme/repo"];
      assert.equal(scopeAfterFail?.etag, '"gh-v1"');
      assert.deepEqual(scopeAfterFail?.unbridgedAnchorKeys, ["v1.0.0"]);

      // Next sync recovers page 2, bridges back to v1.0.0, clears unbridgedAnchorKeys, and advances etag
      phase = "page2-recover";
      const run3 = createHarness(cfg, run2.getState());
      const out3 = await sourceAdapter.actions.sync.execute(run3.context, {});
      assert.deepEqual(out3.completedScopes, ["acme/repo"]);
      const scopeAfterBridge = run3.getState()?.scopes["acme/repo"];
      assert.equal(scopeAfterBridge?.unbridgedAnchorKeys, undefined);
      assert.equal(scopeAfterBridge?.etag, '"gh-v2"');
    } finally {
      server.close();
    }
  });

  void it("resolves custom sourceAccess group names and skips partial-source groups without throwing", async () => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      if (url.pathname === "/acme/repo/releases.atom") {
        res.writeHead(200, { "content-type": "application/atom+xml" });
        res.end(
          renderAtomFeed({
            feedUrl: `http://127.0.0.1:${String((server.address() as { port: number }).port)}/acme/repo/releases.atom`,
            title: "acme/repo",
            entries: [
              {
                id: "tag:github.com,2008:Repository/1/v1.0.0",
                title: "v1.0.0",
                updated: "2026-11-20T00:00:00Z",
                url: "https://github.com/acme/repo/releases/tag/v1.0.0",
              },
            ],
          }),
        );
        return;
      }
      if (url.pathname === "/api/repos/acme/repo/releases") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify([]));
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const addr = server.address();
    assert.ok(addr && typeof addr === "object");
    const base = `http://127.0.0.1:${addr.port}`;

    try {
      const admissions: { groupId: string; source: string }[] = [];
      const spyClient: SourceAccessClient = {
        async withAdmission(request, op) {
          admissions.push({ groupId: request.groupId, source: request.source });
          return await op();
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
            bySource: { site: admissions.length, media: 0 },
          };
        },
      };

      const customHarness = createHarness({
        apiBaseUrl: `${base}/api`,
        repositories: [
          {
            repository: "acme/repo",
            atomUrl: `${base}/acme/repo/releases.atom`,
          },
        ],
        sourceAccess: {
          groups: {
            site: {
              sources: ["site"],
              minimumIntervalMs: 10,
              maxConcurrency: 1,
            },
          },
        },
      });
      await sourceAdapter.actions.check.execute(
        { ...customHarness.context, sourceAccess: spyClient },
        {},
      );
      assert.deepEqual(admissions, [
        { groupId: "site", source: "site" },
        { groupId: "site", source: "site" },
      ]);

      const mediaOnlyDeclarations = sourceAccessConfigSchema.parse({
        groups: {
          "github-atom": {
            sources: ["media"],
            minimumIntervalMs: 0,
            maxConcurrency: 1,
          },
        },
      });
      const sdkClient = createSourceAccessClient({
        runId: randomUUID(),
        signal: new AbortController().signal,
        declarations: mediaOnlyDeclarations,
        transport: {
          async acquire() {
            throw new Error(
              "should not acquire for site when only media is declared",
            );
          },
          async release() {},
          async observeResponse() {
            throw new Error(
              "should not observe for site when only media is declared",
            );
          },
        },
      });
      const partialHarness = createHarness({
        apiBaseUrl: `${base}/api`,
        repositories: [
          {
            repository: "acme/repo",
            atomUrl: `${base}/acme/repo/releases.atom`,
          },
        ],
        sourceAccess: mediaOnlyDeclarations,
      });
      const checkOut = await sourceAdapter.actions.check.execute(
        { ...partialHarness.context, sourceAccess: sdkClient },
        {},
      );
      assert.equal(checkOut.availability, "available");
    } finally {
      server.close();
    }
  });
});
