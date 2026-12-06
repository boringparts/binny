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
  readonly requests: () => Promise<
    readonly {
      readonly path: string;
      readonly authorized?: boolean;
    }[]
  >;
  readonly setBuiltinVersion: (version: 1 | 2) => Promise<void>;
};

type BuiltinBinDefinitionId = "arxiv" | "github";

type BuiltinBinDefinition = {
  readonly binId: string;
  readonly identityId: string;
  readonly runtimeService: string;
  readonly binDefinitionId: BuiltinBinDefinitionId;
  readonly config: (origin: string) => unknown;
  readonly syncParams: Readonly<Record<string, unknown>>;
  readonly baselineCollect?: {
    readonly params: unknown;
    readonly expectedCount: number;
  };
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

type BinLastRun = {
  readonly runId: string;
  readonly action: string;
  readonly status: string;
  readonly triggerType: string;
  readonly createdAt: string;
  readonly startedAt?: string;
  readonly finishedAt?: string;
  readonly stopReasonCode?: string;
};

type BinDetails = {
  readonly id: string;
  readonly binDefinitionId: string;
  readonly binDefinitionVersion: string;
  readonly config: Record<string, unknown>;
  readonly lastRun: BinLastRun | null;
};

type RuntimeManifest = {
  readonly id?: unknown;
  readonly version?: unknown;
  readonly extensionsSchema?: {
    readonly additionalProperties?: unknown;
    readonly properties?: Record<string, { readonly description?: unknown }>;
  };
};

type CollectedItem = {
  readonly namespace: string;
  readonly key: string;
  readonly itemId: string;
  readonly revisionId: string;
  readonly title: string | null;
};

type ExpectedSyncedItem = {
  readonly namespace: string;
  readonly key?: string;
  readonly keyPattern?: RegExp;
  readonly title: string;
  readonly bodyPattern: RegExp;
  readonly expectResource?: boolean;
  readonly previousRevisionId?: string | null;
  readonly verifyState: (state: ArchiveState, origin: string) => void;
};

const publicFactKeys = new Set([
  "title",
  "sourcePublishedAt",
  "sourceModifiedAt",
]);

const baselineCommitSha = "1111111111111111111111111111111111111111";
const newCommitSha = "2222222222222222222222222222222222222222";

const builtinBinDefinitions: readonly BuiltinBinDefinition[] = [
  {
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
    binId: "binny-builtin-github",
    identityId: "binny-builtin-github-identity",
    runtimeService: "runtime-builtin-github",
    binDefinitionId: "github",
    config: (origin) => ({
      apiBaseUrl: `${origin}/github/api`,
      rawBaseUrl: `${origin}/github/raw`,
      webBaseUrl: origin,
      orgs: ["example-org"],
      releases: ["vllm-project/vllm"],
      commits: [
        {
          repository: "example-org/example-repo",
          branch: "main",
          maxCommitsPerSync: 20,
        },
      ],
      documents: [
        {
          repository: "example-org/example-repo",
          path: "docs/guide.md",
          branch: "main",
        },
      ],
    }),
    syncParams: {},
    baselineCollect: {
      params: {
        releases: {
          tags: [{ repository: "vllm-project/vllm", tag: "v0.9.0" }],
        },
        commits: {
          shas: [
            { repository: "example-org/example-repo", sha: baselineCommitSha },
          ],
        },
        documents: {
          targets: [
            {
              repository: "example-org/example-repo",
              path: "docs/guide.md",
              branch: "main",
            },
          ],
        },
      },
      expectedCount: 3,
    },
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
  action: "check" | "sync" | "collect",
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
  baselineItems: readonly CollectedItem[],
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
          expectResource: true,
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
    case "github": {
      const baselineDocument = baselineItems.find(
        (item) => item.namespace === "github:document",
      );
      assert.ok(
        baselineDocument !== undefined,
        "The github baseline collect must archive the tracked document.",
      );
      return [
        {
          namespace: "github:release",
          key: "vllm-project/vllm#9001002",
          title: "vllm-project/vllm v0.9.1: Kernel and scheduling improvements",
          bodyPattern: /Faster attention kernels and scheduling/u,
          expectResource: true,
          previousRevisionId: null,
          verifyState(state) {
            assert.equal(state.sourcePublishedAt?.precision, "instant");
            assert.equal(
              Date.parse(state.sourcePublishedAt?.value ?? ""),
              Date.parse("2026-11-09T14:00:00Z"),
            );
            assert.equal(state.sourceModifiedAt?.precision, "instant");
            assert.equal(state.extensions.recordType, "release");
            assert.equal(state.extensions.repository, "vllm-project/vllm");
            assert.equal(state.extensions.owner, "vllm-project");
            assert.equal(state.extensions.repo, "vllm");
            assert.equal(state.extensions.tagName, "v0.9.1");
            const releaseMeta = state.extensions.releaseMeta as {
              readonly releaseId?: unknown;
              readonly assets?: readonly { readonly name?: unknown }[];
            };
            assert.equal(releaseMeta.releaseId, 9001002);
            assert.deepEqual(
              releaseMeta.assets?.map((asset) => asset.name),
              ["vllm-v0.9.1.whl"],
            );
          },
        },
        {
          namespace: "github:repo",
          key: "example-org/new-repo",
          title: "example-org/new-repo: Newly published repository",
          bodyPattern:
            /The first public repository published by the fixture organization/u,
          expectResource: true,
          previousRevisionId: null,
          verifyState(state) {
            assert.equal(state.sourcePublishedAt?.precision, "instant");
            assert.equal(
              Date.parse(state.sourcePublishedAt?.value ?? ""),
              Date.parse("2026-11-25T10:00:00Z"),
            );
            assert.equal(state.extensions.recordType, "repo");
            assert.equal(state.extensions.repository, "example-org/new-repo");
            assert.equal(state.extensions.branch, "main");
            const repoMeta = state.extensions.repoMeta as {
              readonly description?: unknown;
              readonly defaultBranch?: unknown;
            };
            assert.equal(repoMeta.description, "Newly published repository");
            assert.equal(repoMeta.defaultBranch, "main");
          },
        },
        {
          namespace: "github:commit",
          key: `example-org/example-repo@${newCommitSha}`,
          title:
            "example-org/example-repo@2222222: Add benchmark table to the archive guide",
          bodyPattern: /Add benchmark table to the archive guide/u,
          previousRevisionId: null,
          verifyState(state) {
            assert.equal(state.sourcePublishedAt?.precision, "instant");
            assert.equal(
              Date.parse(state.sourcePublishedAt?.value ?? ""),
              Date.parse("2026-11-12T10:00:00Z"),
            );
            assert.equal(state.extensions.recordType, "commit");
            assert.equal(state.extensions.branch, "main");
            assert.equal(state.extensions.commitSha, newCommitSha);
            const commitMeta = state.extensions.commitMeta as {
              readonly changedFilesCount?: unknown;
              readonly files?: readonly {
                readonly filename?: unknown;
                readonly status?: unknown;
              }[];
            };
            assert.equal(commitMeta.changedFilesCount, 1);
            assert.deepEqual(commitMeta.files, [
              {
                filename: "docs/guide.md",
                status: "modified",
                additions: 4,
                deletions: 1,
                changes: 5,
              },
            ]);
            assert.doesNotMatch(
              state.body?.markdown ?? "",
              /fixture-patch-must-not-be-archived/u,
            );
          },
        },
        {
          namespace: "github:document",
          key: "example-org/example-repo:main:docs/guide.md",
          title: "example-org/example-repo (docs/guide.md)",
          bodyPattern:
            /The revised guide adds incremental synchronization details/u,
          expectResource: true,
          previousRevisionId: baselineDocument.revisionId,
          verifyState(state) {
            assert.equal(state.sourcePublishedAt, null);
            assert.equal(state.sourceModifiedAt, null);
            assert.equal(state.extensions.recordType, "document");
            assert.equal(state.extensions.branch, "main");
            assert.equal(state.extensions.documentPath, "docs/guide.md");
            const documentMeta = state.extensions.documentMeta as {
              readonly blobSha?: unknown;
            };
            assert.equal(documentMeta.blobSha, "doc-blob-v2");
          },
        },
      ];
    }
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
    readonly expectResource?: boolean;
    readonly previousRevisionId?: string | null;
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
        readonly previousRevisionId: string | null;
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
    if ("previousRevisionId" in expected) {
      assert.equal(
        match.previousRevisionId,
        expected.previousRevisionId,
        `archive search for ${binId} returned an unexpected previousRevisionId for ${expected.itemId}.`,
      );
    }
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
    if (expected.expectResource) {
      assert.ok(
        (entry.resources ?? []).some((res) => res.status === "available"),
        `${binId} expected an available archived resource in batch-read for ${expected.title}.`,
      );
    }
  }
}

async function collectBaselineItems(
  binDefinition: BuiltinBinDefinition,
  cli: Cli,
): Promise<readonly CollectedItem[]> {
  const baselineCollect = binDefinition.baselineCollect;
  assert.ok(
    baselineCollect !== undefined,
    `${binDefinition.binDefinitionId} has no baseline collect step.`,
  );
  const run = await runAction(
    binDefinition.binId,
    "collect",
    baselineCollect.params,
    cli,
  );
  const commits = committedItems(run);
  assert.equal(
    commits.length,
    baselineCollect.expectedCount,
    `${binDefinition.binId} baseline collect committed ${String(commits.length)} items, expected ${String(baselineCollect.expectedCount)}.`,
  );
  const items: CollectedItem[] = [];
  for (const commit of commits) {
    const item = await readItem(commit.itemId, cli);
    items.push({
      namespace: item.sourceKey.namespace,
      key: item.sourceKey.key,
      itemId: commit.itemId,
      revisionId: commit.revisionId,
      title: currentView(item, binDefinition.binId).state.title,
    });
  }
  return items;
}

async function verifyGithubCheck(
  binDefinition: BuiltinBinDefinition,
  cli: Cli,
  githubToken: string,
): Promise<void> {
  const run = await runAction(binDefinition.binId, "check", {}, cli);
  const output = run.result?.output as
    | {
        readonly availability?: unknown;
        readonly authenticated?: unknown;
        readonly scope?: unknown;
        readonly rateLimit?: {
          readonly limit?: unknown;
          readonly remaining?: unknown;
        } | null;
        readonly problems?: readonly unknown[];
      }
    | undefined;
  assert.ok(output);
  assert.equal(output.availability, "available");
  assert.equal(output.authenticated, true);
  assert.deepEqual(output.scope, [
    "orgs:example-org",
    "releases:vllm-project/vllm",
    "commits:example-org/example-repo@main",
    "documents:example-org/example-repo:docs/guide.md",
  ]);
  assert.equal(output.rateLimit?.limit, 5000);
  assert.deepEqual(output.problems, []);
  assert.equal(
    JSON.stringify(run).includes(githubToken),
    false,
    "The github check run must not echo the runtime token.",
  );
}

async function verifyGithubLastRun(
  binDefinition: BuiltinBinDefinition,
  lastRunId: string,
  baseUrl: string,
): Promise<void> {
  const detailResponse = await fetch(
    `${baseUrl}/bins/${encodeURIComponent(binDefinition.binId)}`,
  );
  assert.equal(detailResponse.status, 200);
  const details = (await detailResponse.json()) as BinDetails;
  assert.equal(details.id, binDefinition.binId);
  assert.ok(details.lastRun, `${binDefinition.binId} must expose lastRun.`);
  assert.equal(details.lastRun.runId, lastRunId);
  assert.equal(details.lastRun.action, "sync");
  assert.equal(details.lastRun.status, "completed");
  assert.equal(details.lastRun.triggerType, "manual");
  assert.ok(details.lastRun.stopReasonCode);
  assert.ok(Number.isFinite(Date.parse(details.lastRun.createdAt)));
  assert.ok(details.lastRun.finishedAt !== undefined);

  const listResponse = await fetch(`${baseUrl}/bins`);
  assert.equal(listResponse.status, 200);
  const list = (await listResponse.json()) as {
    readonly bins: readonly BinDetails[];
  };
  const listed = list.bins.find((bin) => bin.id === binDefinition.binId);
  assert.ok(listed);
  assert.deepEqual(listed.lastRun, details.lastRun);
}

async function verifyGithubPersistentConfig(
  binDefinition: BuiltinBinDefinition,
  cli: Cli,
  githubToken: string,
): Promise<void> {
  const details = data<BinDetails>(
    await cli(["bin", "get", binDefinition.binId]),
    "found",
  );
  assert.equal(details.binDefinitionId, "github");
  const serializedConfig = JSON.stringify(details.config);
  assert.match(serializedConfig, /"apiBaseUrl":"[^"]*\/github\/api"/u);
  assert.match(serializedConfig, /"rawBaseUrl":"[^"]*\/github\/raw"/u);
  assert.match(serializedConfig, /"orgs":\["example-org"\]/u);
  assert.match(serializedConfig, /"releases":\["vllm-project\/vllm"\]/u);
  assert.match(serializedConfig, /"commits":\[/u);
  assert.match(serializedConfig, /"repository":"example-org\/example-repo"/u);
  assert.match(serializedConfig, /"branch":"main"/u);
  assert.match(serializedConfig, /"documents":\[/u);
  assert.match(serializedConfig, /"path":"docs\/guide\.md"/u);
  assert.equal(
    JSON.stringify(details).includes(githubToken),
    false,
    "The github bin configuration and details must not contain the runtime token.",
  );
}

async function verifyGithubRevisionComparison(
  binId: string,
  baselineItems: readonly CollectedItem[],
  matched: ReadonlyMap<
    ExpectedSyncedItem,
    {
      readonly itemId: string;
      readonly revisionId: string;
    }
  >,
  cli: Cli,
): Promise<void> {
  const documentExpectation = [...matched.keys()].find(
    (item) => item.namespace === "github:document",
  );
  assert.ok(documentExpectation);
  const documentMatch = matched.get(documentExpectation)!;
  const baselineDocument = baselineItems.find(
    (item) => item.namespace === "github:document",
  );
  assert.ok(baselineDocument);

  const page = data<{
    readonly results: readonly {
      readonly itemId: string;
      readonly matches: readonly {
        readonly binId: string;
        readonly revisionId: string;
        readonly previousRevisionId: string | null;
      }[];
    }[];
  }>(
    await cli([
      "archive",
      "search",
      "--query",
      JSON.stringify({ bins: [binId], limit: 500 }),
    ]),
    "found",
  );
  assert.ok(
    page.results.length > 0 && page.results.length <= 500,
    "A limit: 500 search page must return between 1 and 500 results.",
  );
  const documentHit = page.results.find(
    (result) => result.itemId === documentMatch.itemId,
  );
  assert.ok(documentHit);
  const documentMatchView = documentHit.matches.find(
    (match) =>
      match.binId === binId && match.revisionId === documentMatch.revisionId,
  );
  assert.ok(documentMatchView);
  assert.equal(
    documentMatchView.previousRevisionId,
    baselineDocument.revisionId,
    "The revised document must point at its baseline revision.",
  );

  const item = await readItem(documentMatch.itemId, cli);
  assert.equal(item.revisions.length, 2);
  const baselineRevision = await readRevision(baselineDocument.revisionId, cli);
  assert.match(
    baselineRevision.state.body?.markdown ??
      baselineRevision.state.body?.text ??
      "",
    /The baseline guide explains the archive pipeline/u,
  );
}

async function verifyGithubBaselineItems(
  binDefinition: BuiltinBinDefinition,
  baselineItems: readonly CollectedItem[],
  cli: Cli,
): Promise<void> {
  const expectedTitles = new Map<string, string>([
    ["github:release", "vllm-project/vllm v0.9.0"],
    [
      "github:commit",
      "example-org/example-repo@1111111: Initial archive pipeline",
    ],
    ["github:document", "example-org/example-repo (docs/guide.md)"],
  ]);
  assert.deepEqual(
    baselineItems.map((item) => item.namespace).sort(),
    [...expectedTitles.keys()].sort(),
  );
  for (const baseline of baselineItems) {
    const item = await readItem(baseline.itemId, cli);
    assert.equal(item.sourceKey.namespace, baseline.namespace);
    assert.equal(item.sourceKey.key, baseline.key);
    assert.equal(
      currentView(item, binDefinition.binId).state.title,
      expectedTitles.get(baseline.namespace),
    );
  }

  const release = baselineItems.find(
    (item) => item.namespace === "github:release",
  )!;
  const releaseItem = await readItem(release.itemId, cli);
  const releaseState = currentView(releaseItem, binDefinition.binId).state;
  assert.equal(releaseState.extensions.recordType, "release");
  assert.equal(releaseState.extensions.tagName, "v0.9.0");
  assert.equal(
    (releaseState.extensions.releaseMeta as { releaseId?: unknown }).releaseId,
    9001001,
  );

  const commit = baselineItems.find(
    (item) => item.namespace === "github:commit",
  )!;
  const commitState = currentView(
    await readItem(commit.itemId, cli),
    binDefinition.binId,
  ).state;
  assert.equal(commitState.extensions.recordType, "commit");
  assert.equal(commitState.extensions.commitSha, baselineCommitSha);
  assert.doesNotMatch(
    commitState.body?.markdown ?? "",
    /fixture-patch-must-not-be-archived/u,
  );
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
  readonly baselineItems: readonly CollectedItem[];
  readonly repeatedSyncRunId: string;
  readonly baseUrl: string;
  readonly githubToken: string;
  readonly cli: Cli;
}): Promise<void> {
  const { binDefinition, matchedItems, baselineItems, cli } = options;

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

  await verifyGithubLastRun(
    binDefinition,
    options.repeatedSyncRunId,
    options.baseUrl,
  );
  await verifyGithubPersistentConfig(binDefinition, cli, options.githubToken);
  await verifyGithubBaselineItems(binDefinition, baselineItems, cli);
  await verifyGithubRevisionComparison(
    binDefinition.binId,
    baselineItems,
    matchedItems,
    cli,
  );
  for (const baseline of baselineItems) {
    const archived = await readItem(baseline.itemId, cli);
    assert.equal(
      JSON.stringify(archived).includes(options.githubToken),
      false,
      "Archived GitHub items must not contain the runtime token.",
    );
  }
  for (const entry of matchedItems.values()) {
    assert.equal(
      JSON.stringify(entry.item).includes(options.githubToken),
      false,
      "Archived GitHub views must not contain the runtime token.",
    );
    const revision = await readRevision(entry.revisionId, cli);
    assert.equal(
      JSON.stringify(revision).includes(options.githubToken),
      false,
      "Archived GitHub revisions must not contain the runtime token.",
    );
  }
  await verifyGithubCheck(binDefinition, cli, options.githubToken);
}

async function runBuiltinBatch(
  batchBinDefinitions: readonly BuiltinBinDefinition[],
  options: {
    readonly baseUrl: string;
    readonly source: BuiltinSourceControl;
    readonly cli: Cli;
    readonly compose: Compose;
    readonly githubToken: string;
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

    // Establish initial incremental baselines at v1.
    await options.source.setBuiltinVersion(1);
    for (const binDefinition of batchBinDefinitions) {
      const baseline = await runAction(
        binDefinition.binId,
        "sync",
        binDefinition.syncParams,
        options.cli,
      );
      const expectedBaselineCommits =
        binDefinition.binDefinitionId === "github" ? 1 : 0;
      assert.equal(
        committedItems(baseline).length,
        expectedBaselineCommits,
        `${binDefinition.binId} baseline sync should commit ${String(expectedBaselineCommits)} items.`,
      );
    }

    // Explicitly archive the baseline material that the revision comparison
    // needs before the fixture advances to v2.
    const baselineItemsByDefinition = new Map<
      BuiltinBinDefinitionId,
      readonly CollectedItem[]
    >();
    for (const binDefinition of batchBinDefinitions) {
      if (binDefinition.baselineCollect === undefined) continue;
      baselineItemsByDefinition.set(
        binDefinition.binDefinitionId,
        await collectBaselineItems(binDefinition, options.cli),
      );
    }

    // Advance fixture sources to v2 and verify incremental discovery, archiving,
    // relations, resources, unchanged re-sync, and archive search + batch-read.
    await options.source.setBuiltinVersion(2);
    for (const binDefinition of batchBinDefinitions) {
      const baselineItems =
        baselineItemsByDefinition.get(binDefinition.binDefinitionId) ?? [];
      const expected = expectedSyncedItems(
        binDefinition.binDefinitionId,
        baselineItems,
      );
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
        if (spec.expectResource) {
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
            ...(spec.expectResource ? { expectResource: true } : {}),
            ...("previousRevisionId" in spec
              ? { previousRevisionId: spec.previousRevisionId }
              : {}),
          };
        }),
        options.cli,
      );

      await runBinDefinitionPostSyncChecks({
        binDefinition,
        matchedItems: matched,
        baselineItems,
        repeatedSyncRunId: repeatedSync.runId,
        baseUrl: options.baseUrl,
        githubToken: options.githubToken,
        cli: options.cli,
      });
    }
  } finally {
    await options.compose(["stop", ...services]);
  }
}

