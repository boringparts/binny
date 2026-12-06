import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { createApiClient } from "@binny/api/client";
import {
  archiveQueryContractVersion,
  publicApiProtocolVersion,
  serviceCapabilities,
  type ServiceMetadata,
} from "@binny/contracts";
import {
  defineCommandScenarios,
  defineFailureScenarios,
  runCliScenario,
  type CliScenario,
} from "@boringparts/cli-contract/testing";

import { createCliContract } from "../../src/main.ts";

const contract = createCliContract({ commandName: "binny", version: "1.0.0" });
type Scenario = CliScenario<typeof contract>;

const apiUrl = "http://service.test";
const matchingMetadata: ServiceMetadata = {
  product: { name: "Binny", version: "1.2.3" },
  protocols: { httpApi: publicApiProtocolVersion },
  capabilities: Object.values(serviceCapabilities),
  contracts: {
    archiveQuery: { version: archiveQueryContractVersion, path: "/meta/query" },
  },
};
const at = "2026-01-01T00:00:00.000Z";
const binId = "rss-main";
const runId = "550e8400-e29b-41d4-a716-446655440000";
const scheduleId = "550e8400-e29b-41d4-a716-446655440001";
const sessionId = "550e8400-e29b-41d4-a716-446655440002";
const itemId = "550e8400-e29b-41d4-a716-446655440003";
const revisionId = "550e8400-e29b-41d4-a716-446655440004";
const commitId = "550e8400-e29b-41d4-a716-446655440005";
const resourceId = "550e8400-e29b-41d4-a716-446655440006";
const binPath = `/bins/${binId}`;
const runPath = `${binPath}/runs/${runId}`;
const sessionPath = `${binPath}/human-sessions/${sessionId}`;
const schedulePath = `${binPath}/schedules/${scheduleId}`;
const itemPath = `/archives/items/${itemId}`;

const bin = {
  id: binId,
  binDefinitionId: "rss",
  identityId: "feed-reader",
  config: {},
  runtimeSleep: { idleTimeoutSeconds: null },
  status: "active",
  execution: { status: "offline", reason: "runtime_not_connected" },
  sourceStateSnapshot: { freshness: "unknown" },
  lastRun: null,
  createdAt: at,
  updatedAt: at,
};
const run = {
  runId,
  binId,
  action: "collect",
  binDefinitionId: "rss",
  binDefinitionVersion: "1.0.0",
  status: "queued",
  trigger: { kind: "manual" },
  createdAt: at,
  referenceTime: at,
};
const session = {
  sessionId,
  binId,
  status: "ready",
  port: 49520,
  requestedAt: at,
  updatedAt: at,
  readyAt: at,
};
const schedule = {
  scheduleId,
  binId,
  expression: "0 */5 * * * *",
  timeZone: "UTC",
  action: "collect",
  params: {},
  overlapPolicy: "queue",
  enabled: true,
  nextDueAt: at,
  createdAt: at,
  updatedAt: at,
};
const snapshot = { asOf: "1", mode: "current" };
const sourceKey = { namespace: "rss", key: "item" };
const reference = { itemId, binId, revisionId, archiveSeq: "1" };
const unchanged = { status: "unchanged" };

function scenario(
  argv: readonly string[],
  route?: { readonly request: string; readonly respond: () => Response },
  metadata: Awaited<
    ReturnType<Scenario["dependencies"]["getServiceMetadata"]>
  > = {
    ok: true,
    metadata: matchingMetadata,
  },
): Scenario {
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const { url, method } = new Request(input, init);
    assert.equal(new URL(url).origin, apiUrl);
    assert.equal(`${method} ${new URL(url).pathname}`, route?.request);
    assert.ok(route);
    return route.respond();
  };
  return {
    argv,
    dependencies: {
      apiUrl,
      createClient: (fetchOverride) =>
        createApiClient(apiUrl, { fetch: fetchOverride ?? fetch }),
      getServiceMetadata: async () => metadata,
      fetchImplementation: fetch,
      metadataRetry: { maxRetries: 0 },
    },
  };
}

