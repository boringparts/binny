import assert from "node:assert/strict";

type ProcessResult = {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
};

type Cli = (args: readonly string[]) => Promise<ProcessResult>;
type Compose = (args: readonly string[]) => Promise<ProcessResult>;
type BuiltinSourceControl = {
  readonly baseUrl: string;
  readonly requests: () => Promise<readonly { readonly path: string }[]>;
  readonly setBuiltinVersion: (version: 1 | 2) => Promise<void>;
  readonly setCrossBinPaperVersion: (version: 1 | 2) => Promise<void>;
};

type BuiltinAdapterId =
  | "ithome"
  | "36kr"
  | "cnbeta"
  | "sina-tech"
  | "cnbc-tech"
  | "meta"
  | "arxiv"
  | "github-releases"
  | "sec-edgar"
  | "bis"
  | "eu-ai-act"
  | "cisa-kev";

type BuiltinAdapterDefinition = {
  readonly adapterId: BuiltinAdapterId;
  readonly batch: 1 | 2;
  readonly binId: string;
  readonly identityId: string;
  readonly runtimeService: string;
  readonly sourceAdapterId: string;
  readonly config: (origin: string) => unknown;
  readonly syncParams: Readonly<Record<string, unknown>>;
};

type RegisteredBin = {
  readonly id: string;
  readonly sourceAdapterId: string;
  readonly sourceAdapterVersion: string;
};

type ArchiveSourceKey = {
  readonly namespace: string;
  readonly key: string;
};

type ArchiveSourceTime = {
  readonly precision: string;
  readonly value: string;
  readonly timeZone?: string;
};

type ArchiveState = {
  readonly title: string | null;
  readonly sourcePublishedAt: ArchiveSourceTime | null;
  readonly sourceModifiedAt: ArchiveSourceTime | null;
  readonly extensions: Record<string, unknown>;
  readonly body?: { readonly markdown?: string; readonly text?: string };
  readonly resources?: readonly { readonly resourceId: string }[];
};

type ArchiveItemRead = {
  readonly itemId: string;
  readonly sourceKey: ArchiveSourceKey;
  readonly views: readonly {
    readonly binId: string;
    readonly revisionId: string;
    readonly state: ArchiveState;
  }[];
  readonly revisions: readonly { readonly revisionId: string }[];
};

type ArchiveRevisionRead = {
  readonly revisionId: string;
  readonly itemId: string;
  readonly state: ArchiveState;
};

type BuiltinRun = {
  readonly runId: string;
  readonly binId: string;
  readonly action: string;
  readonly status: string;
  readonly result?: {
    readonly commits?: readonly {
      readonly items: readonly {
        readonly itemId: string;
        readonly revisionId: string;
      }[];
    }[];
    readonly output?: unknown;
    readonly error?: {
      readonly code?: string;
      readonly message?: string;
    } | null;
  };
};

type RuntimeManifest = {
  readonly id?: unknown;
  readonly version?: unknown;
  readonly extensionsSchema?: {
    readonly additionalProperties?: unknown;
    readonly properties?: Record<string, { readonly description?: unknown }>;
  };
};

type ExpectedSyncedItem = {
  readonly namespace: string;
  readonly key?: string;
  readonly keyPattern?: RegExp;
  readonly title: string;
  readonly bodyPattern: RegExp;
  readonly expectPdfResource?: boolean;
  readonly verifyState: (state: ArchiveState, origin: string) => void;
};

const publicFactKeys = new Set([
  "title",
  "sourcePublishedAt",
  "sourceModifiedAt",
]);

const adapters: readonly BuiltinAdapterDefinition[] = [
  {
    adapterId: "ithome",
    batch: 1,
    binId: "binny-builtin-ithome",
    identityId: "binny-builtin-ithome-identity",
    runtimeService: "runtime-builtin-ithome",
    sourceAdapterId: "ithome",
    config: (origin) => ({
      rssUrl: `${origin}/ithome/rss.xml`,
    }),
    syncParams: {},
  },
  {
    adapterId: "36kr",
    batch: 1,
    binId: "binny-builtin-36kr",
    identityId: "binny-builtin-36kr-identity",
    runtimeService: "runtime-builtin-36kr",
    sourceAdapterId: "36kr",
    config: (origin) => ({
      newsflash: {
        enabled: true,
        rssUrl: `${origin}/36kr/feed-newsflash`,
      },
      technology: {
        enabled: true,
        listUrl: `${origin}/36kr/technology`,
      },
    }),
    syncParams: { scopes: ["newsflash", "technology"] },
  },
  {
    adapterId: "cnbeta",
    batch: 1,
    binId: "binny-builtin-cnbeta",
    identityId: "binny-builtin-cnbeta-identity",
    runtimeService: "runtime-builtin-cnbeta",
    sourceAdapterId: "cnbeta",
    config: (origin) => ({
      rssUrl: `${origin}/cnbeta/backend.php`,
    }),
    syncParams: {},
  },
  {
    adapterId: "sina-tech",
    batch: 1,
    binId: "binny-builtin-sina-tech",
    identityId: "binny-builtin-sina-tech-identity",
    runtimeService: "runtime-builtin-sina-tech",
    sourceAdapterId: "sina-tech",
    config: (origin) => ({
      rollUrl: `${origin}/sina-tech/roll`,
    }),
    syncParams: {},
  },
  {
    adapterId: "cnbc-tech",
    batch: 1,
    binId: "binny-builtin-cnbc-tech",
    identityId: "binny-builtin-cnbc-tech-identity",
    runtimeService: "runtime-builtin-cnbc-tech",
    sourceAdapterId: "cnbc-tech",
    config: (origin) => ({
      rssUrl: `${origin}/cnbc-tech/rss.xml`,
    }),
    syncParams: {},
  },
  {
    adapterId: "meta",
    batch: 1,
    binId: "binny-builtin-meta",
    identityId: "binny-builtin-meta-identity",
    runtimeService: "runtime-builtin-meta",
    sourceAdapterId: "meta",
    config: (origin) => ({
      newsroom: {
        enabled: true,
        rssUrl: `${origin}/meta/news/feed/`,
      },
      aiBlog: {
        enabled: true,
        listUrl: `${origin}/meta/ai/blog/`,
      },
    }),
    syncParams: { scopes: ["newsroom", "ai-blog"] },
  },
  {
    adapterId: "arxiv",
    batch: 2,
    binId: "binny-builtin-arxiv",
    identityId: "binny-builtin-arxiv-identity",
    runtimeService: "runtime-builtin-arxiv",
    sourceAdapterId: "arxiv",
    config: (origin) => ({
      feedUrl: `${origin}/arxiv/rss/cs.AI`,
      arxivBaseUrl: origin,
      preferHtml: true,
      includePdfWithHtml: true,
    }),
    syncParams: {},
  },
  {
    adapterId: "github-releases",
    batch: 2,
    binId: "binny-builtin-github-releases",
    identityId: "binny-builtin-github-releases-identity",
    runtimeService: "runtime-builtin-github-releases",
    sourceAdapterId: "github-releases",
    config: (origin) => ({
      repositories: [
        {
          repository: "vllm-project/vllm",
          atomUrl: `${origin}/github-releases/vllm-project/vllm/releases.atom`,
          apiBaseUrl: `${origin}/github-releases/api`,
        },
      ],
      apiBaseUrl: `${origin}/github-releases/api`,
    }),
    syncParams: {},
  },
  {
    adapterId: "sec-edgar",
    batch: 2,
    binId: "binny-builtin-sec-edgar",
    identityId: "binny-builtin-sec-edgar-identity",
    runtimeService: "runtime-builtin-sec-edgar",
    sourceAdapterId: "sec-edgar",
    config: (origin) => ({
      organization: "Binny Acceptance Suite",
      contactEmail: "acceptance@example.org",
      formTypes: ["S-1"],
      atomFeedUrls: [`${origin}/sec-edgar/atom/s1.xml`],
      companies: [
        {
          cik: "0001045810",
          name: "NVIDIA CORP",
          formTypes: ["8-K"],
        },
      ],
      secBaseUrl: origin,
      submissionsBaseUrl: origin,
      archivesBaseUrl: origin,
      includeExhibits: true,
    }),
    syncParams: {},
  },
  {
    adapterId: "bis",
    batch: 2,
    binId: "binny-builtin-bis",
    identityId: "binny-builtin-bis-identity",
    runtimeService: "runtime-builtin-bis",
    sourceAdapterId: "bis",
    config: (origin) => ({
      federalRegister: {
        enabled: true,
        documentsUrl: `${origin}/api/v1/documents.json?agency=bis`,
      },
      pressReleases: {
        enabled: true,
        listUrl: `${origin}/bis/news-updates`,
      },
    }),
    syncParams: { scopes: ["federal-register", "press-releases"] },
  },
  {
    adapterId: "eu-ai-act",
    batch: 2,
    binId: "binny-builtin-eu-ai-act",
    identityId: "binny-builtin-eu-ai-act-identity",
    runtimeService: "runtime-builtin-eu-ai-act",
    sourceAdapterId: "eu-ai-act",
    config: (origin) => ({
      rssUrl: `${origin}/eu-ai-act/en/rss.xml`,
      pressCornerBaseUrl: `${origin}/eu-ai-act/presscorner`,
    }),
    syncParams: {},
  },
  {
    adapterId: "cisa-kev",
    batch: 2,
    binId: "binny-builtin-cisa-kev",
    identityId: "binny-builtin-cisa-kev-identity",
    runtimeService: "runtime-builtin-cisa-kev",
    sourceAdapterId: "cisa-kev",
    config: (origin) => ({
      catalogUrl: `${origin}/cisa-kev/kev.json`,
    }),
    syncParams: {},
  },
];