/**
 * Runs the formal CLI/runtime/archive journey for the public example bin
 * definitions (`arxiv`, `github`).
 */
export async function runBuiltinBinsJourney(options: {
  readonly baseUrl: string;
  readonly source: BuiltinSourceControl;
  readonly cli: Cli;
  readonly compose: Compose;
  readonly githubToken: string;
  readonly fetchRegisteredBin: (
    baseUrl: string,
    binId: string,
  ) => Promise<RegisteredBin>;
  readonly waitForRuntime: (baseUrl: string, binId: string) => Promise<void>;
  readonly waitForRuntimeHealth: (service: string) => Promise<void>;
}): Promise<void> {
  try {
    await runBuiltinBatch(builtinBinDefinitions, options);

    const requests = await options.source.requests();
    const requestPaths = new Set(requests.map(({ path }) => path));
    for (const requiredPath of [
      "/arxiv/rss/cs.AI",
      "/abs/2611.00456",
      "/html/2611.00456v1",
      "/pdf/2611.00456v1",
      "/github/api/rate_limit",
      "/github/api/orgs/example-org",
      "/github/api/orgs/example-org/repos",
      "/github/api/repos/example-org/example-repo/readme",
      "/github/api/repos/example-org/new-repo/readme",
      "/github/api/repos/vllm-project/vllm/releases",
      "/github/api/repos/vllm-project/vllm/releases/tags/v0.9.0",
      "/github/api/repos/example-org/example-repo/commits",
      `/github/api/repos/example-org/example-repo/commits/${baselineCommitSha}`,
      `/github/api/repos/example-org/example-repo/commits/${newCommitSha}`,
      "/github/api/repos/example-org/example-repo/contents/docs/guide.md",
      "/github/raw/example-org/example-repo/main/assets/architecture.png",
      "/github/raw/example-org/example-repo/main/images/banner.png",
      "/github/raw/example-org/example-repo/main/docs/images/guide.png",
      "/github/raw/example-org/new-repo/main/assets/diagram.png",
      "/github/raw/vllm-project/vllm/v0.9.1/charts/benchmark.png",
      "/external/logo.png",
    ]) {
      assert.ok(
        requestPaths.has(requiredPath),
        `No runtime request reached ${requiredPath}.`,
      );
    }

    const badgeRequests = requests.filter(({ path }) =>
      path.endsWith("/badge.svg"),
    );
    assert.deepEqual(
      badgeRequests,
      [],
      "Dynamic badge images must be stripped before any download request.",
    );

    for (const request of requests) {
      if (request.path.startsWith("/github/")) {
        assert.equal(
          request.authorized,
          true,
          `GitHub API or raw request ${request.path} must carry authorization.`,
        );
      }
      assert.equal(
        request.path.includes(options.githubToken),
        false,
        `The runtime token leaked into the request path ${request.path}.`,
      );
    }
    const externalMediaRequests = requests.filter(
      ({ path }) => path === "/external/logo.png",
    );
    assert.ok(externalMediaRequests.length > 0);
    for (const request of externalMediaRequests) {
      assert.equal(
        request.authorized,
        false,
        "Media from a non-GitHub origin must not receive the authorization header.",
      );
    }

    process.stdout.write(
      "Public example bin definitions (arxiv, github) passed real runtime, CLI sync/collect/check, media, revision comparison, last-run facts, and archive search/batch-read.\n",
    );
  } finally {
    await options.source.setBuiltinVersion(1);
  }
}
