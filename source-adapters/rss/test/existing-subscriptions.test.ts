import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";

import {
  isSourceAdapterActionError,
  type ArchiveCommit,
  type ArchiveResourceMetadata,
  type IncrementalSyncState,
} from "@binny/source-adapter-sdk";

import sourceAdapter from "../src/index.ts";

type RssActionContext = Parameters<
  typeof sourceAdapter.actions.collect.execute
>[0];

function createTestHarness(input: {
  readonly config: RssActionContext["config"];
  readonly initialState?: IncrementalSyncState | undefined;
}) {
  let storedState = input.initialState;
  const submissions: Parameters<RssActionContext["archive"]["submit"]>[0][] =
    [];
  const resources: ArchiveResourceMetadata[] = [];
  let commitSequence = 0;
  const runId = randomUUID();

  const context: RssActionContext = {
    binId: "rss",
    identityId: "rss-identity",
    runId,
    referenceTime: "2026-11-23T12:00:00.000Z",
    sourceAdapterVersion: sourceAdapter.version,
    config: input.config,
    signal: new AbortController().signal,
    persistentState: {
      async load() {
        return storedState;
      },
      async save(state) {
        storedState = state as IncrementalSyncState;
      },
    },
    archive: {
      async submit(payload) {
        submissions.push(payload);
        commitSequence += 1;
        return {
          commitId: randomUUID(),
          archiveSeq: String(commitSequence),
          binId: "rss",
          runId,
          sourceAdapterVersion: sourceAdapter.version,
          observedAt: "2026-11-23T12:00:00.000Z",
          recordedAt: "2026-11-23T12:00:00.000Z",
          items: payload.items.map((item) => ({
            itemId: randomUUID(),
            revisionId: randomUUID(),
            sourceKey: item.sourceKey,
          })),
          relations: [],
        } satisfies ArchiveCommit;
      },
    },
    resources: {
      async resolve() {
        return { resources: [], items: [], mediaByUrl: {} };
      },
      async upload(body, mediaType) {
        const bytes = await new Response(body).arrayBuffer();
        const resource = {
          resourceId: randomUUID(),
          sha256: "0".repeat(64),
          mediaType,
          size: bytes.byteLength,
        } satisfies ArchiveResourceMetadata;
        resources.push(resource);
        return { ok: true, resource } as const;
      },
    },
  };

  return {
    context,
    submissions,
    getState: () => storedState,
  };
}

function buildMuruSummaryHtml(): string {
  const blocks: string[] = [];
  for (let index = 1; index <= 20; index += 1) {
    blocks.push(
      `<p>Paragraph ${index}: Simon Willison commentary on <a href="https://example.org/muru/ref-${index}">Muru source ${index}</a> and LLM tooling.</p>`,
    );
  }
  blocks.push(
    "<ul><li>List item 21: first structured point.</li><li>List item 22: second structured point.</li><li>List item 23: third structured point.</li></ul>",
  );
  blocks.push(
    '<p>Paragraph 24: closing observation linking to <a href="https://example.org/muru/paper">the original Muru note</a>.</p>',
  );
  blocks.push(
    "<blockquote><p>Paragraph 25 trailing quote: Models behave far more predictably when tool contracts stay explicit and verifiable.</p></blockquote>",
  );
  return blocks.join("");
}