function data<T>(result: ProcessResult, variant: string): T {
  assert.equal(result.code, 0, result.stderr || result.stdout);
  const wire = JSON.parse(result.stdout) as {
    readonly kind: string;
    readonly variant: string;
    readonly data: T;
  };
  assert.equal(wire.kind, "data");
  assert.equal(wire.variant, variant);
  return wire.data;
}

async function wait(milliseconds: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

function committedItems(
  run: BuiltinRun,
): readonly { readonly itemId: string; readonly revisionId: string }[] {
  return (run.result?.commits ?? []).flatMap((commit) => commit.items);
}

async function waitForRegistration(
  baseUrl: string,
  binId: string,
  fetchRegisteredBin: (
    baseUrl: string,
    binId: string,
  ) => Promise<RegisteredBin>,
): Promise<RegisteredBin> {
  return await fetchRegisteredBin(baseUrl, binId);
}

async function runtimeManifest(
  compose: Compose,
  service: string,
): Promise<RuntimeManifest> {
  const result = await compose([
    "exec",
    "--no-TTY",
    service,
    "node",
    "--input-type=module",
    "-e",
    'const response=await fetch("http://127.0.0.1:8080/manifest"); if(!response.ok)process.exit(1); const payload=await response.json(); if(!payload.sourceAdapter)process.exit(1); console.log(JSON.stringify(payload.sourceAdapter));',
  ]);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout) as RuntimeManifest;
}

function assertManifest(
  adapter: BuiltinAdapterDefinition,
  manifest: RuntimeManifest,
): void {
  assert.equal(manifest.id, adapter.sourceAdapterId);
  assert.ok(
    typeof manifest.version === "string" && manifest.version.length > 0,
    `${adapter.adapterId} manifest missing version.`,
  );
  const schema = manifest.extensionsSchema;
  assert.ok(schema, `${adapter.adapterId} manifest missing extensionsSchema.`);
  assert.equal(
    schema.additionalProperties,
    false,
    `${adapter.adapterId} extensionsSchema must forbid additionalProperties.`,
  );
  assert.ok(
    schema.properties,
    `${adapter.adapterId} extensionsSchema missing properties.`,
  );
  for (const [key, field] of Object.entries(schema.properties)) {
    assert.equal(
      publicFactKeys.has(key),
      false,
      `${adapter.adapterId} extensionsSchema must not duplicate ${key}.`,
    );
    assert.ok(
      typeof field.description === "string" && field.description.length > 0,
      `${adapter.adapterId} extension ${key} needs a runtime description.`,
    );
  }
}

async function runAction(
  binId: string,
  action: "sync" | "collect",
  params: unknown,
  cli: Cli,
  expectedStatus: "completed" | "failed" = "completed",
): Promise<BuiltinRun> {
  const triggered = data<{ readonly runId: string; readonly status: string }>(
    await cli([
      "run",
      "trigger",
      binId,
      action,
      "--params",
      JSON.stringify(params),
    ]),
    "triggered",
  );
  assert.equal(triggered.status, "queued");

  const deadline = Date.now() + 60_000;
  let latest: BuiltinRun | undefined;
  while (Date.now() < deadline) {
    latest = data<BuiltinRun>(
      await cli(["run", "get", binId, triggered.runId]),
      "found",
    );
    if (latest.status === "completed" || latest.status === "failed") break;
    await wait(100);
  }
  assert.ok(latest, `Timed out waiting for ${action} on ${binId}.`);
  assert.equal(
    latest.status,
    expectedStatus,
    `${binId} ${action} expected ${expectedStatus}, got ${latest.status}: ${JSON.stringify(latest.result?.error)}`,
  );
  return latest;
}

async function readItem(itemId: string, cli: Cli): Promise<ArchiveItemRead> {
  return data<ArchiveItemRead>(await cli(["archive", "item", itemId]), "found");
}

async function readRevision(
  revisionId: string,
  cli: Cli,
): Promise<ArchiveRevisionRead> {
  return data<ArchiveRevisionRead>(
    await cli(["archive", "revision", revisionId]),
    "found",
  );
}

function currentView(
  item: ArchiveItemRead,
  binId: string,
): ArchiveItemRead["views"][number] {
  const view = item.views.find((candidate) => candidate.binId === binId);
  assert.ok(
    view !== undefined,
    `Archive item ${item.itemId} missing view for ${binId}.`,
  );
  return view;
}

