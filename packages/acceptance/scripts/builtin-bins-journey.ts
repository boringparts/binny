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
};

type BuiltinBinDefinitionId = "arxiv" | "github-releases";

type BuiltinBinDefinition = {
  readonly batch: 1 | 2;
  readonly binId: string;
  readonly identityId: string;
  readonly runtimeService: string;
  readonly binDefinitionId: BuiltinBinDefinitionId;
  readonly config: (origin: string) => unknown;
  readonly syncParams: Readonly<Record<string, unknown>>;
};

type RegisteredBin = {
  readonly id: string;
  readonly binDefinitionId: string;
  readonly binDefinitionVersion: string;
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

const builtinBinDefinitions: readonly BuiltinBinDefinition[] = [
  {
    batch: 2,
    binId: "binny-builtin-arxiv",
    identityId: "binny-builtin-arxiv-identity",
    runtimeService: "runtime-builtin-arxiv",
    binDefinitionId: "arxiv",
    config: (origin) => ({
      feedUrl: `${origin}/arxiv/rss/cs.AI`,
      arxivBaseUrl: origin,
      preferHtml: true,
      includePdfWithHtml: true,
    }),
    syncParams: {},
  },
  {
    batch: 2,
    binId: "binny-builtin-github-releases",
    identityId: "binny-builtin-github-releases-identity",
    runtimeService: "runtime-builtin-github-releases",
    binDefinitionId: "github-releases",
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
    'const response=await fetch("http://127.0.0.1:8080/manifest"); if(!response.ok)process.exit(1); const payload=await response.json(); if(!payload.binDefinition)process.exit(1); console.log(JSON.stringify(payload.binDefinition));',
  ]);
  assert.equal(result.code, 0, result.stderr || result.stdout);
  return JSON.parse(result.stdout) as RuntimeManifest;
}