void test("parses space-separated zoned timestamps and archives simon-willison-llms Muru summary with full paragraphs, quote, links, and tags", async () => {
  const muruSummaryHtml = buildMuruSummaryHtml();
  const server = createServer((request, response) => {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname === "/space-zoned.xml") {
      response.writeHead(200, {
        "content-type": "application/rss+xml; charset=utf-8",
      });
      response.end(
        `<?xml version="1.0" encoding="utf-8"?>
<rss version="2.0">
  <channel>
    <title>Space Zoned RSS</title>
    <item>
      <guid>urn:binny:space-zoned:1</guid>
      <title>Space zoned item</title>
      <pubDate>2026-11-23 18:41:36 +0800</pubDate>
      <link>http://127.0.0.1/news/1</link>
      <description><![CDATA[<p>Body with space zoned pubDate.</p>]]></description>
    </item>
  </channel>
</rss>`,
      );
      return;
    }
    if (pathname === "/simon-llms.atom") {
      response.writeHead(200, {
        "content-type": "application/atom+xml; charset=utf-8",
        etag: '"simon-muru-1"',
      });
      response.end(
        `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>https://simonwillison.net/tags/llms.atom</id>
  <title>Simon Willison's Weblog: llms</title>
  <updated>2026-11-21T23:56:28+00:00</updated>
  <entry>
    <id>https://simonwillison.net/2026/Nov/21/muru/</id>
    <title>Muru</title>
    <link rel="alternate" href="https://simonwillison.net/2026/Nov/21/muru/"/>
    <published>2026-11-21T23:56:28+00:00</published>
    <updated>2026-11-21T23:57:10+00:00</updated>
    <author><name>Simon Willison</name></author>
    <category term="llms"/>
    <category term="ai-assisted-programming"/>
    <summary type="html"><![CDATA[${muruSummaryHtml}]]></summary>
  </entry>
</feed>`,
      );
      return;
    }
    response.writeHead(404);
    response.end();
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;

  try {
    const harness = createTestHarness({
      config: {
        feeds: [
          { id: "space-zoned", url: `${origin}/space-zoned.xml` },
          { id: "simon-willison-llms", url: `${origin}/simon-llms.atom` },
        ],
      },
    });

    const result = await sourceAdapter.actions.collect.execute(
      harness.context,
      {},
    );
    assert.deepEqual(result.completedScopes, [
      "feed:space-zoned",
      "feed:simon-willison-llms",
    ]);
    assert.equal(harness.submissions.length, 2);

    const spaceZonedItem = harness.submissions[0]?.items[0];
    assert.ok(spaceZonedItem);
    assert.deepEqual(spaceZonedItem.sourcePublishedAt, {
      precision: "instant",
      value: "2026-11-23T18:41:36+08:00",
    });

    const muruItem = harness.submissions[1]?.items[0];
    assert.ok(muruItem);
    assert.deepEqual(muruItem.sourceKey, {
      namespace: "rss:simon-willison-llms",
      key: "id:https://simonwillison.net/2026/Nov/21/muru/",
    });
    assert.equal(
      muruItem.sourceRef,
      "https://simonwillison.net/2026/Nov/21/muru/",
    );
    assert.deepEqual(muruItem.sourcePublishedAt, {
      precision: "instant",
      value: "2026-11-21T23:56:28+00:00",
    });
    assert.deepEqual(muruItem.sourceModifiedAt, {
      precision: "instant",
      value: "2026-11-21T23:57:10+00:00",
    });
    assert.equal(muruItem.capture.scope.bodySource, "summary");
    assert.equal(muruItem.extensions.item.bodySource, "summary");
    assert.deepEqual(muruItem.extensions.categories, [
      "llms",
      "ai-assisted-programming",
    ]);
    for (let index = 1; index <= 20; index += 1) {
      assert.match(
        muruItem.body?.markdown ?? "",
        new RegExp(`Paragraph ${index}:`, "u"),
      );
      assert.ok(
        muruItem.body?.markdown?.includes(
          `https://example.org/muru/ref-${index}`,
        ),
      );
    }
    assert.ok(
      muruItem.body?.markdown?.includes(
        "List item 21: first structured point.",
      ),
    );
    assert.ok(
      muruItem.body?.markdown?.includes(
        "List item 23: third structured point.",
      ),
    );
    assert.ok(
      muruItem.body?.markdown?.includes(
        "> Paragraph 25 trailing quote: Models behave far more predictably",
      ),
    );
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) =>
        error === undefined ? resolve() : reject(error),
      );
    });
  }
});

function buildGitHubReleasesAtom(input: {
  readonly feedUrl: string;
  readonly entries: readonly {
    readonly id: string;
    readonly title: string;
    readonly updated: string;
    readonly link: string;
    readonly content?: string;
  }[];
}): string {
  const updated = input.entries[0]?.updated ?? "2026-09-09T06:19:29Z";
  const entriesXml = input.entries
    .map(
      (entry) => `  <entry>
    <id>${entry.id}</id>
    <updated>${entry.updated}</updated>
    <link rel="alternate" type="text/html" href="${entry.link}"/>
    <title>${entry.title}</title>
    <content type="html">${entry.content ?? ""}</content>
  </entry>`,
    )
    .join("\n");
  return `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>${input.feedUrl}</id>
  <title>Release notes from feed-parser</title>
  <updated>${updated}</updated>
${entriesXml}
</feed>`;
}