function expectedSyncedItems(
  adapterId: BuiltinAdapterId,
): readonly ExpectedSyncedItem[] {
  switch (adapterId) {
    case "ithome":
      return [
        {
          namespace: "ithome:article",
          key: "urn:ithome:1031142",
          title: "ITHome Full RSS Article 1031142",
          bodyPattern: /zero detail page fetches are needed/u,
          verifyState(state, origin) {
            assert.equal(state.sourcePublishedAt?.precision, "instant");
            assert.equal(
              Date.parse(state.sourcePublishedAt?.value ?? ""),
              Date.parse("2026-11-09T08:15:00+08:00"),
            );
            assert.equal(state.extensions.bodySource, "rss-content");
            assert.equal(state.extensions.articleId, "1031142");
            assert.equal(
              state.extensions.canonicalUrl,
              `${origin}/ithome/1031142.htm`,
            );
          },
        },
        {
          namespace: "ithome:article",
          key: "urn:ithome:1031143",
          title: "ITHome Truncated Article 1031143",
          bodyPattern: /HTML fallback extraction/u,
          verifyState(state, origin) {
            assert.equal(state.sourcePublishedAt?.precision, "instant");
            assert.equal(
              Date.parse(state.sourcePublishedAt?.value ?? ""),
              Date.parse("2026-11-09T09:30:00+08:00"),
            );
            assert.equal(state.extensions.bodySource, "article-html");
            assert.equal(state.extensions.articleId, "1031143");
            assert.equal(
              state.extensions.canonicalUrl,
              `${origin}/ithome/1031143.htm`,
            );
          },
        },
      ];
    case "36kr":
      return [
        {
          namespace: "36kr:newsflash",
          key: "3001002",
          title: "36Kr Newsflash 3001002",
          bodyPattern: /36Kr fast newsflash full text for 3001002/u,
          verifyState(state, origin) {
            assert.equal(state.sourcePublishedAt?.precision, "instant");
            assert.equal(
              Date.parse(state.sourcePublishedAt?.value ?? ""),
              Date.parse("2026-11-09T09:15:00+08:00"),
            );
            assert.equal(state.extensions.itemType, "newsflash");
            assert.equal(state.extensions.itemId, "3001002");
            assert.equal(
              state.extensions.canonicalUrl,
              `${origin}/newsflashes/3001002`,
            );
          },
        },
        {
          namespace: "36kr:article",
          key: "3002002",
          title: "36Kr Tech Article 3002002",
          bodyPattern: /36Kr technology long-form article 3002002/u,
          verifyState(state, origin) {
            assert.equal(state.sourcePublishedAt?.precision, "instant");
            assert.equal(
              Date.parse(state.sourcePublishedAt?.value ?? ""),
              Date.parse("2026-11-09T10:20:00+08:00"),
            );
            assert.equal(state.extensions.itemType, "article");
            assert.equal(state.extensions.itemId, "3002002");
            assert.equal(state.extensions.canonicalUrl, `${origin}/p/3002002`);
          },
        },
      ];
    case "cnbeta":
      return [
        {
          namespace: "cnbeta:article",
          key: "1587631",
          title: "cnBeta Tech Article 1587631",
          bodyPattern: /cnBeta substantial body paragraph two/u,
          verifyState(state, origin) {
            assert.equal(state.sourcePublishedAt?.precision, "instant");
            assert.equal(
              Date.parse(state.sourcePublishedAt?.value ?? ""),
              Date.parse("2026-11-09T11:00:00+08:00"),
            );
            assert.equal(state.extensions.articleId, "1587631");
            assert.equal(state.extensions.source, "cnBeta E2E");
            assert.equal(
              state.extensions.canonicalUrl,
              `${origin}/cnbeta/articles/tech/1587631.htm`,
            );
          },
        },
      ];
    case "sina-tech":
      return [
        {
          namespace: "sina-tech:article",
          key: "niz1002",
          title: "Sina Tech Article 1002",
          bodyPattern: /Sina Tech substantial body paragraph two/u,
          verifyState(state, origin) {
            assert.equal(state.sourcePublishedAt?.precision, "instant");
            assert.equal(
              Date.parse(state.sourcePublishedAt?.value ?? ""),
              Date.parse("2026-11-09T12:30:00+08:00"),
            );
            assert.equal(state.extensions.publishId, "niz1002");
            assert.equal(
              state.extensions.canonicalUrl,
              `${origin}/sina-tech/doc-iniz1002.shtml`,
            );
          },
        },
      ];
    case "cnbc-tech":
      return [
        {
          namespace: "cnbc-tech",
          key: "108001002",
          title: "CNBC Tech Free Story 108001002",
          bodyPattern:
            /Second substantial paragraph confirming free public access/u,
          verifyState(state, origin) {
            assert.equal(state.sourcePublishedAt?.precision, "instant");
            assert.equal(
              Date.parse(state.sourcePublishedAt?.value ?? ""),
              Date.parse("2026-11-09T14:00:00Z"),
            );
            assert.equal(state.sourceModifiedAt?.precision, "instant");
            assert.equal(
              Date.parse(state.sourceModifiedAt?.value ?? ""),
              Date.parse("2026-11-09T16:00:00Z"),
            );
            assert.equal(state.extensions.isAccessibleForFree, true);
            assert.equal(state.extensions.guid, "108001002");
            assert.equal(
              state.extensions.canonicalUrl,
              `${origin}/cnbc-tech/2026/11/09/free-tech-story.html`,
            );
          },
        },
      ];
    case "meta":
      return [
        {
          namespace: "meta:newsroom",
          title: "Meta Newsroom AI Update 2",
          bodyPattern: /Meta Newsroom RSS full content paragraph two/u,
          verifyState(state) {
            assert.equal(state.sourcePublishedAt?.precision, "instant");
            assert.equal(
              Date.parse(state.sourcePublishedAt?.value ?? ""),
              Date.parse("2026-11-09T10:00:00Z"),
            );
            assert.equal(state.extensions.scope, "newsroom");
            assert.equal(state.extensions.bodySource, "rss-content");
          },
        },
        {
          namespace: "meta:ai-blog",
          title: "Meta AI Blog Eval Post",
          bodyPattern: /reproducible benchmark evaluation results/u,
          verifyState(state) {
            assert.equal(state.sourcePublishedAt?.precision, "day");
            assert.equal(state.sourcePublishedAt?.value, "2026-11-09");
            assert.equal(state.extensions.scope, "ai-blog");
            assert.equal(state.extensions.bodySource, "article-html");
          },
        },
      ];
    case "arxiv":
      return [
        {
          namespace: "arxiv",
          key: "2611.00456",
          title: "Synthetic arXiv Paper 2611.00456",
          bodyPattern:
            /Substantial full-text LaTeXML content for 2611\.00456v1/u,
          expectPdfResource: true,
          verifyState(state) {
            assert.equal(state.sourcePublishedAt?.precision, "instant");
            assert.equal(
              Date.parse(state.sourcePublishedAt?.value ?? ""),
              Date.parse("2026-11-09T08:00:00Z"),
            );
            assert.equal(state.sourceModifiedAt, null);
            assert.equal(state.extensions.arxivId, "2611.00456");
            assert.equal(state.extensions.paperVersion, "v1");
            assert.equal(state.extensions.fullTextFormat, "html");
            assert.equal(state.extensions.pdfPageCount, 1);
          },
        },
      ];
    case "github-releases":
      return [
        {
          namespace: "github-releases",
          key: "vllm-project/vllm#9001002",
          title: "vLLM v0.9.1 Release",
          bodyPattern: /Kernel performance improvements in v0\.9\.1/u,
          verifyState(state) {
            assert.equal(state.sourcePublishedAt?.precision, "instant");
            assert.equal(
              Date.parse(state.sourcePublishedAt?.value ?? ""),
              Date.parse("2026-11-09T14:00:00Z"),
            );
            assert.equal(state.sourceModifiedAt?.precision, "instant");
            assert.equal(
              Date.parse(state.sourceModifiedAt?.value ?? ""),
              Date.parse("2026-11-09T15:30:00Z"),
            );
            assert.equal(state.extensions.tagName, "v0.9.1");
            assert.equal(state.extensions.releaseId, 9001002);
            assert.deepEqual(state.extensions.assetNames, ["vllm-0.9.1.whl"]);
          },
        },
      ];
    case "sec-edgar":
      return [
        {
          namespace: "sec-edgar",
          key: "0001193125-26-000102",
          title: "S-1 - Example AI Corp (0001193125-26-000102)",
          bodyPattern: /Substantial S-1 prospectus disclosure text/u,
          verifyState(state) {
            assert.equal(state.sourcePublishedAt?.precision, "instant");
            assert.equal(state.sourcePublishedAt?.timeZone, "America/New_York");
            assert.equal(state.extensions.formType, "S-1");
            assert.equal(state.extensions.entryMode, "offerings");
          },
        },
        {
          namespace: "sec-edgar",
          key: "0001045810-26-000202",
          title: "8-K - NVIDIA CORP (0001045810-26-000202)",
          bodyPattern: /Item 2\.02 Results of Operations/u,
          verifyState(state) {
            assert.equal(state.sourcePublishedAt?.precision, "instant");
            assert.equal(state.sourcePublishedAt?.timeZone, "America/New_York");
            assert.equal(state.extensions.formType, "8-K");
            assert.equal(state.extensions.entryMode, "company");
            assert.deepEqual(state.extensions.archivedExhibitNames, [
              "ex991.htm",
            ]);
          },
        },
        {
          namespace: "sec-edgar-file",
          key: "0001045810-26-000202/ex991.htm",
          title:
            "EX-99.1 - PRESS RELEASE (NVIDIA CORP 8-K 0001045810-26-000202)",
          bodyPattern: /substantive Exhibit 99\.1 earnings press release/u,
          verifyState(state) {
            assert.equal(state.extensions.recordKind, "exhibit");
            assert.equal(state.extensions.documentType, "EX-99.1");
          },
        },
      ];
    case "bis":
      return [
        {
          namespace: "bis:federal-register",
          key: "2026-00789",
          title: "Advanced Computing Export Controls Final Rule",
          bodyPattern: /parsed directly from structured XML/u,
          expectPdfResource: true,
          verifyState(state) {
            assert.equal(state.sourcePublishedAt?.precision, "day");
            assert.equal(state.sourcePublishedAt?.value, "2026-11-09");
            assert.equal(
              state.extensions.entryType,
              "federal-register-document",
            );
            assert.equal(state.extensions.documentNumber, "2026-00789");
            assert.equal(state.extensions.effectiveDate, "2026-12-01");
            assert.equal(state.extensions.commentsCloseDate, "2026-12-15");
          },
        },
        {
          namespace: "bis:press-release",
          keyPattern: /\/bis\/press-release\/ai-export-update$/u,
          title: "BIS Announces AI Export Controls Rule",
          bodyPattern: /cites Federal Register Document 2026-00789/u,
          expectPdfResource: true,
          verifyState(state) {
            assert.equal(state.sourcePublishedAt?.precision, "day");
            assert.equal(state.sourcePublishedAt?.value, "2026-11-09");
            assert.equal(state.extensions.entryType, "press-release");
          },
        },
      ];
    case "eu-ai-act":
      return [
        {
          namespace: "eu-ai-act:news",
          key: "eu-ai-act/en/news/ai-office-update",
          title: "AI Act enforcement guidelines published",
          bodyPattern: /general-purpose AI governance/u,
          verifyState(state) {
            assert.equal(state.sourcePublishedAt?.precision, "instant");
            assert.equal(
              Date.parse(state.sourcePublishedAt?.value ?? ""),
              Date.parse("2026-11-09T10:00:00Z"),
            );
            assert.equal(state.extensions.itemKind, "news_report");
            assert.equal(state.extensions.publishedDate, "2026-11-09");
            assert.equal(state.extensions.effectiveDate, "2026-08-02");
            assert.deepEqual(state.extensions.linkedPressReleaseNumbers, [
              "IP/26/1714",
            ]);
          },
        },
        {
          namespace: "eu-ai-act:press-release",
          key: "IP/26/1714:en",
          title: "Commission advances AI Act enforcement framework",
          bodyPattern: /official Commission press release PDF body/u,
          expectPdfResource: true,
          verifyState(state) {
            assert.equal(state.sourcePublishedAt?.precision, "day");
            assert.equal(state.sourcePublishedAt?.value, "2026-11-09");
            assert.equal(state.extensions.itemKind, "press_release");
            assert.equal(state.extensions.officialDocumentNumber, "IP/26/1714");
            assert.equal(state.extensions.pdfPageCount, 1);
          },
        },
      ];
    case "cisa-kev":
      return [
        {
          namespace: "cisa-kev",
          key: "CVE-2026-0001",
          title: "CVE-2026-0001: EdgeGateway Authentication Bypass",
          bodyPattern: /Upgrade to firmware 4\.2\.1 immediately/u,
          verifyState(state) {
            assert.equal(state.sourcePublishedAt?.precision, "day");
            assert.equal(state.sourcePublishedAt?.value, "2026-11-08");
            assert.equal(state.sourceModifiedAt, null);
            assert.equal(state.extensions.kevStatus, "active");
            assert.equal(state.extensions.changeType, "modified");
            assert.ok(
              Array.isArray(state.extensions.changedFields) &&
                state.extensions.changedFields.length > 0,
            );
          },
        },
        {
          namespace: "cisa-kev",
          key: "CVE-2026-0003",
          title: "CVE-2026-0003: CloudCore Remote Code Execution",
          bodyPattern: /Deserialization vulnerability allows remote RCE/u,
          verifyState(state) {
            assert.equal(state.sourcePublishedAt?.precision, "day");
            assert.equal(state.sourcePublishedAt?.value, "2026-11-09");
            assert.equal(state.extensions.kevStatus, "active");
            assert.equal(state.extensions.changeType, "added");
            assert.equal(state.extensions.knownRansomwareCampaignUse, "Known");
          },
        },
        {
          namespace: "cisa-kev",
          key: "CVE-2026-0002",
          title: "CVE-2026-0002: RouterOS Buffer Overflow",
          bodyPattern: /removed \(no longer listed in CISA KEV catalog\)/u,
          verifyState(state) {
            assert.equal(state.sourcePublishedAt?.precision, "day");
            assert.equal(state.sourcePublishedAt?.value, "2026-11-08");
            assert.equal(state.extensions.kevStatus, "removed");
            assert.equal(state.extensions.changeType, "removed");
          },
        },
      ];
  }
}

