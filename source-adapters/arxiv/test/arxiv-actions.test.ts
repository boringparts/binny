import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import { describe, it } from "node:test";

import {
  createEmptyIncrementalSyncState,
  createSourceAccessClient,
  isSourceAdapterActionError,
  sourceAccessConfigSchema,
  sourceAdapterManifest,
  type ArchiveCommit,
  type JsonObject,
  type SourceAccessClient,
  type SourceAdapterArchiveSubmission,
} from "@binny/source-adapter-sdk";
import type { ArxivPaperExtensions } from "@binny/source-adapter-sdk/arxiv-paper";

import { createAdmissionWrapper, fetchArxivFeed } from "../src/feed.ts";
import { sourceAdapter } from "../src/index.ts";

function buildMinimalPdf(pageTexts: readonly string[]): Uint8Array {
  const objects: string[] = [];
  const pageObjectIds: number[] = [];
  const basePageObjectId = 4;

  for (let index = 0; index < pageTexts.length; index += 1) {
    pageObjectIds.push(basePageObjectId + index * 2);
  }

  objects.push("1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n");
  objects.push(
    `2 0 obj\n<< /Type /Pages /Kids [${pageObjectIds.map((id) => `${String(id)} 0 R`).join(" ")}] /Count ${String(pageTexts.length)} >>\nendobj\n`,
  );
  objects.push(
    "3 0 obj\n<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>\nendobj\n",
  );

  for (let index = 0; index < pageTexts.length; index += 1) {
    const pageId = basePageObjectId + index * 2;
    const contentId = pageId + 1;
    const escapedText = (pageTexts[index] ?? "")
      .replaceAll("\\", "\\\\")
      .replaceAll("(", "\\(")
      .replaceAll(")", "\\)");
    const stream = `BT\n/F1 12 Tf\n72 720 Td\n(${escapedText}) Tj\nET\n`;
    objects.push(
      `${String(pageId)} 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 3 0 R >> >> /Contents ${String(contentId)} 0 R >>\nendobj\n`,
    );
    objects.push(
      `${String(contentId)} 0 obj\n<< /Length ${String(Buffer.byteLength(stream, "utf8"))} >>\nstream\n${stream}endstream\nendobj\n`,
    );
  }

  let pdf = "%PDF-1.4\n";
  const offsets: number[] = [0];
  for (const objectBody of objects) {
    offsets.push(Buffer.byteLength(pdf, "utf8"));
    pdf += objectBody;
  }

  const xrefOffset = Buffer.byteLength(pdf, "utf8");
  pdf += `xref\n0 ${String(offsets.length)}\n`;
  pdf += "0000000000 65535 f \n";
  for (let index = 1; index < offsets.length; index += 1) {
    pdf += `${String(offsets[index]).padStart(10, "0")} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${String(offsets.length)} /Root 1 0 R >>\nstartxref\n${String(xrefOffset)}\n%%EOF\n`;

  return new TextEncoder().encode(pdf);
}

function createHarness(rawConfig: unknown) {
  const parsedConfig = sourceAdapter.configSchema.parse(rawConfig);
  let persistentStateData: JsonObject | undefined;
  const submissions: SourceAdapterArchiveSubmission<ArxivPaperExtensions>["items"][number][] =
    [];
  const reports: unknown[] = [];

  const createContext = () => {
    const controller = new AbortController();
    const resourceMap = new Map<string, string>();
    const context = {
      binId: "binny-arxiv-test",
      identityId: "binny-arxiv-test-identity",
      runId: "00000000-0000-4000-8000-000000000001",
      referenceTime: "2026-11-23T06:00:00Z",
      sourceAdapterVersion: sourceAdapter.version,
      config: parsedConfig,
      signal: controller.signal,
      persistentState: {
        async load() {
          return persistentStateData;
        },
        async save(state: JsonObject) {
          persistentStateData = structuredClone(state);
        },
      },
      async report(payload: unknown) {
        reports.push(structuredClone(payload));
      },
      archive: {
        async submit(input: {
          readonly items: readonly SourceAdapterArchiveSubmission<ArxivPaperExtensions>["items"][number][];
        }): Promise<ArchiveCommit> {
          submissions.push(...input.items);
          return {
            commitId: "00000000-0000-4000-8000-000000000010",
            archiveSeq: String(submissions.length),
            binId: "binny-arxiv-test",
            runId: "00000000-0000-4000-8000-000000000001",
            sourceAdapterVersion: sourceAdapter.version,
            observedAt: "2026-11-23T06:00:00.000Z",
            recordedAt: "2026-11-23T06:00:00.000Z",
            items: input.items.map((item, idx) => ({
              itemId: `00000000-0000-4000-8000-00000000010${String(idx)}`,
              revisionId: `00000000-0000-4000-8000-00000000020${String(idx)}`,
              sourceKey: item.sourceKey,
            })),
            relations: [],
          };
        },
      },
      resources: {
        async upload(body: BodyInit, mediaType: string) {
          const bytes =
            body instanceof Blob
              ? new Uint8Array(await body.arrayBuffer())
              : new Uint8Array();
          const sha256 = createHash("sha256").update(bytes).digest("hex");
          let resourceId = resourceMap.get(sha256);
          if (resourceId === undefined) {
            resourceId = `${sha256.slice(0, 8)}-${sha256.slice(8, 12)}-4${sha256.slice(13, 16)}-8${sha256.slice(17, 20)}-${sha256.slice(20, 32)}`;
            resourceMap.set(sha256, resourceId);
          }
          return {
            ok: true as const,
            resource: {
              resourceId,
              sha256,
              mediaType,
              size: bytes.byteLength,
            },
          };
        },
        async resolve() {
          return { items: [], resources: [], mediaByUrl: {} };
        },
      },
    };
    return context as unknown as Parameters<
      typeof sourceAdapter.actions.sync.execute
    >[0];
  };

  return {
    createContext,
    submissions,
    reports,
    getState: () => persistentStateData,
    setState: (state: JsonObject) => {
      persistentStateData = state;
    },
  };
}

void describe("arxiv source adapter actions", () => {
  void it("publishes default cs.AI+cs.CL+cs.LG feed config and action discovery", () => {
    const manifest = sourceAdapterManifest(sourceAdapter);
    assert.equal(manifest.id, "arxiv");
    const defaultCfg = sourceAdapter.configSchema.parse({});
    assert.equal(
      defaultCfg.feedUrl,
      "https://rss.arxiv.org/rss/cs.AI+cs.CL+cs.LG",
    );
    assert.equal(defaultCfg.arxivBaseUrl, "https://arxiv.org");
    assert.ok(manifest.actions.check);
    assert.ok(manifest.actions.collect);
    assert.ok(manifest.actions.sync);
  });

  void it("runs check, baseline sync, incremental sync with cross-category dedup, v2 revision, explicit collect, and partial failure reporting", async () => {
    const pdf26663 = buildMinimalPdf([
      "2611.26663 p1",
      "2611.26663 p2 Appendix",
    ]);
    const pdf26747 = buildMinimalPdf([
      "2611.26747 p1",
      "2611.26747 p2 Appendix",
    ]);
    const pdf26671v1 = buildMinimalPdf([
      "2611.26671 v1 p1",
      "2611.26671 v1 p2",
    ]);
    const pdf26671v2 = buildMinimalPdf([
      "2611.26671 v2 p1",
      "2611.26671 v2 p2 Appendix",
    ]);

    let phase: "baseline" | "day1" | "day2-v2" | "gap" = "baseline";
    let abs26663Requests = 0;

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", "http://127.0.0.1");
      const origin = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`;

      if (url.pathname === "/rss/cs.AI+cs.CL+cs.LG") {
        if (phase === "baseline") {
          res.writeHead(200, {
            "content-type": "application/rss+xml",
            etag: '"etag-base"',
          });
          res.end(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <channel>
    <title>cs.AI+cs.CL+cs.LG updates</title>
    <pubDate>Fri, 20 Nov 2026 00:00:00 -0500</pubDate>
    <item>
      <title>Baseline Paper</title>
      <link>${origin}/abs/2611.10000</link>
      <guid>oai:arXiv.org:2611.10000</guid>
      <category>cs.AI</category>
      <pubDate>Fri, 20 Nov 2026 00:00:00 -0500</pubDate>
      <arxiv:announce_type>new</arxiv:announce_type>
    </item>
  </channel>
</rss>`);
          return;
        }
        if (phase === "day1") {
          if (req.headers["if-none-match"] === '"etag-day1"') {
            res.writeHead(304);
            res.end();
            return;
          }
          res.writeHead(200, {
            "content-type": "application/rss+xml",
            etag: '"etag-day1"',
          });
          res.end(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <channel>
    <title>cs.AI+cs.CL+cs.LG updates</title>
    <pubDate>Mon, 23 Nov 2026 00:00:00 -0500</pubDate>
    <item>
      <title>Paper AI</title>
      <link>${origin}/abs/2611.26663</link>
      <guid>oai:arXiv.org:2611.26663</guid>
      <category>cs.AI</category>
      <pubDate>Mon, 23 Nov 2026 00:00:00 -0500</pubDate>
      <arxiv:announce_type>new</arxiv:announce_type>
    </item>
    <item>
      <title>Paper AI (cross-listed)</title>
      <link>${origin}/abs/2611.26663</link>
      <guid>oai:arXiv.org:2611.26663</guid>
      <category>cs.LG</category>
      <pubDate>Mon, 23 Nov 2026 00:00:00 -0500</pubDate>
      <arxiv:announce_type>cross</arxiv:announce_type>
    </item>
    <item>
      <title>Paper CL</title>
      <link>${origin}/abs/2611.26747</link>
      <guid>oai:arXiv.org:2611.26747</guid>
      <category>cs.CL</category>
      <pubDate>Mon, 23 Nov 2026 00:00:00 -0500</pubDate>
      <arxiv:announce_type>new</arxiv:announce_type>
    </item>
    <item>
      <title>Paper LG</title>
      <link>${origin}/abs/2611.26671</link>
      <guid>oai:arXiv.org:2611.26671</guid>
      <category>cs.LG</category>
      <pubDate>Mon, 23 Nov 2026 00:00:00 -0500</pubDate>
      <arxiv:announce_type>new</arxiv:announce_type>
    </item>
  </channel>
</rss>`);
          return;
        }
        if (phase === "day2-v2") {
          res.writeHead(200, {
            "content-type": "application/rss+xml",
            etag: '"etag-day2"',
          });
          res.end(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <channel>
    <title>cs.AI+cs.CL+cs.LG updates</title>
    <pubDate>Tue, 24 Nov 2026 00:00:00 -0500</pubDate>
    <item>
      <title>Paper LG v2</title>
      <link>${origin}/abs/2611.26671</link>
      <guid>oai:arXiv.org:2611.26671</guid>
      <category>cs.LG</category>
      <pubDate>Tue, 24 Nov 2026 00:00:00 -0500</pubDate>
      <arxiv:announce_type>replace</arxiv:announce_type>
    </item>
  </channel>
</rss>`);
          return;
        }
        // gap phase: one good paper + one paper with abstract readable but missing full text
        res.writeHead(200, { "content-type": "application/rss+xml" });
        res.end(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:arxiv="http://arxiv.org/schemas/atom">
  <channel>
    <title>cs.AI+cs.CL+cs.LG updates</title>
    <pubDate>Wed, 25 Nov 2026 00:00:00 -0500</pubDate>
    <item>
      <title>Broken Paper</title>
      <link>${origin}/abs/2611.99999</link>
      <guid>oai:arXiv.org:2611.99999</guid>
      <category>cs.AI</category>
      <pubDate>Wed, 25 Nov 2026 00:00:00 -0500</pubDate>
      <arxiv:announce_type>new</arxiv:announce_type>
    </item>
  </channel>
</rss>`);
        return;
      }

      if (url.pathname === "/abs/2611.26663") {
        abs26663Requests += 1;
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<html><body>
          <h1 class="title"><span class="descriptor">Title:</span>Paper AI</h1>
          <div class="authors"><a href="/a">Author AI</a></div>
          <blockquote class="abstract"><span class="descriptor">Abstract:</span>Abstract AI.</blockquote>
          <table><tr><td class="tablecell subjects"><span class="primary-subject">Artificial Intelligence (cs.AI)</span></td></tr></table>
          <div class="submission-history"><b>[v1]</b> Thu, 19 Nov 2026 06:58:05 UTC (2,000 KB)</div>
          <div class="full-text"><a href="/pdf/2611.26663v1">View PDF</a></div>
        </body></html>`);
        return;
      }
      if (url.pathname === "/pdf/2611.26663v1") {
        res.writeHead(200, { "content-type": "application/pdf" });
        res.end(pdf26663);
        return;
      }
      if (url.pathname === "/abs/2611.26747") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<html><body>
          <h1 class="title"><span class="descriptor">Title:</span>Paper CL</h1>
          <div class="authors"><a href="/b">Author CL</a></div>
          <blockquote class="abstract"><span class="descriptor">Abstract:</span>Abstract CL.</blockquote>
          <table><tr><td class="tablecell subjects"><span class="primary-subject">Computation and Language (cs.CL)</span></td></tr></table>
          <div class="submission-history"><b>[v1]</b> Thu, 19 Nov 2026 19:43:43 UTC (3,500 KB)</div>
          <div class="full-text"><a href="/pdf/2611.26747v1">View PDF</a></div>
        </body></html>`);
        return;
      }
      if (url.pathname === "/pdf/2611.26747v1") {
        res.writeHead(200, { "content-type": "application/pdf" });
        res.end(pdf26747);
        return;
      }
      if (url.pathname === "/abs/2611.26671") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        const v2Line =
          phase === "day2-v2"
            ? `<br/><b>[v2]</b> Tue, 24 Nov 2026 04:00:00 UTC (700 KB)`
            : "";
        const vNum = phase === "day2-v2" ? "v2" : "v1";
        res.end(`<html><body>
          <h1 class="title"><span class="descriptor">Title:</span>Paper LG ${vNum}</h1>
          <div class="authors"><a href="/c">Author LG</a></div>
          <blockquote class="abstract"><span class="descriptor">Abstract:</span>Abstract LG.</blockquote>
          <table><tr><td class="tablecell subjects"><span class="primary-subject">Machine Learning (cs.LG)</span></td></tr></table>
          <div class="submission-history"><b>[v1]</b> Thu, 19 Nov 2026 12:23:44 UTC (640 KB)${v2Line}</div>
          <div class="full-text"><a href="/pdf/2611.26671${vNum}">View PDF</a></div>
        </body></html>`);
        return;
      }
      if (url.pathname === "/pdf/2611.26671v1") {
        res.writeHead(200, { "content-type": "application/pdf" });
        res.end(pdf26671v1);
        return;
      }
      if (url.pathname === "/pdf/2611.26671v2") {
        res.writeHead(200, { "content-type": "application/pdf" });
        res.end(pdf26671v2);
        return;
      }
      if (url.pathname === "/abs/2611.10000") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<html><body>
          <h1 class="title"><span class="descriptor">Title:</span>Baseline Paper</h1>
          <div class="authors"><a href="/x">Baseline Author</a></div>
          <blockquote class="abstract"><span class="descriptor">Abstract:</span>Baseline abstract.</blockquote>
          <table><tr><td class="tablecell subjects"><span class="primary-subject">Artificial Intelligence (cs.AI)</span></td></tr></table>
          <div class="submission-history"><b>[v1]</b> Wed, 18 Nov 2026 10:00:00 UTC (500 KB)</div>
          <div class="full-text"><a href="/pdf/2611.10000v1">View PDF</a></div>
        </body></html>`);
        return;
      }
      if (url.pathname === "/pdf/2611.10000v1") {
        res.writeHead(200, { "content-type": "application/pdf" });
        res.end(pdf26663);
        return;
      }
      if (url.pathname === "/abs/2611.99999") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<html><body>
          <h1 class="title"><span class="descriptor">Title:</span>Broken Paper</h1>
          <div class="authors"><a href="/y">Broken Author</a></div>
          <blockquote class="abstract"><span class="descriptor">Abstract:</span>Abstract only, no full text.</blockquote>
          <table><tr><td class="tablecell subjects"><span class="primary-subject">Artificial Intelligence (cs.AI)</span></td></tr></table>
          <div class="submission-history"><b>[v1]</b> Tue, 24 Nov 2026 10:00:00 UTC (100 KB)</div>
          <div class="full-text"><a href="/pdf/2611.99999v1">View PDF</a></div>
        </body></html>`);
        return;
      }
      res.writeHead(404);
      res.end("Not found");
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const origin = `http://127.0.0.1:${String(address.port)}`;
      const harness = createHarness({
        feedUrl: `${origin}/rss/cs.AI+cs.CL+cs.LG`,
        arxivBaseUrl: origin,
      });

      const checkOut = await sourceAdapter.actions.check.execute(
        harness.createContext(),
        {},
      );
      assert.equal(checkOut.availability, "available");

      // 1. Baseline sync: initializes without fetching baseline paper full text.
      const baselineOut = await sourceAdapter.actions.sync.execute(
        harness.createContext(),
        {},
      );
      assert.deepEqual(baselineOut.initializedScopes, ["arxiv-rss"]);
      assert.equal(harness.submissions.length, 0);

      // 2. Day 1 sync: 3 unique papers (2611.26663 cross-listed twice in RSS -> deduped!)
      phase = "day1";
      const day1Out = await sourceAdapter.actions.sync.execute(
        harness.createContext(),
        {},
      );
      assert.equal(day1Out.collectionCompleteness, "complete");
      assert.deepEqual(day1Out.completedScopes, ["arxiv-rss"]);
      assert.equal(harness.submissions.length, 3);
      assert.equal(abs26663Requests, 1);
      const aiPaper = harness.submissions.find(
        (s) => s.sourceKey.key === "2611.26663",
      );
      assert.ok(aiPaper);
      assert.equal(aiPaper.extensions.announcedDate, null);
      assert.deepEqual(aiPaper.sourcePublishedAt, {
        precision: "instant",
        value: "2026-11-19T06:58:05Z",
        timeZone: "UTC",
      });
      assert.equal(aiPaper.sourceModifiedAt, null);

      // 3. Unchanged 304 sync: 0 submissions.
      const unchangedOut = await sourceAdapter.actions.sync.execute(
        harness.createContext(),
        {},
      );
      assert.equal(unchangedOut.collectionCompleteness, "complete");
      assert.equal(harness.submissions.length, 3);

      // 4. Day 2 v2 replace: 2611.26671 gets v2 revision on same sourceKey.
      phase = "day2-v2";
      const day2Out = await sourceAdapter.actions.sync.execute(
        harness.createContext(),
        {},
      );
      assert.equal(day2Out.collectionCompleteness, "complete");
      assert.equal(harness.submissions.length, 4);
      const lgV2 = harness.submissions[3]!;
      assert.equal(lgV2.sourceKey.key, "2611.26671");
      assert.equal(lgV2.extensions.paperVersion, "v2");
      assert.deepEqual(lgV2.sourceModifiedAt, {
        precision: "instant",
        value: "2026-11-24T04:00:00Z",
        timeZone: "UTC",
      });

      // 5. Explicit collect of baseline paper by ID.
      const explicitOut = await sourceAdapter.actions.collect.execute(
        harness.createContext(),
        { arxivIds: ["2611.10000"] },
      );
      assert.deepEqual(explicitOut.completedScopes, ["arxiv:explicit"]);
      assert.equal(harness.submissions.length, 5);
      assert.equal(harness.submissions[4]!.sourceKey.key, "2611.10000");

      // 6. Broken full text fails action and reports missing version and part.
      phase = "gap";
      await assert.rejects(
        () => sourceAdapter.actions.sync.execute(harness.createContext(), {}),
        (error: unknown) => {
          assert.ok(isSourceAdapterActionError(error));
          assert.match(error.failure.message, /2611\.99999/u);
          assert.match(error.failure.message, /v1/u);
          return true;
        },
      );
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  void it("reports coverage gap when RSS reaches entry limit without pagination", async () => {
    const server = createServer((req, res) => {
      const origin = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`;
      const url = new URL(req.url ?? "/", origin);
      if (url.pathname === "/rss") {
        res.writeHead(200, { "content-type": "application/rss+xml" });
        res.end(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>Truncated arXiv RSS</title>
    <pubDate>Mon, 23 Nov 2026 00:00:00 -0500</pubDate>
    <item><title>P1</title><link>${origin}/abs/2611.10001</link></item>
    <item><title>P2</title><link>${origin}/abs/2611.10002</link></item>
  </channel>
</rss>`);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const origin = `http://127.0.0.1:${String(address.port)}`;
      const harness = createHarness({
        feedUrl: `${origin}/rss`,
        arxivBaseUrl: origin,
        rssItemLimit: 2,
      });
      harness.setState(createEmptyIncrementalSyncState());

      await assert.rejects(
        () => sourceAdapter.actions.sync.execute(harness.createContext(), {}),
        (error: unknown) => {
          assert.ok(isSourceAdapterActionError(error));
          assert.match(error.failure.message, /limit|truncat|unconfirmed/iu);
          assert.deepEqual(error.completedScopes, []);
          return true;
        },
      );
      assert.ok(harness.reports.length > 0);
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  void it("resolves custom sourceAccess group names and skips partial-source groups without throwing", async () => {
    let return429Once = true;
    const server = createServer((_req, res) => {
      if (return429Once) {
        return429Once = false;
        res.writeHead(429, { "retry-after": "2" });
        res.end("rate limited");
        return;
      }
      res.writeHead(200, { "content-type": "application/rss+xml" });
      res.end(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"><channel><title>arXiv</title></channel></rss>`);
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const origin = `http://127.0.0.1:${String(address.port)}`;

      // 1. Custom group name covering "site" is used for both withAdmission and observeResponse
      const admissions: { groupId: string; source: string }[] = [];
      const observations: {
        groupId: string;
        source: string;
        status: number;
      }[] = [];
      const spyClient: SourceAccessClient = {
        async withAdmission(request, op) {
          admissions.push({ groupId: request.groupId, source: request.source });
          return await op();
        },
        async observeResponse(request, response) {
          observations.push({
            groupId: request.groupId,
            source: request.source,
            status: response.status,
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
            bySource: { site: admissions.length, media: 0 },
          };
        },
      };

      const customWrapper = createAdmissionWrapper({
        config: {
          sourceAccess: {
            groups: {
              site: { sources: ["site"], minimumIntervalMs: 10 },
            },
          },
        },
        sourceAccess: spyClient,
      });
      await customWrapper(`${origin}/rss`, async () => "ok");
      await assert.rejects(() =>
        fetchArxivFeed(
          {
            signal: new AbortController().signal,
            config: {
              sourceAccess: {
                groups: {
                  site: { sources: ["site"], minimumIntervalMs: 10 },
                },
              },
            },
            sourceAccess: spyClient,
          },
          {
            feedUrl: `${origin}/rss`,
            arxivBaseUrl: origin,
            rssItemLimit: 10,
            allowedCategories: [],
          },
        ),
      );
      assert.deepEqual(admissions, [
        { groupId: "site", source: "site" },
        { groupId: "site", source: "site" },
      ]);
      assert.deepEqual(observations, [
        { groupId: "site", source: "site", status: 429 },
      ]);

      // 2. Partial-source group declaring only ["media"] skips site admission cleanly (even with real SDK client)
      const mediaOnlyDeclarations = sourceAccessConfigSchema.parse({
        groups: {
          arxiv: {
            sources: ["media"],
            minimumIntervalMs: 0,
            maxConcurrency: 1,
          },
        },
      });
      const sdkClient = createSourceAccessClient({
        runId: "00000000-0000-4000-8000-000000000099",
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
      const feedRes = await fetchArxivFeed(
        {
          signal: new AbortController().signal,
          config: {
            sourceAccess: { groups: { arxiv: { sources: ["media"] } } },
          },
          sourceAccess: sdkClient,
        },
        {
          feedUrl: `${origin}/rss`,
          arxivBaseUrl: origin,
          rssItemLimit: 10,
          allowedCategories: [],
        },
      );
      assert.equal(feedRes.status, "ok");
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });

  void it("completes bounded collect({ maxItems: 1 }) cleanly with empty completedScopes and without throwing feed_limit_truncated", async () => {
    const pdfBytes = buildMinimalPdf(["Bounded collect page 1 full text."]);
    const server = createServer((req, res) => {
      const origin = `http://127.0.0.1:${String((server.address() as { port: number }).port)}`;
      const url = new URL(req.url ?? "/", origin);
      if (url.pathname === "/rss") {
        res.writeHead(200, { "content-type": "application/rss+xml" });
        res.end(`<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0">
  <channel>
    <title>arXiv CS.AI</title>
    <pubDate>Mon, 23 Nov 2026 00:00:00 -0500</pubDate>
    <item><title>Paper One</title><link>${origin}/abs/2611.10001</link></item>
    <item><title>Paper Two</title><link>${origin}/abs/2611.10002</link></item>
  </channel>
</rss>`);
        return;
      }
      if (url.pathname === "/abs/2611.10001") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(`<html><body>
          <h1 class="title"><span class="descriptor">Title:</span>Paper One</h1>
          <div class="authors"><a href="/a">Alice</a></div>
          <blockquote class="abstract"><span class="descriptor">Abstract:</span>Abstract one.</blockquote>
          <table><tr><td class="tablecell subjects"><span class="primary-subject">Artificial Intelligence (cs.AI)</span></td></tr></table>
          <div class="submission-history"><b>[v1]</b> Thu, 19 Nov 2026 08:00:00 UTC (100 KB)</div>
          <div class="full-text"><a href="/pdf/2611.10001v1">View PDF</a></div>
        </body></html>`);
        return;
      }
      if (url.pathname === "/pdf/2611.10001v1") {
        res.writeHead(200, { "content-type": "application/pdf" });
        res.end(pdfBytes);
        return;
      }
      res.writeHead(404);
      res.end();
    });

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    try {
      const address = server.address();
      assert.ok(address && typeof address === "object");
      const origin = `http://127.0.0.1:${String(address.port)}`;

      const harness = createHarness({
        feedUrl: `${origin}/rss`,
        arxivBaseUrl: origin,
        rssItemLimit: 1,
      });
      const out = await sourceAdapter.actions.collect.execute(
        harness.createContext(),
        { maxItems: 1 },
      );
      assert.deepEqual(out, { completedScopes: [], archivedCount: 1 });
      assert.equal(harness.submissions.length, 1);
      assert.equal(harness.submissions[0]?.sourceKey.key, "2611.10001");
    } finally {
      await new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      );
    }
  });
});