void test("enriches GitHub Releases Atom entries with official Release API, separates published_at and updated, preserves Atom sourceKey, and avoids unrelated requests", async () => {
  const apiRequests: string[] = [];
  const server = createServer((request, response) => {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname === "/rowanmanning/feed-parser/releases.atom") {
      response.writeHead(200, {
        "content-type": "application/atom+xml; charset=utf-8",
        etag: '"fp-atom-1"',
      });
      response.end(
        buildGitHubReleasesAtom({
          feedUrl: `${origin}/rowanmanning/feed-parser/releases.atom`,
          entries: [
            {
              id: "tag:github.com,2008:Repository/670490677/v2.1.6",
              title: "v2.1.6",
              updated: "2026-09-11T14:30:00Z",
              link: "https://github.com/rowanmanning/feed-parser/releases/tag/v2.1.6",
              content: "&lt;p&gt;Atom fallback summary&lt;/p&gt;",
            },
            {
              id: "tag:github.com,2008:Repository/670490677/v2.1.5",
              title: "2.1.5",
              updated: "2026-09-09T06:19:29Z",
              link: "https://github.com/rowanmanning/feed-parser/releases/tag/v2.1.5",
              content: "&lt;h3&gt;2.1.5&lt;/h3&gt;&lt;p&gt;Bug Fixes&lt;/p&gt;",
            },
          ],
        }),
      );
      return;
    }
    if (pathname === "/generic.atom") {
      response.writeHead(200, {
        "content-type": "application/atom+xml; charset=utf-8",
      });
      response.end(
        `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>urn:binny:generic-atom</id>
  <title>Generic Atom</title>
  <updated>2026-10-28T00:00:00Z</updated>
  <entry>
    <id>tag:example.org,2026:post-1</id>
    <title>Generic Atom Entry</title>
    <published>2026-10-27T10:00:00Z</published>
    <updated>2026-10-28T00:00:00Z</updated>
    <link rel="alternate" href="${origin}/posts/1"/>
    <content type="html"><![CDATA[<p>Ordinary Atom content.</p>]]></content>
  </entry>
</feed>`,
      );
      return;
    }
    if (
      pathname ===
        "/gh-api/repos/rowanmanning/feed-parser/releases/tags/v2.1.5" ||
      pathname === "/repos/rowanmanning/feed-parser/releases/tags/v2.1.5"
    ) {
      apiRequests.push(pathname);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: 385267750,
          tag_name: "v2.1.5",
          name: "2.1.5",
          draft: false,
          prerelease: false,
          published_at: "2026-09-09T06:19:29Z",
          created_at: "2026-09-09T06:18:00Z",
          html_url:
            "https://github.com/rowanmanning/feed-parser/releases/tag/v2.1.5",
          body: [
            "### [2.1.5](https://github.com/rowanmanning/feed-parser/compare/v2.1.4...v2.1.5) (2026-09-09)",
            "",
            "### Bug Fixes",
            "",
            "* resolve relative URLs correctly ([9f0c1a2](https://github.com/rowanmanning/feed-parser/commit/9f0c1a2))",
          ].join("\n"),
          assets: [],
        }),
      );
      return;
    }
    if (
      pathname ===
        "/gh-api/repos/rowanmanning/feed-parser/releases/tags/v2.1.6" ||
      pathname === "/repos/rowanmanning/feed-parser/releases/tags/v2.1.6"
    ) {
      apiRequests.push(pathname);
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: 385267999,
          tag_name: "v2.1.6",
          name: "v2.1.6 - Hotfix",
          draft: false,
          prerelease: false,
          published_at: "2026-09-10T08:00:00Z",
          created_at: "2026-09-10T07:55:00Z",
          html_url:
            "https://github.com/rowanmanning/feed-parser/releases/tag/v2.1.6",
          body: "### Bug Fixes\n\n* fix header parsing ([abc1234](https://github.com/rowanmanning/feed-parser/commit/abc1234))",
          assets: [],
        }),
      );
      return;
    }
    response.writeHead(404);
    response.end();
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;

  try {
    // 1. Explicit githubApiBaseUrl + generic atom feed
    const harness = createTestHarness({
      config: {
        feeds: [
          {
            id: "feed-parser-releases",
            url: `${origin}/rowanmanning/feed-parser/releases.atom`,
            githubApiBaseUrl: `${origin}/gh-api`,
          },
          {
            id: "generic-atom",
            url: `${origin}/generic.atom`,
          },
        ],
      },
    });

    const result = await sourceAdapter.actions.collect.execute(
      harness.context,
      {},
    );
    assert.deepEqual(result.completedScopes, [
      "feed:feed-parser-releases",
      "feed:generic-atom",
    ]);
    assert.equal(harness.submissions.length, 3);
    assert.deepEqual(apiRequests, [
      "/gh-api/repos/rowanmanning/feed-parser/releases/tags/v2.1.6",
      "/gh-api/repos/rowanmanning/feed-parser/releases/tags/v2.1.5",
    ]);

    const v216 = harness.submissions[0]?.items[0];
    assert.ok(v216);
    assert.deepEqual(v216.sourceKey, {
      namespace: "rss:feed-parser-releases",
      key: "id:tag:github.com,2008:Repository/670490677/v2.1.6",
    });
    assert.equal(v216.title, "v2.1.6 - Hotfix");
    assert.deepEqual(v216.sourcePublishedAt, {
      precision: "instant",
      value: "2026-09-10T08:00:00Z",
    });
    assert.deepEqual(v216.sourceModifiedAt, {
      precision: "instant",
      value: "2026-09-11T14:30:00Z",
    });
    assert.equal(v216.extensions.githubRelease?.releaseId, 385267999);
    assert.equal(v216.extensions.githubRelease?.tagName, "v2.1.6");
    assert.ok(
      v216.body?.markdown?.includes(
        "https://github.com/rowanmanning/feed-parser/commit/abc1234",
      ),
    );

    const v215 = harness.submissions[1]?.items[0];
    assert.ok(v215);
    assert.deepEqual(v215.sourceKey, {
      namespace: "rss:feed-parser-releases",
      key: "id:tag:github.com,2008:Repository/670490677/v2.1.5",
    });
    assert.equal(v215.title, "2.1.5");
    assert.deepEqual(v215.sourcePublishedAt, {
      precision: "instant",
      value: "2026-09-09T06:19:29Z",
    });
    assert.deepEqual(v215.sourceModifiedAt, {
      precision: "instant",
      value: "2026-09-09T06:19:29Z",
    });
    assert.equal(v215.extensions.feedId, "feed-parser-releases");
    assert.equal(v215.extensions.releaseId, 385267750);
    assert.equal(v215.extensions.tagName, "v2.1.5");
    assert.equal(v215.extensions.githubRelease?.releaseId, 385267750);
    assert.equal(v215.extensions.githubRelease?.tagName, "v2.1.5");
    assert.ok(v215.body?.markdown?.includes("Bug Fixes"));
    assert.ok(
      v215.body?.markdown?.includes(
        "https://github.com/rowanmanning/feed-parser/commit/9f0c1a2",
      ),
    );

    const generic = harness.submissions[2]?.items[0];
    assert.ok(generic);
    assert.equal(generic.extensions.githubRelease, undefined);

    // 2. Same-origin /repos/:owner/:repo/releases/tags/:tag auto-detection without githubApiBaseUrl
    apiRequests.length = 0;
    const sameOriginHarness = createTestHarness({
      config: {
        feeds: [
          {
            id: "feed-parser-releases",
            url: `${origin}/rowanmanning/feed-parser/releases.atom`,
          },
        ],
      },
    });
    await sourceAdapter.actions.collect.execute(sameOriginHarness.context, {});
    assert.deepEqual(apiRequests, [
      "/repos/rowanmanning/feed-parser/releases/tags/v2.1.6",
      "/repos/rowanmanning/feed-parser/releases/tags/v2.1.5",
    ]);
    assert.equal(
      sameOriginHarness.submissions[1]?.items[0]?.extensions.githubRelease
        ?.releaseId,
      385267750,
    );
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) =>
        error === undefined ? resolve() : reject(error),
      );
    });
  }
});