function buildSearchTimeWindow(
  sourceTime: unknown,
): Record<string, unknown> | undefined {
  if (
    typeof sourceTime !== "object" ||
    sourceTime === null ||
    !("precision" in sourceTime) ||
    !("value" in sourceTime) ||
    typeof (sourceTime as { value?: unknown }).value !== "string"
  ) {
    return undefined;
  }
  const { precision, value, timeZone } = sourceTime as {
    readonly precision: string;
    readonly value: string;
    readonly timeZone?: string;
  };
  if (precision === "instant") {
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) return undefined;
    return {
      field: "sourcePublishedAt",
      from: new Date(ms - 1000).toISOString(),
      until: new Date(ms + 1000).toISOString(),
      review: "certain",
    };
  }
  if (precision === "day" && /^\d{4}-\d{2}-\d{2}$/u.test(value)) {
    const [y, m, d] = value.split("-").map(Number);
    // Bare day dates lack a timezone so Archive Search treats [D-1, D+2) UTC
    // as the narrowest window where review="certain" holds across UTC-12..+14.
    const fromDate =
      typeof timeZone === "string" && timeZone.length > 0
        ? value
        : new Date(Date.UTC(y!, m! - 1, d! - 1)).toISOString().slice(0, 10);
    const untilDate = new Date(
      Date.UTC(
        y!,
        m! - 1,
        typeof timeZone === "string" && timeZone.length > 0 ? d! + 1 : d! + 2,
      ),
    )
      .toISOString()
      .slice(0, 10);
    return {
      field: "sourcePublishedAt",
      from: fromDate,
      until: untilDate,
      timeZone:
        typeof timeZone === "string" && timeZone.length > 0 ? timeZone : "UTC",
      review: "certain",
    };
  }
  return undefined;
}

