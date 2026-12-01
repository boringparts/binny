import assert from "node:assert/strict";

type ProcessResult = {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
};

type Cli = (args: readonly string[]) => Promise<ProcessResult>;
type Compose = (args: readonly string[]) => Promise<ProcessResult>;
type ArticleSourceControl = {
  readonly baseUrl: string;
  readonly requests: () => Promise<readonly { readonly path: string }[]>;
  readonly setArticleVersion: (version: 1 | 2) => Promise<void>;
  readonly setArticleFeedScenario: (
    scenario: "standard" | "gap-discovery" | "gap-fingerprint-updated",
  ) => Promise<void>;
  readonly setBrokenArticleAvailable: (available: boolean) => Promise<void>;
};

type ArticleAdapterId =
  | "openai"
  | "anthropic"
  | "google"
  | "huggingface"
  | "mistral";

type ArticleAdapterDefinition = {
  readonly adapterId: ArticleAdapterId;
  readonly binId: string;
  readonly identityId: string;
  readonly runtimeService: string;
  readonly sourceAdapterId: string;
  readonly config: (runtimeOrigin: string) => unknown;
  readonly params: Readonly<Record<string, unknown>>;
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

type RunCommit = {
  readonly items: readonly {
    readonly itemId: string;
    readonly revisionId: string;
  }[];
};

type ArticleBodyGap = {
  readonly scope: string;
  readonly itemKey: string;
  readonly url: string;
  readonly stage: string;
  readonly code: string;
  readonly reason: string;
  readonly httpStatus?: number;
};

type ArticleRun = {
  readonly runId: string;
  readonly binId: string;
  readonly action: string;
  readonly status: string;
  readonly result?: {
    readonly commits?: readonly RunCommit[];
    readonly completedScopes?: readonly string[];
    readonly output?: {
      readonly collectionCompleteness?: "complete" | "partial";
      readonly completedScopes?: readonly string[];
      readonly incompleteScopes?: readonly {
        readonly scope: string;
        readonly reasonCode: string;
        readonly message: string;
      }[];
      readonly bodyGaps?: readonly ArticleBodyGap[];
    } | null;
    readonly error?: {
      readonly code?: string;
      readonly message?: string;
      readonly impact?: string;
      readonly stage?: string;
      readonly target?: string;
    } | null;
  };
  readonly report?: unknown;
};

type ArchiveItemRead = {
  readonly itemId: string;
  readonly sourceKey: ArchiveSourceKey;
  readonly views: readonly {
    readonly binId: string;
    readonly revisionId: string;
    readonly state: {
      readonly title: string | null;
      readonly sourcePublishedAt: unknown;
      readonly sourceModifiedAt: unknown;
      readonly extensions: Record<string, unknown>;
      readonly body?: { readonly markdown?: string; readonly text?: string };
    };
  }[];
  readonly revisions: readonly { readonly revisionId: string }[];
};

type ArchiveRevisionRead = {
  readonly revisionId: string;
  readonly itemId: string;
  readonly state: {
    readonly title: string | null;
    readonly sourcePublishedAt: unknown;
    readonly sourceModifiedAt: unknown;
    readonly extensions: Record<string, unknown>;
    readonly body?: { readonly markdown?: string; readonly text?: string };
  };
};

type ArticleExpectedState = {
  readonly namespace: string;
  readonly keyPattern?: RegExp;
  readonly title: (version: 1 | 2) => string;
  readonly sourcePublishedAt: (version: 1 | 2) => unknown;
  readonly sourceModifiedAt: (version: 1 | 2) => unknown;
  readonly verifyExtensions: (
    extensions: Record<string, unknown>,
    version: 1 | 2,
  ) => void;
};

type ArticleRuntimeManifest = {
  readonly id?: unknown;
  readonly version?: unknown;
  readonly extensionsSchema?: {
    readonly additionalProperties?: unknown;
    readonly properties?: Record<string, { readonly description?: unknown }>;
  };
};

const publicFactKeys = new Set([
  "title",
  "sourcePublishedAt",
  "sourceModifiedAt",
]);

const adapters: readonly ArticleAdapterDefinition[] = [
  {
    adapterId: "openai",
    binId: "binny-article-openai",
    identityId: "binny-article-openai-identity",
    runtimeService: "runtime-article-openai",
    sourceAdapterId: "openai",
    config: (runtimeOrigin) => ({
      news: { enabled: true, rssUrl: `${runtimeOrigin}/openai/news/rss.xml` },
      developersBlog: {
        enabled: true,
        listUrl: `${runtimeOrigin}/openai/blog`,
        preferMarkdown: true,
      },
      securityAdvisories: {
        enabled: true,
        listUrl: `${runtimeOrigin}/openai/security/advisories/`,
      },
    }),
    params: { scopes: ["news", "developers-blog", "security-advisories"] },
  },
  {
    adapterId: "anthropic",
    binId: "binny-article-anthropic",
    identityId: "binny-article-anthropic-identity",
    runtimeService: "runtime-article-anthropic",
    sourceAdapterId: "anthropic",
    config: (runtimeOrigin) => ({
      sections: [
        { id: "news", url: `${runtimeOrigin}/anthropic/news` },
        { id: "legal", url: `${runtimeOrigin}/anthropic/legal` },
      ],
      securityAdvisories: {
        enabled: true,
        repository: "anthropics/claude-code",
        url: `${runtimeOrigin}/anthropic/advisories`,
      },
    }),
    params: { sectionIds: ["news", "legal", "claude-code-advisories"] },
  },
  {
    adapterId: "google",
    binId: "binny-article-google",
    identityId: "binny-article-google-identity",
    runtimeService: "runtime-article-google",
    sourceAdapterId: "google",
    config: (runtimeOrigin) => ({
      sources: [
        {
          id: "google-ai",
          url: `${runtimeOrigin}/google/ai/feed.xml`,
          title: "Google AI Blog",
        },
        {
          id: "google-deepmind",
          url: `${runtimeOrigin}/google/deepmind/feed.xml`,
          title: "Google DeepMind Blog",
        },
      ],
    }),
    params: { sourceIds: ["google-ai", "google-deepmind"] },
  },
  {
    adapterId: "huggingface",
    binId: "binny-article-huggingface",
    identityId: "binny-article-huggingface-identity",
    runtimeService: "runtime-article-huggingface",
    sourceAdapterId: "huggingface",
    config: (runtimeOrigin) => ({
      feedUrl: `${runtimeOrigin}/huggingface/blog/feed.xml`,
      defaultCollectMaxItems: 5,
    }),
    params: { maxItems: 5 },
  },
  {
    adapterId: "mistral",
    binId: "binny-article-mistral",
    identityId: "binny-article-mistral-identity",
    runtimeService: "runtime-article-mistral",
    sourceAdapterId: "mistral",
    config: (runtimeOrigin) => ({
      rssUrl: `${runtimeOrigin}/mistral/news/rss`,
    }),
    params: { maxItems: 5 },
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

async function runtimeManifest(
  compose: Compose,
  service: string,
): Promise<ArticleRuntimeManifest> {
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
  return JSON.parse(result.stdout) as ArticleRuntimeManifest;
}

async function waitForRegistration(
  baseUrl: string,
  binId: string,
  fetchRegisteredBin: (
    baseUrl: string,
    binId: string,
  ) => Promise<RegisteredBin>,
): Promise<RegisteredBin> {
  return fetchRegisteredBin(baseUrl, binId);
}

async function runAction(
  binId: string,
  action: "collect" | "sync",
  params: Readonly<Record<string, unknown>>,
  cli: Cli,
  expectedStatus: "completed" | "failed" = "completed",
): Promise<ArticleRun> {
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
  let latest: ArticleRun | undefined;
  while (Date.now() < deadline) {
    latest = data<ArticleRun>(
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
    `${action} status mismatch for ${binId} (expected ${expectedStatus}, got ${latest.status}): ${JSON.stringify(latest.result?.error)}`,
  );
  return latest;
}

function committedItems(run: ArticleRun): readonly {
  readonly itemId: string;
  readonly revisionId: string;
}[] {
  return run.result?.commits?.flatMap(({ items }) => items) ?? [];
}

async function committedItem(
  run: ArticleRun,
  expected: ArticleExpectedState,
  cli: Cli,
): Promise<{ readonly itemId: string; readonly revisionId: string }> {
  for (const candidate of committedItems(run)) {
    const item = await readItem(candidate.itemId, cli);
    if (
      item.sourceKey.namespace === expected.namespace &&
      (expected.keyPattern === undefined ||
        expected.keyPattern.test(item.sourceKey.key))
    ) {
      return candidate;
    }
  }
  assert.fail(
    `Run ${run.runId} did not commit ${expected.namespace}${expected.keyPattern ? ` (${expected.keyPattern.source})` : ""}.`,
  );
}

function expectedStateKey(expected: ArticleExpectedState): string {
  return `${expected.namespace}\n${expected.keyPattern?.source ?? ""}`;
}

async function readItem(itemId: string, cli: Cli): Promise<ArchiveItemRead> {
  return data<ArchiveItemRead>(await cli(["archive", "item", itemId]), "found");
}

function currentView(
  item: ArchiveItemRead,
  binId: string,
): ArchiveItemRead["views"][number] {
  const view = item.views.find((candidate) => candidate.binId === binId);
  assert.ok(view, `Archive item ${item.itemId} has no view for ${binId}.`);
  return view;
}

function expectedStates(
  adapterId: ArticleAdapterId,
): readonly ArticleExpectedState[] {
  switch (adapterId) {
    case "openai":
      return [
        {
          namespace: "openai:news",
          title: (version) => `OpenAI Research Update ${version}`,
          sourcePublishedAt: () => ({
            precision: "instant",
            value: "2026-11-03T20:15:00-04:00",
          }),
          sourceModifiedAt: (version) => ({
            precision: "instant",
            value: `2026-11-0${version === 1 ? "4" : "5"}T09:30:00-04:00`,
          }),
          verifyExtensions(extensions) {
            assert.equal(extensions.section, "news");
            assert.deepEqual(extensions.categories, ["Research"]);
            assert.deepEqual(extensions.authors, ["OpenAI Research Team"]);
          },
        },
        {
          namespace: "openai:developers-blog",
          title: (version) => `OpenAI Runtime Guide ${version}`,
          sourcePublishedAt: () => ({
            precision: "instant",
            value: "2026-11-04T08:00:00+08:00",
          }),
          sourceModifiedAt: () => null,
          verifyExtensions(extensions) {
            assert.equal(extensions.section, "developers-blog");
            assert.deepEqual(extensions.categories, ["Tooling"]);
            assert.deepEqual(extensions.authors, [
              "OpenAI Developer Relations",
            ]);
          },
        },
        {
          namespace: "openai:security-advisories",
          title: (version) =>
            `OpenAI Security Advisory CVE-2025-59532 ${version}`,
          sourcePublishedAt: () => ({
            precision: "day",
            value: "2026-10-30",
          }),
          sourceModifiedAt: (version) =>
            version === 1 ? null : { precision: "day", value: "2026-11-05" },
          verifyExtensions(extensions) {
            assert.equal(extensions.section, "security-advisories");
            assert.equal(extensions.cveId, "CVE-2025-59532");
            assert.equal(extensions.cvePublishedAt, "2025-09-22");
            assert.equal(extensions.websitePublishedAt, "2026-10-30");
            assert.deepEqual(extensions.affectedProducts, ["Codex CLI"]);
            assert.equal(typeof extensions.remediation, "string");
            assert.match(extensions.remediation as string, /Update Codex CLI/u);
          },
        },
      ];
    case "anthropic":
      return [
        {
          namespace: "anthropic:article",
          keyPattern: /\/anthropic\/news\/safety-release$/u,
          title: (version) => `Anthropic Safety Release ${version}`,
          sourcePublishedAt: () => ({
            precision: "instant",
            value: "2026-10-10T09:15:00-04:00",
          }),
          sourceModifiedAt: (version) => ({
            precision: "instant",
            value: `2026-10-${version === 1 ? "12" : "13"}T10:45:00-04:00`,
          }),
          verifyExtensions(extensions) {
            assert.equal(
              extensions.canonicalPath,
              "/anthropic/news/safety-release",
            );
            assert.deepEqual(extensions.sections, ["news"]);
          },
        },
        {
          namespace: "anthropic:article",
          keyPattern: /\/anthropic\/legal\/consumer-terms$/u,
          title: (version) => `Anthropic Consumer Terms ${version}`,
          sourcePublishedAt: () => null,
          sourceModifiedAt: () => null,
          verifyExtensions(extensions, version) {
            assert.equal(extensions.recordType, "legal");
            assert.equal(
              extensions.canonicalPath,
              "/anthropic/legal/consumer-terms",
            );
            assert.deepEqual(extensions.sections, ["legal"]);
            assert.equal(
              extensions.effectiveDate,
              version === 1 ? "2026-11-01" : "2026-11-02",
            );
          },
        },
        {
          namespace: "anthropic:ghsa",
          keyPattern: /^GHSA-jh7p-qr78-84p7$/iu,
          title: (version) =>
            `Claude Code Advisory GHSA-jh7p-qr78-84p7 ${version}`,
          sourcePublishedAt: () => ({
            precision: "instant",
            value: "2026-10-15T12:00:00Z",
          }),
          sourceModifiedAt: (version) => ({
            precision: "instant",
            value: `2026-10-${version === 1 ? "15" : "16"}T14:00:00Z`,
          }),
          verifyExtensions(extensions) {
            assert.equal(extensions.recordType, "security-advisory");
            assert.equal(extensions.ghsaId, "GHSA-jh7p-qr78-84p7");
            assert.deepEqual(extensions.packageNames, [
              "@anthropic-ai/claude-code",
            ]);
            assert.deepEqual(extensions.affectedVersions, ["< v2.0.65"]);
            assert.deepEqual(extensions.patchedVersions, ["v2.0.65"]);
          },
        },
      ];
    case "google":
      return [
        {
          namespace: "google:article",
          keyPattern: /\/google\/ai\/article$/u,
          title: (version) => `Google AI Research ${version}`,
          sourcePublishedAt: () => ({
            precision: "instant",
            value: "2026-11-03T12:00:00+05:30",
          }),
          sourceModifiedAt: (version) => ({
            precision: "instant",
            value: `2026-11-0${version === 1 ? "4" : "5"}T10:30:00-04:00`,
          }),
          verifyExtensions(extensions) {
            assert.equal(extensions.sourceId, "google-ai");
            assert.deepEqual(extensions.sourceIds, ["google-ai"]);
            assert.deepEqual(extensions.authors, ["Google AI Team"]);
            assert.deepEqual(extensions.categories, ["Research"]);
          },
        },
        {
          namespace: "google:article",
          keyPattern: /\/google\/blog\/shared-launch$/u,
          title: (version) => `Google Shared Gemini Launch ${version}`,
          sourcePublishedAt: () => ({
            precision: "instant",
            value: "2026-11-03T16:00:00Z",
          }),
          sourceModifiedAt: (version) => ({
            precision: "instant",
            value: `2026-11-0${version === 1 ? "4" : "5"}T11:00:00Z`,
          }),
          verifyExtensions(extensions) {
            assert.deepEqual(extensions.sourceIds, [
              "google-ai",
              "google-deepmind",
            ]);
            assert.ok(
              Array.isArray(extensions.redirectedFrom) &&
                extensions.redirectedFrom.some((url) =>
                  String(url).includes("/google/deepmind/shared-launch"),
                ),
            );
          },
        },
      ];
    case "huggingface":
      return [
        {
          namespace: "huggingface:blog",
          title: (version) => `Hugging Face Engineering Note ${version}`,
          sourcePublishedAt: (version) => ({
            precision: "instant",
            value: `2024-05-${version === 1 ? "10" : "11"}T16:00:00+02:00`,
          }),
          sourceModifiedAt: () => null,
          verifyExtensions(extensions) {
            assert.ok(Array.isArray(extensions.authors));
            assert.deepEqual(extensions.categories, ["engineering"]);
          },
        },
      ];
    case "mistral":
      return [
        {
          namespace: "mistral:news",
          title: (version) => `Mistral AI Update ${version}`,
          sourcePublishedAt: () => ({
            precision: "instant",
            value: "2026-11-02T10:00:00+02:30",
          }),
          sourceModifiedAt: (version) => ({
            precision: "instant",
            value: `2026-11-0${version === 1 ? "3" : "4"}T08:30:00+02:00`,
          }),
          verifyExtensions(extensions, version) {
            assert.equal(
              extensions.rssDescription,
              `Mistral RSS summary version ${version}.`,
            );
            assert.ok(Array.isArray(extensions.authors));
            assert.ok(
              (extensions.categories as string[]).includes("Engineering"),
            );
          },
        },
      ];
  }
  assert.fail(`Unsupported article adapter: ${String(adapterId)}.`);
}

function assertManifest(
  adapter: ArticleAdapterDefinition,
  manifest: ArticleRuntimeManifest,
): void {
  assert.equal(manifest.id, adapter.adapterId);
  assert.ok(
    typeof manifest.version === "string" && manifest.version.length > 0,
  );
  const schema = manifest.extensionsSchema;
  assert.ok(schema);
  assert.equal(schema.additionalProperties, false);
  assert.ok(schema.properties);
  for (const [key, field] of Object.entries(schema.properties)) {
    assert.equal(publicFactKeys.has(key), false);
    assert.ok(
      typeof field.description === "string" && field.description.length > 0,
      `${adapter.adapterId} extension ${key} needs a runtime description.`,
    );
  }
}

function assertState(
  state: ArchiveItemRead["views"][number]["state"],
  expected: ArticleExpectedState,
  version: 1 | 2,
): void {
  assert.equal(state.title, expected.title(version));
  assert.deepEqual(
    state.sourcePublishedAt,
    expected.sourcePublishedAt(version),
  );
  assert.deepEqual(state.sourceModifiedAt, expected.sourceModifiedAt(version));
  assert.equal(Object.hasOwn(state.extensions, "title"), false);
  assert.equal(Object.hasOwn(state.extensions, "sourcePublishedAt"), false);
  assert.equal(Object.hasOwn(state.extensions, "sourceModifiedAt"), false);
  expected.verifyExtensions(state.extensions, version);
  assert.match(
    state.body?.markdown ?? state.body?.text ?? "",
    new RegExp(`version ${version}`, "u"),
  );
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

async function listArchivedTitlesInBin(
  binId: string,
  cli: Cli,
): Promise<readonly (string | null)[]> {
  const page = data<{
    readonly results: readonly { readonly title: string | null }[];
  }>(
    await cli([
      "archive",
      "search",
      "--query",
      JSON.stringify({ bins: [binId], limit: 50 }),
    ]),
    "found",
  );
  return page.results.map(({ title }) => title);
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
    readonly bodyPattern?: RegExp;
    readonly sourcePublishedAt?: unknown;
  }[],
  cli: Cli,
): Promise<void> {
  const searchPage = data<{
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
    const windowedPage = data<{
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
    const windowedHit = windowedPage.results.find(
      (entry) => entry.itemId === expected.itemId,
    );
    assert.ok(
      windowedHit?.matches.some(
        (m) => m.binId === binId && m.revisionId === expected.revisionId,
      ),
      `timeWindow search for ${binId} missed ${expected.itemId} (${JSON.stringify(timeWindow)}).`,
    );
    break;
  }

  const references: {
    readonly itemId: string;
    readonly binId: string;
    readonly revisionId: string;
    readonly archiveSeq: string;
  }[] = [];
  for (const expected of expectedItems) {
    const hit = searchPage.results.find(
      (entry) => entry.itemId === expected.itemId,
    );
    assert.ok(
      hit !== undefined,
      `archive search for ${binId} missed item ${expected.itemId}.`,
    );
    assert.equal(hit.title, expected.title);
    const match = hit.matches.find(
      (candidate) =>
        candidate.binId === binId &&
        candidate.revisionId === expected.revisionId,
    );
    assert.ok(
      match !== undefined,
      `archive search for ${binId} missed revision ${expected.revisionId} on ${expected.itemId}.`,
    );
    references.push({
      itemId: hit.itemId,
      binId: match.binId,
      revisionId: match.revisionId,
      archiveSeq: match.archiveSeq,
    });
  }

  const batchRead = data<{
    readonly results: readonly {
      readonly index: number;
      readonly status: string;
      readonly reference?: {
        readonly itemId: string;
        readonly binId: string;
        readonly revisionId: string;
        readonly archiveSeq: string;
      };
      readonly revision?: {
        readonly revisionId: string;
        readonly state: {
          readonly title: string | null;
          readonly body?: {
            readonly markdown?: string;
            readonly text?: string;
          };
        };
      };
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
    if (expected.bodyPattern !== undefined) {
      assert.match(bodyText, expected.bodyPattern);
    }
  }
}

async function discoverCollectItemUrlsSchema(
  binId: string,
  cli: Cli,
): Promise<void> {
  const discovered = data<{
    readonly actions: Readonly<
      Record<
        string,
        {
          readonly params?: {
            readonly properties?: Record<string, unknown>;
          };
        }
      >
    >;
  }>(await cli(["bin", "actions", binId, "collect"]), "discovered");
  assert.ok(
    discovered.actions.collect?.params?.properties?.itemUrls !== undefined,
    `${binId} collect action must declare itemUrls in params schema.`,
  );
}

async function countSourceRequests(
  articleSource: ArticleSourceControl,
  pathname: string,
): Promise<number> {
  const requests = await articleSource.requests();
  return requests.filter(({ path }) => path === pathname).length;
}

async function verifyFeedBodyGapsJourney(options: {
  readonly articleSource: ArticleSourceControl;
  readonly cli: Cli;
}): Promise<void> {
  const { articleSource, cli } = options;

  await articleSource.setArticleFeedScenario("gap-discovery");
  await articleSource.setBrokenArticleAvailable(false);

  const targets = [
    {
      binId: "binny-article-google",
      scope: "google-ai",
      expectedGapCompletedScopes: ["google-deepmind"],
      expectedSyncCompletedScopes: ["google-ai", "google-deepmind"],
      itemKey: "urn:binny:google:gap-b",
      brokenPath: "/google/ai/broken-article",
      titleA: "Google AI Gap Article A",
      titleB: "Google AI Gap Article B",
      titleBUpdated: "Google AI Gap Article B Updated",
      titleC: "Google AI Gap Article C",
    },
    {
      binId: "binny-article-huggingface",
      scope: "blog",
      expectedGapCompletedScopes: [] as readonly string[],
      expectedSyncCompletedScopes: ["blog"],
      itemKey: "huggingface/blog/broken-note",
      brokenPath: "/huggingface/blog/broken-note",
      titleA: "Hugging Face Gap Note A",
      titleB: "Hugging Face Gap Note B",
      titleBUpdated: "Hugging Face Gap Note B Updated",
      titleC: "Hugging Face Gap Note C",
    },
  ] as const;

  const discoveredBrokenUrls = new Map<string, string>();

  for (const target of targets) {
    const brokenUrl = `${articleSource.baseUrl}${target.brokenPath}`;
    const beforeCount = await countSourceRequests(
      articleSource,
      target.brokenPath,
    );
    const gapRun = await runAction(target.binId, "sync", {}, cli, "failed");
    assert.equal(gapRun.result?.output ?? null, null);
    assert.deepEqual(
      gapRun.result?.completedScopes ?? [],
      target.expectedGapCompletedScopes,
    );
    assert.ok(
      typeof gapRun.result?.error?.code === "string" &&
        gapRun.result.error.code.length > 0,
      `${target.binId} failed sync must expose error.code.`,
    );
    assert.ok(
      typeof gapRun.result?.error?.message === "string" &&
        gapRun.result.error.message.includes("503") &&
        gapRun.result.error.message.includes(target.brokenPath),
      `${target.binId} failed sync error.message must identify 503 and ${target.brokenPath}: ${JSON.stringify(gapRun.result?.error)}`,
    );
    assert.equal(gapRun.result?.error?.target, brokenUrl);
    assert.equal(gapRun.result?.error?.message.includes("binny"), false);
    discoveredBrokenUrls.set(target.binId, brokenUrl);

    const committedGapItems = committedItems(gapRun);
    assert.equal(committedGapItems.length, 2);

    const afterGapCount = await countSourceRequests(
      articleSource,
      target.brokenPath,
    );
    assert.equal(afterGapCount, beforeCount + 1);

    const titlesAfterGap = await listArchivedTitlesInBin(target.binId, cli);
    assert.ok(titlesAfterGap.includes(target.titleA));
    assert.ok(titlesAfterGap.includes(target.titleC));
    assert.equal(titlesAfterGap.includes(target.titleB), false);

    const healthyItemsForSearch: {
      readonly itemId: string;
      readonly revisionId: string;
      readonly title: string;
    }[] = [];
    for (const candidate of committedGapItems) {
      const readBack = await readItem(candidate.itemId, cli);
      const title = currentView(readBack, target.binId).state.title;
      assert.ok(title === target.titleA || title === target.titleC);
      healthyItemsForSearch.push({
        itemId: candidate.itemId,
        revisionId: candidate.revisionId,
        title,
      });
    }
    await verifyArchiveSearchAndBatchRead(
      target.binId,
      healthyItemsForSearch,
      cli,
    );

    // Unchanged feed must skip B without making another request to the broken URL.
    const unchangedRun = await runAction(target.binId, "sync", {}, cli);
    assert.equal(
      unchangedRun.result?.output?.collectionCompleteness,
      "complete",
    );
    assert.deepEqual(
      unchangedRun.result?.output?.completedScopes,
      target.expectedSyncCompletedScopes,
    );
    assert.equal(committedItems(unchangedRun).length, 0);
    const afterUnchangedCount = await countSourceRequests(
      articleSource,
      target.brokenPath,
    );
    assert.equal(afterUnchangedCount, afterGapCount);
  }

  // Branch 1 (Google): discover collect params schema, explicitly collect gap URL, then sync skips B.
  const googleTarget = targets[0];
  const googleBrokenUrl = discoveredBrokenUrls.get(googleTarget.binId)!;
  await discoverCollectItemUrlsSchema(googleTarget.binId, cli);
  await articleSource.setBrokenArticleAvailable(true);

  const googleBeforeCollect = await countSourceRequests(
    articleSource,
    googleTarget.brokenPath,
  );
  const googleCollect = await runAction(
    googleTarget.binId,
    "collect",
    { itemUrls: [googleBrokenUrl] },
    cli,
  );
  assert.deepEqual(googleCollect.result?.output?.completedScopes, [
    googleTarget.scope,
  ]);
  assert.ok(
    (await listArchivedTitlesInBin(googleTarget.binId, cli)).includes(
      googleTarget.titleB,
    ),
  );
  const googleAfterCollect = await countSourceRequests(
    articleSource,
    googleTarget.brokenPath,
  );
  assert.equal(googleAfterCollect, googleBeforeCollect + 1);

  const googlePostCollectSync = await runAction(
    googleTarget.binId,
    "sync",
    {},
    cli,
  );
  assert.equal(
    googlePostCollectSync.result?.output?.collectionCompleteness,
    "complete",
  );
  assert.equal(committedItems(googlePostCollectSync).length, 0);
  assert.equal(
    await countSourceRequests(articleSource, googleTarget.brokenPath),
    googleAfterCollect,
  );

  // Branch 2 (Hugging Face): fingerprint update heals B on sync, then explicit collect + sync verifies 0 re-fetches.
  const hfTarget = targets[1];
  const hfBrokenUrl = discoveredBrokenUrls.get(hfTarget.binId)!;
  await articleSource.setArticleFeedScenario("gap-fingerprint-updated");

  const hfBeforeHealedSync = await countSourceRequests(
    articleSource,
    hfTarget.brokenPath,
  );
  const hfHealedSync = await runAction(hfTarget.binId, "sync", {}, cli);
  assert.equal(hfHealedSync.result?.output?.collectionCompleteness, "complete");
  assert.deepEqual(hfHealedSync.result?.output?.completedScopes, [
    hfTarget.scope,
  ]);
  assert.equal(hfHealedSync.result?.output?.bodyGaps?.length ?? 0, 0);
  assert.ok(
    (await listArchivedTitlesInBin(hfTarget.binId, cli)).includes(
      hfTarget.titleBUpdated,
    ),
  );
  const hfAfterHealedSync = await countSourceRequests(
    articleSource,
    hfTarget.brokenPath,
  );
  assert.equal(hfAfterHealedSync, hfBeforeHealedSync + 1);

  await discoverCollectItemUrlsSchema(hfTarget.binId, cli);
  await runAction(hfTarget.binId, "collect", { itemUrls: [hfBrokenUrl] }, cli);
  const hfAfterCollect = await countSourceRequests(
    articleSource,
    hfTarget.brokenPath,
  );
  assert.equal(hfAfterCollect, hfAfterHealedSync + 1);

  const hfPostCollectSync = await runAction(hfTarget.binId, "sync", {}, cli);
  assert.equal(
    hfPostCollectSync.result?.output?.collectionCompleteness,
    "complete",
  );
  assert.equal(committedItems(hfPostCollectSync).length, 0);
  assert.equal(
    await countSourceRequests(articleSource, hfTarget.brokenPath),
    hfAfterCollect,
  );

  // Also verify Google picks up fingerprint update and skips unchanged subsequent sync.
  const googleUpdatedBefore = await countSourceRequests(
    articleSource,
    googleTarget.brokenPath,
  );
  const googleUpdatedSync = await runAction(
    googleTarget.binId,
    "sync",
    {},
    cli,
  );
  assert.equal(
    googleUpdatedSync.result?.output?.collectionCompleteness,
    "complete",
  );
  assert.ok(
    (await listArchivedTitlesInBin(googleTarget.binId, cli)).includes(
      googleTarget.titleBUpdated,
    ),
  );
  const googleUpdatedAfter = await countSourceRequests(
    articleSource,
    googleTarget.brokenPath,
  );
  assert.equal(googleUpdatedAfter, googleUpdatedBefore + 1);

  const googleFinalSync = await runAction(googleTarget.binId, "sync", {}, cli);
  assert.equal(committedItems(googleFinalSync).length, 0);
  assert.equal(
    await countSourceRequests(articleSource, googleTarget.brokenPath),
    googleUpdatedAfter,
  );

  await articleSource.setArticleFeedScenario("standard");
  await articleSource.setBrokenArticleAvailable(false);
}

/** Runs the formal CLI/runtime/archive journey for all article-source adapters. */
export async function runArticleAdaptersJourney(options: {
  readonly baseUrl: string;
  readonly articleSource: ArticleSourceControl;
  readonly cli: Cli;
  readonly compose: Compose;
  readonly fetchRegisteredBin: (
    baseUrl: string,
    binId: string,
  ) => Promise<RegisteredBin>;
  readonly waitForRuntime: (baseUrl: string, binId: string) => Promise<void>;
  readonly waitForRuntimeHealth: (service: string) => Promise<void>;
}): Promise<void> {
  const services = adapters.map(({ runtimeService }) => runtimeService);
  // Start these runtimes with their journey so earlier checks cannot idle them out.
  await options.compose([
    "up",
    "--detach",
    "--no-deps",
    "--no-build",
    ...services,
  ]);
  try {
    for (const adapter of adapters) {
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
          JSON.stringify(adapter.config(options.articleSource.baseUrl)),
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

    for (const adapter of adapters) {
      const expected = expectedStates(adapter.adapterId);
      await options.articleSource.setArticleVersion(1);
      const initial = await runAction(
        adapter.binId,
        "collect",
        adapter.params,
        options.cli,
      );
      const initialItems = committedItems(initial);
      assert.equal(initialItems.length, expected.length);
      const itemIds = new Map<string, string>();
      const initialRevisionIds = new Map<string, string>();
      for (const source of expected) {
        const key = expectedStateKey(source);
        const committed = await committedItem(initial, source, options.cli);
        itemIds.set(key, committed.itemId);
        initialRevisionIds.set(key, committed.revisionId);
        const item = await readItem(committed.itemId, options.cli);
        assert.equal(item.sourceKey.namespace, source.namespace);
        assertState(currentView(item, adapter.binId).state, source, 1);
      }

      const unchangedSync = await runAction(
        adapter.binId,
        "sync",
        adapter.params,
        options.cli,
      );
      assert.equal(committedItems(unchangedSync).length, 0);

      await options.articleSource.setArticleVersion(2);
      const updated = await runAction(
        adapter.binId,
        "sync",
        adapter.params,
        options.cli,
      );
      const updatedItems = committedItems(updated);
      assert.equal(updatedItems.length, expected.length);
      const updatedRevisionIds = new Map<string, string>();
      for (const source of expected) {
        const key = expectedStateKey(source);
        const committed = await committedItem(updated, source, options.cli);
        assert.equal(committed.itemId, itemIds.get(key));
        assert.notEqual(committed.revisionId, initialRevisionIds.get(key));
        updatedRevisionIds.set(key, committed.revisionId);
        const item = await readItem(committed.itemId, options.cli);
        const view = currentView(item, adapter.binId);
        assert.equal(view.revisionId, committed.revisionId);
        assertState(view.state, source, 2);
        assert.ok(
          item.revisions.some(
            ({ revisionId }) => revisionId === initialRevisionIds.get(key),
          ),
        );
        assert.ok(
          item.revisions.some(
            ({ revisionId }) => revisionId === committed.revisionId,
          ),
        );
      }

      const repeatedSync = await runAction(
        adapter.binId,
        "sync",
        adapter.params,
        options.cli,
      );
      assert.equal(committedItems(repeatedSync).length, 0);

      const repeatedCollect = await runAction(
        adapter.binId,
        "collect",
        adapter.params,
        options.cli,
      );
      assert.equal(committedItems(repeatedCollect).length, expected.length);

      for (const source of expected) {
        const key = expectedStateKey(source);
        const itemId = itemIds.get(key);
        const initialRevisionId = initialRevisionIds.get(key);
        const updatedRevisionId = updatedRevisionIds.get(key);
        assert.ok(itemId);
        assert.ok(initialRevisionId);
        assert.ok(updatedRevisionId);
        const repeated = await committedItem(
          repeatedCollect,
          source,
          options.cli,
        );
        assert.equal(repeated.itemId, itemId);
        assert.equal(repeated.revisionId, updatedRevisionId);

        const item = await readItem(itemId, options.cli);
        const current = currentView(item, adapter.binId);
        assert.equal(current.revisionId, updatedRevisionId);
        assertState(current.state, source, 2);

        const initialRevision = await readRevision(
          initialRevisionId,
          options.cli,
        );
        const updatedRevision = await readRevision(
          updatedRevisionId,
          options.cli,
        );
        assert.equal(initialRevision.itemId, itemId);
        assert.equal(updatedRevision.itemId, itemId);
        assertState(initialRevision.state, source, 1);
        assertState(updatedRevision.state, source, 2);

        const diff = data<{
          readonly itemId: string;
          readonly firstRevisionId: string;
          readonly secondRevisionId: string;
          readonly hasChanges: boolean;
          readonly fields: {
            readonly title: { readonly status: string };
            readonly body: { readonly status: string };
          };
        }>(
          await options.cli([
            "archive",
            "diff",
            initialRevisionId,
            updatedRevisionId,
          ]),
          "found",
        );
        assert.equal(diff.itemId, itemId);
        assert.equal(diff.firstRevisionId, initialRevisionId);
        assert.equal(diff.secondRevisionId, updatedRevisionId);
        assert.equal(diff.hasChanges, true);
        assert.equal(diff.fields.title.status, "changed");
        assert.equal(diff.fields.body.status, "changed");

        const timeline = data<{
          readonly events: readonly { readonly runId?: string }[];
        }>(
          await options.cli([
            "archive",
            "timeline",
            itemId,
            "--bin",
            adapter.binId,
            "--limit",
            "100",
          ]),
          "found",
        );
        assert.ok(timeline.events.some(({ runId }) => runId === initial.runId));
        assert.ok(timeline.events.some(({ runId }) => runId === updated.runId));
      }

      await verifyArchiveSearchAndBatchRead(
        adapter.binId,
        expected.map((source) => {
          const key = expectedStateKey(source);
          return {
            itemId: itemIds.get(key)!,
            revisionId: updatedRevisionIds.get(key)!,
            title: source.title(2),
            bodyPattern: /version 2/u,
            sourcePublishedAt: source.sourcePublishedAt(2),
          };
        }),
        options.cli,
      );
    }

    await verifyFeedBodyGapsJourney({
      articleSource: options.articleSource,
      cli: options.cli,
    });

    const requests = (await options.articleSource.requests()).map(
      ({ path }) => path,
    );
    for (const requiredPath of [
      "/openai/news/rss.xml",
      "/openai/news/article",
      "/openai/blog",
      "/blog/runtime-guide.md",
      "/openai/security/advisories/",
      "/openai/security/advisories/codex-cli-rce-cve-2025-59532/",
      "/anthropic/news",
      "/anthropic/news/safety-release",
      "/anthropic/legal",
      "/anthropic/legal/consumer-terms",
      "/anthropic/advisories",
      "/anthropic/advisories/GHSA-jh7p-qr78-84p7",
      "/google/ai/feed.xml",
      "/google/ai/article",
      "/google/deepmind/feed.xml",
      "/google/deepmind/shared-launch",
      "/google/blog/shared-launch",
      "/huggingface/blog/feed.xml",
      "/huggingface/blog/engineering-note",
      "/mistral/news/rss",
      "/mistral/news/ai-update",
    ]) {
      assert.ok(
        requests.includes(requiredPath),
        `No runtime request reached ${requiredPath}.`,
      );
    }
    process.stdout.write(
      "Five article-source adapters passed real lightweight runtime, CLI collect/sync, public current/history/diff reads, and duplicate revision reuse.\n",
    );
  } finally {
    await options.compose(["stop", ...services]);
  }
}