void test("preserves compatible stateSchema for incremental sync, baseline init, 304, feedIds selection, and partial failure reporting", async () => {
  let feedVersion = 1;
  let releaseApiAvailable = true;
  let simonHits = 0;
  let releaseFeedHits = 0;
  let releaseApiHits = 0;

  const server = createServer((request, response) => {
    const pathname = new URL(request.url ?? "/", "http://127.0.0.1").pathname;
    if (pathname === "/simon.atom") {
      simonHits += 1;
      const etag = `"simon-${feedVersion}"`;
      if (request.headers["if-none-match"] === etag) {
        response.writeHead(304, { etag });
        response.end();
        return;
      }
      response.writeHead(200, {
        "content-type": "application/atom+xml; charset=utf-8",
        etag,
      });
      const extraEntry =
        feedVersion >= 2
          ? `<entry>
      <id>https://simonwillison.net/2026/Nov/22/follow-up/</id>
      <title>Follow-up</title>
      <link rel="alternate" href="https://simonwillison.net/2026/Nov/22/follow-up/"/>
      <published>2026-11-22T10:00:00+00:00</published>
      <updated>2026-11-22T10:00:00+00:00</updated>
      <summary type="html"><![CDATA[<p>Follow-up paragraph.</p>]]></summary>
    </entry>`
          : "";
      response.end(
        `<?xml version="1.0" encoding="utf-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>https://simonwillison.net/tags/llms.atom</id>
  <title>Simon Willison</title>
  <updated>2026-11-22T10:00:00+00:00</updated>
  ${extraEntry}
  <entry>
    <id>https://simonwillison.net/2026/Nov/21/muru/</id>
    <title>Muru</title>
    <link rel="alternate" href="https://simonwillison.net/2026/Nov/21/muru/"/>
    <published>2026-11-21T23:56:28+00:00</published>
    <updated>2026-11-21T23:56:28+00:00</updated>
    <summary type="html"><![CDATA[<p>Muru baseline paragraph.</p>]]></summary>
  </entry>
</feed>`,
      );
      return;
    }
    if (pathname === "/rowanmanning/feed-parser/releases.atom") {
      releaseFeedHits += 1;
      const etag = `"fp-${feedVersion}"`;
      if (request.headers["if-none-match"] === etag) {
        response.writeHead(304, { etag });
        response.end();
        return;
      }
      response.writeHead(200, {
        "content-type": "application/atom+xml; charset=utf-8",
        etag,
      });
      const entries = [
        {
          id: "tag:github.com,2008:Repository/670490677/v2.1.5",
          title: "2.1.5",
          updated: "2026-09-09T06:19:29Z",
          link: "https://github.com/rowanmanning/feed-parser/releases/tag/v2.1.5",
          content: "2.1.5",
        },
      ];
      if (feedVersion >= 2) {
        entries.unshift({
          id: "tag:github.com,2008:Repository/670490677/v2.1.6",
          title: "v2.1.6",
          updated: "2026-09-11T14:30:00Z",
          link: "https://github.com/rowanmanning/feed-parser/releases/tag/v2.1.6",
          content: "2.1.6",
        });
      }
      response.end(
        buildGitHubReleasesAtom({
          feedUrl: `${origin}/rowanmanning/feed-parser/releases.atom`,
          entries,
        }),
      );
      return;
    }
    if (pathname === "/repos/rowanmanning/feed-parser/releases/tags/v2.1.5") {
      releaseApiHits += 1;
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: 385267750,
          tag_name: "v2.1.5",
          name: "2.1.5",
          published_at: "2026-09-09T06:19:29Z",
          html_url:
            "https://github.com/rowanmanning/feed-parser/releases/tag/v2.1.5",
          body: "### 2.1.5\n\n* fix ([abc](https://github.com/rowanmanning/feed-parser/commit/abc))",
          assets: [],
        }),
      );
      return;
    }
    if (pathname === "/repos/rowanmanning/feed-parser/releases/tags/v2.1.6") {
      releaseApiHits += 1;
      if (!releaseApiAvailable) {
        response.writeHead(500, { "content-type": "application/json" });
        response.end(JSON.stringify({ message: "Upstream error" }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          id: 385267999,
          tag_name: "v2.1.6",
          name: "v2.1.6",
          published_at: "2026-09-10T08:00:00Z",
          html_url:
            "https://github.com/rowanmanning/feed-parser/releases/tag/v2.1.6",
          body: "### v2.1.6\n\n* release 2.1.6",
          assets: [],
        }),
      );
      return;
    }
    response.writeHead(404);
    response.end();
  });

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  const origin = `http://127.0.0.1:${address.port}`;

  try {
    const harness = createTestHarness({
      config: {
        feeds: [
          { id: "simon-willison-llms", url: `${origin}/simon.atom` },
          {
            id: "feed-parser-releases",
            url: `${origin}/rowanmanning/feed-parser/releases.atom`,
          },
        ],
      },
    });

    // 1. Empty state first sync establishes baseline only without calling GitHub Release API
    const baseline = await sourceAdapter.actions.sync.execute(
      harness.context,
      {},
    );
    assert.deepEqual(baseline.initializedScopes, [
      "feed:simon-willison-llms",
      "feed:feed-parser-releases",
    ]);
    assert.equal(harness.submissions.length, 0);
    assert.equal(releaseApiHits, 0);

    // 2. Conditional 304 returns completed with zero submissions
    const notModified = await sourceAdapter.actions.sync.execute(
      harness.context,
      {},
    );
    assert.deepEqual(notModified.completedScopes, [
      "feed:simon-willison-llms",
      "feed:feed-parser-releases",
    ]);
    assert.equal(harness.submissions.length, 0);
    assert.equal(releaseApiHits, 0);

    // 3. New entry in both feeds, but feed-parser-releases API fails -> simon-willison-llms archives, run fails with specifics
    feedVersion = 2;
    releaseApiAvailable = false;
    let partialFailure: unknown;
    try {
      await sourceAdapter.actions.sync.execute(harness.context, {});
    } catch (error) {
      partialFailure = error;
    }
    assert.ok(isSourceAdapterActionError(partialFailure));
    assert.equal(harness.submissions.length, 1);
    assert.equal(
      harness.submissions[0]?.items[0]?.sourceKey.namespace,
      "rss:simon-willison-llms",
    );
    assert.equal(partialFailure.failure.code, "rss_collection_incomplete");
    assert.deepEqual(partialFailure.completedScopes, [
      "feed:simon-willison-llms",
    ]);
    assert.match(partialFailure.failure.message, /feed-parser-releases/u);
    assert.match(partialFailure.failure.message, /v2\.1\.6/u);

    // 4. Recovery via feedIds selection when API comes back
    releaseApiAvailable = true;
    const beforeRecovery = simonHits;
    const recovered = await sourceAdapter.actions.sync.execute(
      harness.context,
      { feedIds: ["feed-parser-releases"] },
    );
    assert.equal(simonHits, beforeRecovery);
    assert.deepEqual(recovered.completedScopes, ["feed:feed-parser-releases"]);
    assert.equal(harness.submissions.length, 2);
    assert.equal(
      harness.submissions[1]?.items[0]?.extensions.githubRelease?.releaseId,
      385267999,
    );

    // 5. Legacy state compatibility: old state without archivedFingerprint resumes cleanly
    const legacyState: IncrementalSyncState = {
      version: 1,
      scopes: {
        "feed-parser-releases": {
          scopeUrl: `${origin}/rowanmanning/feed-parser/releases.atom`,
          initializedAt: "2026-11-01T00:00:00.000Z",
          etag: '"fp-2"',
          entries: {
            "id:tag:github.com,2008:Repository/670490677/v2.1.5": {
              fingerprint: "legacy-atom-fingerprint",
              archivedCompleteness: "complete",
            },
            "id:tag:github.com,2008:Repository/670490677/v2.1.6": {
              fingerprint: "legacy-atom-fingerprint-2",
              archivedCompleteness: "complete",
            },
          },
        },
      },
    };
    const parsedLegacy = sourceAdapter.stateSchema?.safeParse(legacyState);
    assert.ok(parsedLegacy?.success);
    const legacyHarness = createTestHarness({
      config: {
        feeds: [
          {
            id: "feed-parser-releases",
            url: `${origin}/rowanmanning/feed-parser/releases.atom`,
          },
        ],
      },
      initialState: legacyState,
    });
    const legacySync = await sourceAdapter.actions.sync.execute(
      legacyHarness.context,
      {},
    );
    assert.deepEqual(legacySync.completedScopes, ["feed:feed-parser-releases"]);
    assert.equal(legacyHarness.submissions.length, 0);

    // Explicit collect with legacy state enriches v2.1.5 even when legacy archivedCompleteness was complete
    const beforeLegacyCollect = releaseFeedHits;
    const legacyCollect = await sourceAdapter.actions.collect.execute(
      legacyHarness.context,
      {},
    );
    assert.ok(releaseFeedHits > beforeLegacyCollect);
    assert.deepEqual(legacyCollect.completedScopes, [
      "feed:feed-parser-releases",
    ]);
    assert.equal(legacyHarness.submissions.length, 2);
    assert.equal(
      legacyHarness.submissions[1]?.items[0]?.extensions.githubRelease
        ?.releaseId,
      385267750,
    );
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) =>
        error === undefined ? resolve() : reject(error),
      );
    });
  }
});