async function verifyArchiveSearchAndBatchRead(
  binId: string,
  expectedItems: readonly {
    readonly itemId: string;
    readonly revisionId: string;
    readonly title: string;
    readonly bodyPattern: RegExp;
    readonly expectPdfResource?: boolean;
    readonly sourcePublishedAt?: unknown;
  }[],
  cli: Cli,
): Promise<void> {
  const search = data<{
    readonly results: readonly {
      readonly itemId: string;
      readonly title: string | null;
      readonly matches: readonly {
        readonly binId: string;
        readonly revisionId: string;
        readonly archiveSeq: string;
      }[];
    }[];
  }>(
    await cli([
      "archive",
      "search",
      "--query",
      JSON.stringify({ bins: [binId], limit: 50 }),
    ]),
    "found",
  );

  for (const expected of expectedItems) {
    const timeWindow = buildSearchTimeWindow(expected.sourcePublishedAt);
    if (timeWindow === undefined) continue;
    const windowed = data<{
      readonly results: readonly {
        readonly itemId: string;
        readonly matches: readonly {
          readonly binId: string;
          readonly revisionId: string;
        }[];
      }[];
    }>(
      await cli([
        "archive",
        "search",
        "--query",
        JSON.stringify({ bins: [binId], timeWindow, limit: 50 }),
      ]),
      "found",
    );
    const windowedHit = windowed.results.find(
      (candidate) => candidate.itemId === expected.itemId,
    );
    assert.ok(
      windowedHit?.matches.some(
        (m) => m.binId === binId && m.revisionId === expected.revisionId,
      ),
      `timeWindow search for ${binId} missed ${expected.itemId} (${JSON.stringify(timeWindow)}).`,
    );
    break;
  }

  const references = expectedItems.map((expected) => {
    const hit = search.results.find(
      (candidate) => candidate.itemId === expected.itemId,
    );
    assert.ok(
      hit !== undefined,
      `archive search for ${binId} did not return item ${expected.itemId}.`,
    );
    const match = hit.matches.find(
      (candidate) =>
        candidate.binId === binId &&
        candidate.revisionId === expected.revisionId,
    );
    assert.ok(
      match !== undefined,
      `archive search for ${binId} missed revision ${expected.revisionId} on ${expected.itemId}.`,
    );
    return {
      itemId: hit.itemId,
      binId: match.binId,
      revisionId: match.revisionId,
      archiveSeq: match.archiveSeq,
    };
  });

  const batchRead = data<{
    readonly results: readonly {
      readonly index: number;
      readonly status: string;
      readonly revision?: {
        readonly revisionId: string;
        readonly state: ArchiveState;
      };
      readonly resources?: readonly {
        readonly resourceId: string;
        readonly status: string;
      }[];
    }[];
  }>(
    await cli([
      "archive",
      "batch-read",
      "--references",
      JSON.stringify(references),
    ]),
    "read",
  );

  assert.equal(batchRead.results.length, expectedItems.length);
  for (const [index, expected] of expectedItems.entries()) {
    const entry = batchRead.results[index];
    assert.ok(entry !== undefined);
    assert.equal(entry.index, index);
    assert.equal(entry.status, "readable");
    assert.equal(entry.revision?.revisionId, expected.revisionId);
    assert.equal(entry.revision?.state.title, expected.title);
    const bodyText =
      entry.revision?.state.body?.markdown ??
      entry.revision?.state.body?.text ??
      "";
    assert.ok(bodyText.length > 0);
    assert.match(bodyText, expected.bodyPattern);
    if (expected.expectPdfResource) {
      assert.ok(
        (entry.resources ?? []).some((res) => res.status === "available"),
        `${binId} expected available uploaded PDF resource in batch-read for ${expected.title}.`,
      );
    }
  }
}

async function verifyOutgoingRelation(
  itemId: string,
  binId: string,
  expectedRelationName: string,
  expectedTargetKey: string,
  cli: Cli,
): Promise<void> {
  const relationsPage = data<{
    readonly relations: readonly {
      readonly status: string;
      readonly state?: {
        readonly name: string;
        readonly to?: {
          readonly sourceKey?: ArchiveSourceKey;
        };
      };
    }[];
  }>(
    await cli([
      "archive",
      "relations",
      itemId,
      "--bin",
      binId,
      "--direction",
      "outgoing",
      "--limit",
      "20",
    ]),
    "found",
  );
  assert.ok(
    relationsPage.relations.some(
      (rel) =>
        rel.status === "observed" &&
        rel.state?.name === expectedRelationName &&
        rel.state.to?.sourceKey?.key === expectedTargetKey,
    ),
    `${binId} item ${itemId} missing outgoing relation ${expectedRelationName} -> ${expectedTargetKey}: ${JSON.stringify(relationsPage.relations)}`,
  );
}