function responds(
  argv: readonly string[],
  request: string,
  body: unknown,
  status = 200,
): Scenario {
  return scenario(argv, {
    request,
    respond: () => Response.json(body, { status }),
  });
}

void describe("compiled CLI command scenarios", () => {
  const commands = defineCommandScenarios(contract, {
    serviceInfo: scenario(["service", "info"]),
    serviceQueryContract: responds(
      ["service", "query-contract"],
      "GET /meta/query",
      {
        version: archiveQueryContractVersion,
        operations: {
          search: {
            method: "POST",
            path: "/archives/search",
            requestSchema: { type: "object" },
            responseSchema: { type: "object" },
          },
        },
      },
    ),
    archiveSearch: responds(
      ["archive", "search", "--query", "{}"],
      "POST /archives/search",
      { snapshot, candidatesIncluded: true, results: [], hasMore: false },
    ),
    archiveBatchRead: responds(
      ["archive", "batch-read", "--references", JSON.stringify([reference])],
      "POST /archives/batch-read",
      {
        results: [
          { index: 0, reference, status: "unreadable", reason: "not_found" },
        ],
      },
    ),
    binList: responds(["bin", "list"], "GET /bins", { bins: [] }),
    binGet: responds(["bin", "get", binId], `GET ${binPath}`, bin),
    binActions: responds(["bin", "actions", binId], `GET ${binPath}/actions`, {
      actions: { collect: { description: "Collect feed entries." } },
    }),
    binExtensionFields: responds(
      ["bin", "extension-fields", binId],
      `GET ${binPath}/extension-fields`,
      {
        binDefinitionId: "rss",
        binDefinitionVersion: "1.0.0",
        fields: {},
        summaryFields: [],
        searchRelations: {},
      },
    ),
    binConfigSchema: responds(
      ["bin", "config-schema", binId],
      `GET ${binPath}/config-schema`,
      {
        binDefinitionId: "rss",
        binDefinitionVersion: "1.0.0",
        configSchema: { type: "object" },
      },
    ),
    binUpdate: responds(
      ["bin", "update", binId, "--identity", "feed-reader"],
      `PATCH ${binPath}`,
      bin,
    ),
    binDisable: responds(["bin", "disable", binId], `POST ${binPath}/disable`, {
      ...bin,
      status: "disabled",
    }),
    binEnable: responds(
      ["bin", "enable", binId],
      `POST ${binPath}/enable`,
      bin,
    ),
    binRemove: responds(["bin", "remove", binId], `DELETE ${binPath}`, {
      removed: true,
      id: binId,
    }),
    runTrigger: responds(
      ["run", "trigger", binId, "collect"],
      `POST ${binPath}/runs`,
      run,
      202,
    ),
    runList: responds(["run", "list"], "GET /runs", { runs: [] }),
    runGet: responds(["run", "get", binId, runId], `GET ${runPath}`, run),
    runCancel: responds(
      ["run", "cancel", binId, runId],
      `POST ${runPath}/cancel`,
      {
        ...run,
        status: "cancelling",
      },
    ),
    humanOpen: responds(
      ["human", "open", binId],
      `POST ${binPath}/human-sessions`,
      { ...session, password: "Ab12Cd34" },
      201,
    ),
    humanGet: responds(
      ["human", "get", binId, sessionId],
      `GET ${sessionPath}`,
      session,
    ),
    humanClose: responds(
      ["human", "close", binId, sessionId],
      `POST ${sessionPath}/close`,
      { ...session, status: "closing" },
    ),
    scheduleCreate: responds(
      [
        "schedule",
        "create",
        binId,
        "--expression",
        schedule.expression,
        "--time-zone",
        schedule.timeZone,
        "--action",
        schedule.action,
      ],
      `POST ${binPath}/schedules`,
      schedule,
      201,
    ),
    scheduleList: responds(["schedule", "list"], "GET /schedules", {
      schedules: [],
    }),
    scheduleGet: responds(
      ["schedule", "get", binId, scheduleId],
      `GET ${schedulePath}`,
      schedule,
    ),
    scheduleUpdate: responds(
      ["schedule", "update", binId, scheduleId, "--time-zone", "UTC"],
      `PATCH ${schedulePath}`,
      schedule,
    ),
    scheduleDisable: responds(
      ["schedule", "disable", binId, scheduleId],
      `POST ${schedulePath}/disable`,
      { ...schedule, enabled: false },
    ),
    scheduleEnable: responds(
      ["schedule", "enable", binId, scheduleId],
      `POST ${schedulePath}/enable`,
      schedule,
    ),
    scheduleRemove: responds(
      ["schedule", "remove", binId, scheduleId],
      `DELETE ${schedulePath}`,
      { removed: true, scheduleId },
    ),
    archiveItem: responds(["archive", "item", itemId], `GET ${itemPath}`, {
      itemId,
      sourceKey,
      snapshot,
      views: [],
      revisions: [],
      observations: [],
    }),
    archiveDelete: responds(
      ["archive", "delete", itemId],
      `DELETE ${itemPath}`,
      {
        itemId,
        deletedItemIds: [itemId],
        deletionSeq: "2",
        deleted: true,
      },
    ),
    archiveTimeline: responds(
      ["archive", "timeline", itemId],
      `GET ${itemPath}/timeline`,
      { itemId, snapshot, events: [] },
    ),
    archiveRelations: responds(
      [
        "archive",
        "relations",
        itemId,
        "--bin",
        binId,
        "--direction",
        "outgoing",
      ],
      `GET ${itemPath}/relations`,
      { itemId, binId, direction: "outgoing", snapshot, relations: [] },
    ),
    archiveRevision: responds(
      ["archive", "revision", revisionId],
      `GET /archives/revisions/${revisionId}`,
      {
        revisionId,
        itemId,
        sourceKey,
        stateHash: "a".repeat(64),
        state: {
          title: "Archived item",
          sourcePublishedAt: null,
          sourceModifiedAt: null,
          extensions: {},
          capture: { scope: {}, completeness: "complete", missing: [] },
        },
      },
    ),
    archiveRevisionDiff: responds(
      ["archive", "diff", revisionId, revisionId],
      `GET /archives/revisions/${revisionId}/diff/${revisionId}`,
      {
        itemId,
        firstRevisionId: revisionId,
        secondRevisionId: revisionId,
        fields: {
          title: unchanged,
          sourcePublishedAt: unchanged,
          sourceRef: unchanged,
          sourceModifiedAt: unchanged,
          extensions: unchanged,
          body: unchanged,
          capture: unchanged,
        },
        resources: { added: [], removed: [] },
        hasChanges: false,
      },
    ),
    archiveCommit: responds(
      ["archive", "commit", commitId],
      `GET /archives/commits/${commitId}`,
      {
        commitId,
        archiveSeq: "1",
        binId,
        observedAt: at,
        recordedAt: at,
        items: [{ itemId, revisionId, sourceKey }],
        relations: [],
      },
    ),
    archiveResource: scenario(
      ["archive", "resource", resourceId, "--save-to", "resource.bin"],
      {
        request: `GET /resources/${resourceId}`,
        respond: () =>
          new Response("bytes", {
            headers: {
              "content-type": "application/octet-stream",
              "content-length": "5",
              etag: `"${"a".repeat(64)}"`,
            },
          }),
      },
    ),
    cliContract: scenario(["contract"]),
  });

  function metadataUnavailable(command: keyof typeof commands) {
    return {
      apiError: scenario(commands[command].argv, undefined, {
        ok: false,
        error: {
          code: "service_metadata_unavailable",
          message: "Service metadata is unavailable.",
        },
      }),
    };
  }

  const failures = defineFailureScenarios(contract, {
    serviceInfo: metadataUnavailable("serviceInfo"),
    serviceQueryContract: metadataUnavailable("serviceQueryContract"),
    archiveSearch: metadataUnavailable("archiveSearch"),
    archiveBatchRead: metadataUnavailable("archiveBatchRead"),
    binList: metadataUnavailable("binList"),
    binGet: metadataUnavailable("binGet"),
    binActions: metadataUnavailable("binActions"),
    binExtensionFields: metadataUnavailable("binExtensionFields"),
    binConfigSchema: metadataUnavailable("binConfigSchema"),
    binUpdate: metadataUnavailable("binUpdate"),
    binDisable: metadataUnavailable("binDisable"),
    binEnable: metadataUnavailable("binEnable"),
    binRemove: metadataUnavailable("binRemove"),
    runTrigger: metadataUnavailable("runTrigger"),
    runList: metadataUnavailable("runList"),
    runGet: metadataUnavailable("runGet"),
    runCancel: metadataUnavailable("runCancel"),
    humanOpen: metadataUnavailable("humanOpen"),
    humanGet: metadataUnavailable("humanGet"),
    humanClose: metadataUnavailable("humanClose"),
    scheduleCreate: metadataUnavailable("scheduleCreate"),
    scheduleList: metadataUnavailable("scheduleList"),
    scheduleGet: metadataUnavailable("scheduleGet"),
    scheduleUpdate: metadataUnavailable("scheduleUpdate"),
    scheduleDisable: metadataUnavailable("scheduleDisable"),
    scheduleEnable: metadataUnavailable("scheduleEnable"),
    scheduleRemove: metadataUnavailable("scheduleRemove"),
    archiveItem: metadataUnavailable("archiveItem"),
    archiveDelete: metadataUnavailable("archiveDelete"),
    archiveTimeline: metadataUnavailable("archiveTimeline"),
    archiveRelations: metadataUnavailable("archiveRelations"),
    archiveRevision: metadataUnavailable("archiveRevision"),
    archiveRevisionDiff: metadataUnavailable("archiveRevisionDiff"),
    archiveCommit: metadataUnavailable("archiveCommit"),
    archiveResource: metadataUnavailable("archiveResource"),
  });

  for (const [command, scenario] of Object.entries(commands)) {
    void it(`executes ${command}`, async () => {
      if (command === "archiveResource") {
        const directory = await mkdtemp(path.join(tmpdir(), "binny-scenario-"));
        const file = path.join(directory, "resource.bin");
        try {
          const result = await runCliScenario(contract, {
            ...scenario,
            argv: [...scenario.argv.slice(0, -1), file],
          });
          assert.equal(result.termination.kind, "applicationResult");
          assert.equal(result.termination.command, command);
          assert.equal(result.termination.exitCode, 0, result.stderr);
          assert.equal(await readFile(file, "utf8"), "bytes");
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
        return;
      }
      const result = await runCliScenario(contract, scenario);
      assert.equal(result.termination.kind, "applicationResult");
      assert.equal(result.termination.command, command);
      assert.equal(result.termination.exitCode, 0, result.stderr);
    });
  }

  for (const [command, scenarios] of Object.entries(failures)) {
    for (const [variant, scenario] of Object.entries(scenarios)) {
      void it(`reports ${command} ${variant}`, async () => {
        const { termination, stderr } = await runCliScenario(
          contract,
          scenario,
        );
        assert.equal(termination.kind, "applicationResult");
        assert.equal(termination.command, command);
        assert.equal(termination.exitCode, 1, stderr);
        assert.equal(termination.result.kind, "failure");
        assert.equal(termination.result.variant, variant);
        assert.match(stderr, /"schemaVersion":"3"/u);
      });
    }
  }
});