function assertManifest(
  binDefinition: BuiltinBinDefinition,
  manifest: RuntimeManifest,
): void {
  assert.equal(manifest.id, binDefinition.binDefinitionId);
  assert.ok(
    typeof manifest.version === "string" && manifest.version.length > 0,
    `${binDefinition.binDefinitionId} manifest missing version.`,
  );
  const schema = manifest.extensionsSchema;
  assert.ok(
    schema,
    `${binDefinition.binDefinitionId} manifest missing extensionsSchema.`,
  );
  assert.equal(
    schema.additionalProperties,
    false,
    `${binDefinition.binDefinitionId} extensionsSchema must forbid additionalProperties.`,
  );
  assert.ok(
    schema.properties,
    `${binDefinition.binDefinitionId} extensionsSchema missing properties.`,
  );
  for (const [key, field] of Object.entries(schema.properties)) {
    assert.equal(
      publicFactKeys.has(key),
      false,
      `${binDefinition.binDefinitionId} extensionsSchema must not duplicate ${key}.`,
    );
    assert.ok(
      typeof field.description === "string" && field.description.length > 0,
      `${binDefinition.binDefinitionId} extension ${key} needs a runtime description.`,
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
  binDefinitionId: BuiltinBinDefinitionId,
): readonly ExpectedSyncedItem[] {
  switch (binDefinitionId) {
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

async function runBinDefinitionPostSyncChecks(options: {
  readonly binDefinition: BuiltinBinDefinition;
  readonly matchedItems: ReadonlyMap<
    ExpectedSyncedItem,
    {
      readonly itemId: string;
      readonly revisionId: string;
      readonly item: ArchiveItemRead;
    }
  >;
  readonly cli: Cli;
}): Promise<void> {
  const { binDefinition, matchedItems, cli } = options;

  if (binDefinition.binDefinitionId === "arxiv") {
    const entry = [...matchedItems.values()][0]!;
    const collectV2 = await runAction(
      binDefinition.binId,
      "collect",
      { arxivIds: ["2611.00456v2"] },
      cli,
    );
    const items = committedItems(collectV2);
    assert.equal(items.length, 1);
    assert.equal(items[0]!.itemId, entry.itemId);
    assert.notEqual(items[0]!.revisionId, entry.revisionId);
    const updatedItem = await readItem(entry.itemId, cli);
    const v2State = currentView(updatedItem, binDefinition.binId).state;
    assert.equal(v2State.extensions.paperVersion, "v2");
    assert.equal(v2State.sourceModifiedAt?.precision, "instant");
    assert.equal(
      Date.parse(v2State.sourceModifiedAt?.value ?? ""),
      Date.parse("2026-11-10T10:00:00Z"),
    );
    return;
  }

  if (binDefinition.binDefinitionId === "github-releases") {
    const collectBaseline = await runAction(
      binDefinition.binId,
      "collect",
      { tags: ["v0.9.0"] },
      cli,
    );
    const items = committedItems(collectBaseline);
    assert.equal(items.length, 1);
    const collected = await readItem(items[0]!.itemId, cli);
    const state = currentView(collected, binDefinition.binId).state;
    assert.equal(collected.sourceKey.namespace, "github-releases");
    assert.equal(collected.sourceKey.key, "vllm-project/vllm#9001001");
    assert.equal(state.title, "vLLM v0.9.0 Baseline");
    assert.equal(state.extensions.tagName, "v0.9.0");
    assert.equal(state.extensions.releaseId, 9001001);
  }
}

async function runBuiltinBatch(
  batchBinDefinitions: readonly BuiltinBinDefinition[],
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
  const services = batchBinDefinitions.map(
    ({ runtimeService }) => runtimeService,
  );
  await options.compose([
    "up",
    "--detach",
    "--no-deps",
    "--no-build",
    ...services,
  ]);
  try {
    for (const binDefinition of batchBinDefinitions) {
      const registered = await waitForRegistration(
        options.baseUrl,
        binDefinition.binId,
        options.fetchRegisteredBin,
      );
      assert.equal(registered.id, binDefinition.binId);
      assert.equal(registered.binDefinitionId, binDefinition.binDefinitionId);

      const configured = data<{ readonly id: string }>(
        await options.cli([
          "bin",
          "update",
          binDefinition.binId,
          "--identity",
          binDefinition.identityId,
          "--config",
          JSON.stringify(binDefinition.config(options.source.baseUrl)),
        ]),
        "updated",
      );
      assert.equal(configured.id, binDefinition.binId);
      await options.waitForRuntimeHealth(binDefinition.runtimeService);
      const manifest = await runtimeManifest(
        options.compose,
        binDefinition.runtimeService,
      );
      assertManifest(binDefinition, manifest);
      assert.equal(registered.binDefinitionVersion, manifest.version);
      await options.waitForRuntime(options.baseUrl, binDefinition.binId);
    }

    // Establish initial incremental baselines at v1 (0 archive commits expected).
    await options.source.setBuiltinVersion(1);
    for (const binDefinition of batchBinDefinitions) {
      const baseline = await runAction(
        binDefinition.binId,
        "sync",
        binDefinition.syncParams,
        options.cli,
      );
      assert.equal(
        committedItems(baseline).length,
        0,
        `${binDefinition.binId} baseline sync should commit 0 items.`,
      );
    }

    // Advance fixture sources to v2 and verify incremental discovery, archiving,
    // relations, resources, unchanged re-sync, and archive search + batch-read.
    await options.source.setBuiltinVersion(2);
    for (const binDefinition of batchBinDefinitions) {
      const expected = expectedSyncedItems(binDefinition.binDefinitionId);
      const synced = await runAction(
        binDefinition.binId,
        "sync",
        binDefinition.syncParams,
        options.cli,
      );
      const commits = committedItems(synced);
      assert.equal(
        commits.length,
        expected.length,
        `${binDefinition.binId} v2 sync committed ${String(commits.length)} items, expected ${String(expected.length)}.`,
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
          `${binDefinition.binId} sync did not commit expected item ${spec.namespace}:${spec.key ?? String(spec.keyPattern)}.`,
        );
        const view = currentView(hit.item, binDefinition.binId);
        assert.equal(view.revisionId, hit.commit.revisionId);
        assert.equal(view.state.title, spec.title);
        spec.verifyState(view.state, options.source.baseUrl);
        if (spec.expectPdfResource) {
          assert.ok(
            (hit.revision.state.resources?.length ?? 0) > 0,
            `${binDefinition.binId} missing uploaded resource on revision ${hit.commit.revisionId}.`,
          );
        }
        matched.set(spec, {
          itemId: hit.commit.itemId,
          revisionId: hit.commit.revisionId,
          item: hit.item,
        });
      }

      const repeatedSync = await runAction(
        binDefinition.binId,
        "sync",
        binDefinition.syncParams,
        options.cli,
      );
      assert.equal(
        committedItems(repeatedSync).length,
        0,
        `${binDefinition.binId} unchanged repeat sync must commit 0 items.`,
      );

      await verifyArchiveSearchAndBatchRead(
        binDefinition.binId,
        expected.map((spec) => {
          const entry = matched.get(spec)!;
          return {
            itemId: entry.itemId,
            revisionId: entry.revisionId,
            title: spec.title,
            bodyPattern: spec.bodyPattern,
            sourcePublishedAt: currentView(entry.item, binDefinition.binId)
              .state.sourcePublishedAt,
            ...(spec.expectPdfResource ? { expectPdfResource: true } : {}),
          };
        }),
        options.cli,
      );

      await runBinDefinitionPostSyncChecks({
        binDefinition,
        matchedItems: matched,
        cli: options.cli,
      });
    }
  } finally {
    await options.compose(["stop", ...services]);
  }
}

/** Runs the formal CLI/runtime/archive journey for the public example binDefinitions (`arxiv`, `github-releases`). */
export async function runBuiltinBinsJourney(options: {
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
    await runBuiltinBatch(builtinBinDefinitions, options);

    const requestPaths = new Set(
      (await options.source.requests()).map(({ path }) => path),
    );
    for (const requiredPath of [
      "/arxiv/rss/cs.AI",
      "/abs/2611.00456",
      "/html/2611.00456v1",
      "/pdf/2611.00456v1",
      "/github-releases/vllm-project/vllm/releases.atom",
      "/github-releases/api/repos/vllm-project/vllm/releases/tags/v0.9.1",
      "/github-releases/api/repos/vllm-project/vllm/releases/tags/v0.9.0",
    ]) {
      assert.ok(
        requestPaths.has(requiredPath),
        `No runtime request reached ${requiredPath}.`,
      );
    }

    process.stdout.write(
      "Public example bin definitions (arxiv, github-releases) passed real runtime, CLI sync/collect, PDF/metadata verification, and archive search/batch-read.\n",
    );
  } finally {
    await options.source.setBuiltinVersion(1);
  }
}