async function runAdapterPostSyncChecks(options: {
  readonly adapter: BuiltinAdapterDefinition;
  readonly matchedItems: ReadonlyMap<
    ExpectedSyncedItem,
    {
      readonly itemId: string;
      readonly revisionId: string;
      readonly item: ArchiveItemRead;
    }
  >;
  readonly origin: string;
  readonly cli: Cli;
}): Promise<void> {
  const { adapter, matchedItems, origin, cli } = options;

  if (adapter.adapterId === "ithome") {
    const collectRun = await runAction(
      adapter.binId,
      "collect",
      { itemUrls: [`${origin}/ithome/1031141.htm`] },
      cli,
    );
    const items = committedItems(collectRun);
    assert.equal(items.length, 1);
    const collected = await readItem(items[0]!.itemId, cli);
    assert.equal(
      currentView(collected, adapter.binId).state.title,
      "ITHome Baseline Article 1031141",
    );
    return;
  }

  if (adapter.adapterId === "arxiv") {
    const entry = [...matchedItems.values()][0]!;
    const collectV2 = await runAction(
      adapter.binId,
      "collect",
      { arxivIds: ["2611.00456v2"] },
      cli,
    );
    const items = committedItems(collectV2);
    assert.equal(items.length, 1);
    assert.equal(items[0]!.itemId, entry.itemId);
    assert.notEqual(items[0]!.revisionId, entry.revisionId);
    const updatedItem = await readItem(entry.itemId, cli);
    const v2State = currentView(updatedItem, adapter.binId).state;
    assert.equal(v2State.extensions.paperVersion, "v2");
    assert.equal(v2State.sourceModifiedAt?.precision, "instant");
    assert.equal(
      Date.parse(v2State.sourceModifiedAt?.value ?? ""),
      Date.parse("2026-11-10T10:00:00Z"),
    );
    return;
  }

  if (adapter.adapterId === "sec-edgar") {
    const filingEntry = [...matchedItems.entries()].find(
      ([expected]) => expected.key === "0001045810-26-000202",
    );
    assert.ok(filingEntry !== undefined);
    await verifyOutgoingRelation(
      filingEntry[1].itemId,
      adapter.binId,
      "filing_exhibit",
      "0001045810-26-000202/ex991.htm",
      cli,
    );
    return;
  }

  if (adapter.adapterId === "bis") {
    const pressReleaseEntry = [...matchedItems.entries()].find(
      ([expected]) => expected.namespace === "bis:press-release",
    );
    assert.ok(pressReleaseEntry !== undefined);
    await verifyOutgoingRelation(
      pressReleaseEntry[1].itemId,
      adapter.binId,
      "cites_federal_register_document",
      "2026-00789",
      cli,
    );
    return;
  }

  if (adapter.adapterId === "eu-ai-act") {
    const newsEntry = [...matchedItems.entries()].find(
      ([expected]) => expected.namespace === "eu-ai-act:news",
    );
    assert.ok(newsEntry !== undefined);
    await verifyOutgoingRelation(
      newsEntry[1].itemId,
      adapter.binId,
      "links_press_release",
      "IP/26/1714:en",
      cli,
    );
    return;
  }

  if (adapter.adapterId === "cisa-kev") {
    const kevCollect = await runAction(
      adapter.binId,
      "collect",
      { cveIds: ["CVE-2026-0003"] },
      cli,
    );
    const items = committedItems(kevCollect);
    assert.equal(items.length, 1);
    const item = await readItem(items[0]!.itemId, cli);
    assert.equal(
      currentView(item, adapter.binId).state.extensions.changeType,
      "collected",
    );
  }
}

async function runBuiltinBatch(
  batchAdapters: readonly BuiltinAdapterDefinition[],
  options: {
    readonly baseUrl: string;
    readonly source: BuiltinSourceControl;
    readonly cli: Cli;
    readonly compose: Compose;
    readonly fetchRegisteredBin: (
      baseUrl: string,
      binId: string,
    ) => Promise<RegisteredBin>;
    readonly waitForRuntime: (baseUrl: string, binId: string) => Promise<void>;
    readonly waitForRuntimeHealth: (service: string) => Promise<void>;
  },
): Promise<void> {
  const services = batchAdapters.map(({ runtimeService }) => runtimeService);
  await options.compose([
    "up",
    "--detach",
    "--no-deps",
    "--no-build",
    ...services,
  ]);
  try {
    for (const adapter of batchAdapters) {
      const registered = await waitForRegistration(
        options.baseUrl,
        adapter.binId,
        options.fetchRegisteredBin,
      );
      assert.equal(registered.id, adapter.binId);
      assert.equal(registered.sourceAdapterId, adapter.sourceAdapterId);

      const configured = data<{ readonly id: string }>(
        await options.cli([
          "bin",
          "update",
          adapter.binId,
          "--identity",
          adapter.identityId,
          "--config",
          JSON.stringify(adapter.config(options.source.baseUrl)),
        ]),
        "updated",
      );
      assert.equal(configured.id, adapter.binId);
      await options.waitForRuntimeHealth(adapter.runtimeService);
      const manifest = await runtimeManifest(
        options.compose,
        adapter.runtimeService,
      );
      assertManifest(adapter, manifest);
      assert.equal(registered.sourceAdapterVersion, manifest.version);
      await options.waitForRuntime(options.baseUrl, adapter.binId);
    }

    // Establish initial incremental baselines at v1 (0 archive commits expected).
    await options.source.setBuiltinVersion(1);
    for (const adapter of batchAdapters) {
      const baseline = await runAction(
        adapter.binId,
        "sync",
        adapter.syncParams,
        options.cli,
      );
      assert.equal(
        committedItems(baseline).length,
        0,
        `${adapter.binId} baseline sync should commit 0 items.`,
      );
    }

    // Advance fixture sources to v2 and verify incremental discovery, archiving,
    // relations, resources, unchanged re-sync, and archive search + batch-read.
    await options.source.setBuiltinVersion(2);
    for (const adapter of batchAdapters) {
      const expected = expectedSyncedItems(adapter.adapterId);
      const synced = await runAction(
        adapter.binId,
        "sync",
        adapter.syncParams,
        options.cli,
      );
      const commits = committedItems(synced);
      assert.equal(
        commits.length,
        expected.length,
        `${adapter.binId} v2 sync committed ${String(commits.length)} items, expected ${String(expected.length)}.`,
      );

      const readItems = await Promise.all(
        commits.map(async (commit) => ({
          commit,
          item: await readItem(commit.itemId, options.cli),
          revision: await readRevision(commit.revisionId, options.cli),
        })),
      );

      const matched = new Map<
        ExpectedSyncedItem,
        {
          readonly itemId: string;
          readonly revisionId: string;
          readonly item: ArchiveItemRead;
        }
      >();

      for (const spec of expected) {
        const hit = readItems.find(({ item }) => {
          if (item.sourceKey.namespace !== spec.namespace) return false;
          if (spec.key !== undefined) return item.sourceKey.key === spec.key;
          if (spec.keyPattern !== undefined) {
            return spec.keyPattern.test(item.sourceKey.key);
          }
          return true;
        });
        assert.ok(
          hit !== undefined,
          `${adapter.binId} sync did not commit expected item ${spec.namespace}:${spec.key ?? String(spec.keyPattern)}.`,
        );
        const view = currentView(hit.item, adapter.binId);
        assert.equal(view.revisionId, hit.commit.revisionId);
        assert.equal(view.state.title, spec.title);
        spec.verifyState(view.state, options.source.baseUrl);
        if (spec.expectPdfResource) {
          assert.ok(
            (hit.revision.state.resources?.length ?? 0) > 0,
            `${adapter.binId} missing uploaded resource on revision ${hit.commit.revisionId}.`,
          );
        }
        matched.set(spec, {
          itemId: hit.commit.itemId,
          revisionId: hit.commit.revisionId,
          item: hit.item,
        });
      }

      const repeatedSync = await runAction(
        adapter.binId,
        "sync",
        adapter.syncParams,
        options.cli,
      );
      assert.equal(
        committedItems(repeatedSync).length,
        0,
        `${adapter.binId} unchanged repeat sync must commit 0 items.`,
      );

      await verifyArchiveSearchAndBatchRead(
        adapter.binId,
        expected.map((spec) => {
          const entry = matched.get(spec)!;
          return {
            itemId: entry.itemId,
            revisionId: entry.revisionId,
            title: spec.title,
            bodyPattern: spec.bodyPattern,
            sourcePublishedAt: currentView(entry.item, adapter.binId).state
              .sourcePublishedAt,
            ...(spec.expectPdfResource ? { expectPdfResource: true } : {}),
          };
        }),
        options.cli,
      );

      await runAdapterPostSyncChecks({
        adapter,
        matchedItems: matched,
        origin: options.source.baseUrl,
        cli: options.cli,
      });
    }
  } finally {
    await options.compose(["stop", ...services]);
  }
}

async function verifyCrossBinArxivPaperJourney(options: {
  readonly baseUrl: string;
  readonly source: BuiltinSourceControl;
  readonly cli: Cli;
  readonly compose: Compose;
  readonly fetchRegisteredBin: (
    baseUrl: string,
    binId: string,
  ) => Promise<RegisteredBin>;
  readonly waitForRuntime: (baseUrl: string, binId: string) => Promise<void>;
  readonly waitForRuntimeHealth: (service: string) => Promise<void>;
}): Promise<void> {
  const services = ["runtime-builtin-arxiv", "runtime-article-huggingface"];
  await options.compose([
    "up",
    "--detach",
    "--no-deps",
    "--no-build",
    ...services,
  ]);
  try {
    const origin = options.source.baseUrl;
    const targets = [
      {
        binId: "binny-builtin-arxiv",
        identityId: "binny-builtin-arxiv-identity",
        runtimeService: "runtime-builtin-arxiv",
        config: {
          feedUrl: `${origin}/arxiv/cross-bin/rss.xml`,
          arxivBaseUrl: origin,
          preferHtml: true,
          includePdfWithHtml: true,
        },
      },
      {
        binId: "binny-article-huggingface",
        identityId: "binny-article-huggingface-identity",
        runtimeService: "runtime-article-huggingface",
        config: {
          feedUrl: `${origin}/huggingface/blog/feed.xml`,
          dailyPapers: {
            enabled: true,
            apiUrl: `${origin}/huggingface/api/daily_papers`,
            arxivBaseUrl: origin,
            preferHtml: true,
            includePdfWithHtml: true,
          },
        },
      },
    ] as const;

    for (const target of targets) {
      await waitForRegistration(
        options.baseUrl,
        target.binId,
        options.fetchRegisteredBin,
      );
      data<{ readonly id: string }>(
        await options.cli([
          "bin",
          "update",
          target.binId,
          "--identity",
          target.identityId,
          "--config",
          JSON.stringify(target.config),
        ]),
        "updated",
      );
      await options.waitForRuntimeHealth(target.runtimeService);
      await options.waitForRuntime(options.baseUrl, target.binId);
    }

    await options.source.setCrossBinPaperVersion(1);
    const hfCollectV1 = await runAction(
      "binny-article-huggingface",
      "collect",
      { scopes: ["daily-papers"] },
      options.cli,
    );
    const arxivCollectV1 = await runAction(
      "binny-builtin-arxiv",
      "collect",
      { arxivIds: ["2611.00777"] },
      options.cli,
    );

    const hfCommittedV1 = committedItems(hfCollectV1);
    const arxivCommittedV1 = committedItems(arxivCollectV1);
    assert.ok(hfCommittedV1.length >= 2);
    assert.equal(arxivCommittedV1.length, 1);

    const arxivItemId = arxivCommittedV1[0]!.itemId;
    const v1RevisionId = arxivCommittedV1[0]!.revisionId;
    assert.ok(
      hfCommittedV1.some(
        (c) => c.itemId === arxivItemId && c.revisionId === v1RevisionId,
      ),
      "Cross-bin Hugging Face Daily Papers and arXiv must share exact itemId and revisionId on v1.",
    );

    const arxivItemV1 = await readItem(arxivItemId, options.cli);
    assert.equal(arxivItemV1.sourceKey.namespace, "arxiv");
    assert.equal(arxivItemV1.sourceKey.key, "2611.00777");
    assert.equal(arxivItemV1.revisions.length, 1);
    assert.equal(
      currentView(arxivItemV1, "binny-builtin-arxiv").revisionId,
      v1RevisionId,
    );
    assert.equal(
      currentView(arxivItemV1, "binny-article-huggingface").revisionId,
      v1RevisionId,
    );

    const dailyPaperCommit = hfCommittedV1.find(
      (c) => c.itemId !== arxivItemId,
    );
    assert.ok(dailyPaperCommit !== undefined);
    await verifyOutgoingRelation(
      dailyPaperCommit.itemId,
      "binny-article-huggingface",
      "arxiv_paper",
      "2611.00777",
      options.cli,
    );

    const v1Search = data<{
      readonly results: readonly {
        readonly itemId: string;
        readonly matches: readonly {
          readonly binId: string;
          readonly revisionId: string;
          readonly archiveSeq: string;
        }[];
      }[];
    }>(
      await options.cli([
        "archive",
        "search",
        "--query",
        JSON.stringify({ bins: ["binny-builtin-arxiv"], limit: 50 }),
      ]),
      "found",
    );
    const v1Match = v1Search.results
      .find((entry) => entry.itemId === arxivItemId)
      ?.matches.find(
        (m) =>
          m.binId === "binny-builtin-arxiv" && m.revisionId === v1RevisionId,
      );
    assert.ok(v1Match !== undefined);
    const v1ArchiveSeq = v1Match.archiveSeq;

    await options.source.setCrossBinPaperVersion(2);
    const arxivCollectV2 = await runAction(
      "binny-builtin-arxiv",
      "collect",
      { arxivIds: ["2611.00777v2"] },
      options.cli,
    );
    const hfCollectV2 = await runAction(
      "binny-article-huggingface",
      "collect",
      { scopes: ["daily-papers"], paperIds: ["2611.00777v2"] },
      options.cli,
    );

    const arxivCommittedV2 = committedItems(arxivCollectV2);
    const hfCommittedV2 = committedItems(hfCollectV2);
    assert.equal(arxivCommittedV2.length, 1);
    const v2RevisionId = arxivCommittedV2[0]!.revisionId;
    assert.equal(arxivCommittedV2[0]!.itemId, arxivItemId);
    assert.notEqual(v2RevisionId, v1RevisionId);
    assert.ok(
      hfCommittedV2.some(
        (c) => c.itemId === arxivItemId && c.revisionId === v2RevisionId,
      ),
      "Cross-bin Hugging Face Daily Papers and arXiv must share exact itemId and revisionId on v2.",
    );

    const arxivItemV2 = await readItem(arxivItemId, options.cli);
    assert.equal(arxivItemV2.revisions.length, 2);
    const v2View = currentView(arxivItemV2, "binny-builtin-arxiv");
    assert.equal(v2View.revisionId, v2RevisionId);
    assert.equal(v2View.state.extensions.paperVersion, "v2");
    assert.equal(
      v2View.state.title,
      "Cross-Bin Shared Paper 2611.00777 Revised",
    );
    assert.equal(
      currentView(arxivItemV2, "binny-article-huggingface").revisionId,
      v2RevisionId,
    );

    const requestsBeforeRead = (await options.source.requests()).length;
    const historicalRead = data<{
      readonly results: readonly {
        readonly index: number;
        readonly status: string;
        readonly revision?: {
          readonly revisionId: string;
          readonly state: ArchiveState;
        };
        readonly resources?: readonly {
          readonly resourceId: string;
          readonly status: string;
        }[];
      }[];
    }>(
      await options.cli([
        "archive",
        "batch-read",
        "--references",
        JSON.stringify([
          {
            itemId: arxivItemId,
            binId: "binny-builtin-arxiv",
            revisionId: v1RevisionId,
            archiveSeq: v1ArchiveSeq,
          },
        ]),
      ]),
      "read",
    );
    assert.equal(historicalRead.results.length, 1);
    const v1Entry = historicalRead.results[0]!;
    assert.equal(v1Entry.status, "readable");
    assert.equal(v1Entry.revision?.revisionId, v1RevisionId);
    assert.equal(
      v1Entry.revision?.state.title,
      "Cross-Bin Shared Paper 2611.00777",
    );
    assert.match(
      v1Entry.revision?.state.body?.markdown ??
        v1Entry.revision?.state.body?.text ??
        "",
      /2611\.00777v1/u,
    );
    assert.ok(
      (v1Entry.resources ?? []).some((res) => res.status === "available"),
    );
    assert.equal((await options.source.requests()).length, requestsBeforeRead);
  } finally {
    await options.source.setCrossBinPaperVersion(1);
    await options.compose(["stop", ...services]);
  }
}

async function verifyControlledPartialAttachmentFailure(options: {
  readonly baseUrl: string;
  readonly source: BuiltinSourceControl;
  readonly cli: Cli;
  readonly compose: Compose;
  readonly waitForRuntime: (baseUrl: string, binId: string) => Promise<void>;
  readonly waitForRuntimeHealth: (service: string) => Promise<void>;
}): Promise<void> {
  const service = "runtime-builtin-sec-edgar";
  const binId = "binny-builtin-sec-edgar";
  await options.compose(["up", "--detach", "--no-deps", "--no-build", service]);
  try {
    await options.waitForRuntimeHealth(service);
    await options.waitForRuntime(options.baseUrl, binId);

    const origin = options.source.baseUrl;
    const partialRun = await runAction(
      binId,
      "collect",
      {
        indexUrls: [
          `${origin}/Archives/edgar/data/1045810/000104581026000303/0001045810-26-000303-index.htm`,
          `${origin}/Archives/edgar/data/1045810/000104581026000304/0001045810-26-000304-index.htm`,
        ],
      },
      options.cli,
      "failed",
    );

    const errorMessage = partialRun.result?.error?.message ?? "";
    assert.match(errorMessage, /0001045810-26-000304/u);
    assert.match(errorMessage, /ex992\.htm/u);

    const commits = committedItems(partialRun);
    assert.equal(commits.length, 3);
    const items = await Promise.all(
      commits.map(async (c) => ({
        commit: c,
        item: await readItem(c.itemId, options.cli),
      })),
    );

    const healthyFiling = items.find(
      ({ item }) => item.sourceKey.key === "0001045810-26-000303",
    );
    const partialFiling = items.find(
      ({ item }) => item.sourceKey.key === "0001045810-26-000304",
    );
    const healthyExhibit = items.find(
      ({ item }) => item.sourceKey.key === "0001045810-26-000304/ex991.htm",
    );
    assert.ok(healthyFiling !== undefined);
    assert.ok(partialFiling !== undefined);
    assert.ok(healthyExhibit !== undefined);

    await verifyArchiveSearchAndBatchRead(
      binId,
      [
        {
          itemId: healthyFiling.commit.itemId,
          revisionId: healthyFiling.commit.revisionId,
          title: "8-K - NVIDIA CORP (0001045810-26-000303)",
          bodyPattern: /Healthy concurrent filing text/u,
        },
        {
          itemId: partialFiling.commit.itemId,
          revisionId: partialFiling.commit.revisionId,
          title: "8-K - NVIDIA CORP (0001045810-26-000304)",
          bodyPattern: /EX-99\.2 exhibit returns 404/u,
        },
        {
          itemId: healthyExhibit.commit.itemId,
          revisionId: healthyExhibit.commit.revisionId,
          title:
            "EX-99.1 - PRESS RELEASE (NVIDIA CORP 8-K 0001045810-26-000304)",
          bodyPattern: /substantive Exhibit 99\.1 earnings press release/u,
        },
      ],
      options.cli,
    );
  } finally {
    await options.compose(["stop", service]);
  }
}

/** Runs the formal CLI/runtime/archive journey for the 12 new built-in adapters in two batches of six. */
export async function runBuiltinAdaptersJourney(options: {
  readonly baseUrl: string;
  readonly source: BuiltinSourceControl;
  readonly cli: Cli;
  readonly compose: Compose;
  readonly fetchRegisteredBin: (
    baseUrl: string,
    binId: string,
  ) => Promise<RegisteredBin>;
  readonly waitForRuntime: (baseUrl: string, binId: string) => Promise<void>;
  readonly waitForRuntimeHealth: (service: string) => Promise<void>;
}): Promise<void> {
  try {
    const batchOne = adapters.filter(({ batch }) => batch === 1);
    const batchTwo = adapters.filter(({ batch }) => batch === 2);

    await runBuiltinBatch(batchOne, options);
    await runBuiltinBatch(batchTwo, options);
    await verifyCrossBinArxivPaperJourney(options);
    await verifyControlledPartialAttachmentFailure(options);

    const requestPaths = new Set(
      (await options.source.requests()).map(({ path }) => path),
    );
    for (const requiredPath of [
      "/ithome/rss.xml",
      "/ithome/1031143.htm",
      "/36kr/feed-newsflash",
      "/newsflashes/3001002",
      "/36kr/technology",
      "/p/3002002",
      "/cnbeta/backend.php",
      "/cnbeta/articles/tech/1587631.htm",
      "/sina-tech/roll",
      "/sina-tech/doc-iniz1002.shtml",
      "/cnbc-tech/rss.xml",
      "/cnbc-tech/2026/11/09/free-tech-story.html",
      "/meta/news/feed/",
      "/meta/ai/blog/",
      "/meta/ai/blog/llama-eval/",
      "/arxiv/rss/cs.AI",
      "/abs/2611.00456",
      "/html/2611.00456v1",
      "/pdf/2611.00456v1",
      "/github-releases/vllm-project/vllm/releases.atom",
      "/github-releases/api/repos/vllm-project/vllm/releases/tags/v0.9.1",
      "/sec-edgar/atom/s1.xml",
      "/submissions/CIK0001045810.json",
      "/Archives/edgar/data/1045810/000104581026000202/0001045810-26-000202-index.htm",
      "/api/v1/documents.json",
      "/bis/news-updates",
      "/bis/press-release/ai-export-update",
      "/eu-ai-act/en/rss.xml",
      "/eu-ai-act/en/news/ai-office-update",
      "/eu-ai-act/presscorner/api/files/document/print/en/ip_26_1714/IP_26_1714_EN.pdf",
      "/cisa-kev/kev.json",
    ]) {
      assert.ok(
        requestPaths.has(requiredPath),
        `No runtime request reached ${requiredPath}.`,
      );
    }
    assert.equal(
      requestPaths.has("/ithome/1031142.htm"),
      false,
      "ITHome complete RSS item 1031142 must not trigger a detail page request.",
    );
    assert.equal(
      requestPaths.has("/eu-ai-act/en/news/submarine-cables"),
      false,
      "EU AI Act adapter must skip non-AI-Act Digital Strategy RSS entries.",
    );

    process.stdout.write(
      "Twelve lightweight built-in adapters passed real runtime, CLI sync/collect, relation/PDF verification, and archive search/batch-read.\n",
    );
  } finally {
    await options.source.setBuiltinVersion(1);
  }
}
