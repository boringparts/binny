import { createApiClient } from "@binny/api/client";

async function checkPublicBinContract(): Promise<void> {
  const client = createApiClient("http://127.0.0.1:3000");
  const binId = "rss-main";

  const listed = await client.bins.$get();
  if (listed.status === 200) {
    const entries = (await listed.json()).bins;
    const entry = entries[0];
    if (entry !== undefined) {
      void entry.id;
      void entry.binDefinitionId;
      void entry.status;
      void entry.execution.status;
      void entry.lastRun?.runId;
      void entry.lastRun?.stopReasonCode;
      // @ts-expect-error Bin summaries do not inline bin definition schemas.
      void entry.binDefinition;
    }
  }

  // @ts-expect-error Only the first runtime heartbeat may register a bin.
  void client.bins.$post({ json: { id: binId } });

  const lookup = await client.bins[":binId"].$get({ param: { binId } });
  if (lookup.status === 200) {
    const bin = await lookup.json();
    void bin.binDefinitionId;
    void bin.execution.status;
    void bin.sourceStateSnapshot.freshness;
    void bin.lastRun?.runId;
    if (bin.execution.status === "online") {
      void bin.execution.environment.kind;
      void bin.execution.environment.browser.power.status;
    }
    // @ts-expect-error Runtime state uses the public discriminated union.
    void bin.execution.isOnline;
    // @ts-expect-error bin detail does not inline the bin definition declaration.
    void bin.binDefinition;
    // @ts-expect-error Bin detail does not inline the source-state payload.
    void bin.sourceStateSnapshot.sync;
    // @ts-expect-error The bin ID must be a string.
    const invalidBinId: number = bin.id;
    void invalidBinId;
  } else if (lookup.status === 404) {
    void (await lookup.json()).error.path;
  }

  const actionTable = await client.bins[":binId"].actions.$get({
    param: { binId },
    query: {},
  });
  if (actionTable.status === 200) {
    const actions = await actionTable.json();
    const collectAction = actions.actions.collect;
    if (collectAction !== undefined) {
      const description: string = collectAction.description;
      void description;
      // @ts-expect-error The action list does not inline action schemas.
      void collectAction.params;
    }
    // @ts-expect-error Action discovery does not return environment declarations.
    void actions.environment;
    // @ts-expect-error Action discovery does not return bin runtime status.
    void actions.execution;
  } else if (actionTable.status === 400 || actionTable.status === 404) {
    void (await actionTable.json()).error.code;
  }

  const selectedAction = await client.bins[":binId"].actions.$get({
    param: { binId },
    query: { action: "collect" },
  });
  if (selectedAction.status === 200) {
    const selected = await selectedAction.json();
    const collectAction = selected.actions.collect;
    if (
      collectAction !== undefined &&
      "params" in collectAction &&
      "output" in collectAction
    ) {
      void collectAction.params;
      void collectAction.output;
      if ("report" in collectAction) void collectAction.report;
    }
  } else if (selectedAction.status === 400 || selectedAction.status === 404) {
    void (await selectedAction.json()).error.code;
  }

  const configSchema = await client.bins[":binId"]["config-schema"].$get({
    param: { binId },
  });
  if (configSchema.status === 200) {
    const declaration = await configSchema.json();
    const binDefinitionId: string = declaration.binDefinitionId;
    const schemaType = declaration.configSchema.type;
    void binDefinitionId;
    void schemaType;
  } else if (configSchema.status === 400 || configSchema.status === 404) {
    void (await configSchema.json()).error.code;
  }

  void client.bins[":binId"]["config-schema"].$get({
    // @ts-expect-error Config schema discovery requires the bin identifier.
    param: {},
  });

  void client.bins[":binId"].actions.$get({
    param: { binId },
    // @ts-expect-error Action discovery accepts only the declared action query parameter.
    query: { action: "collect", invented: true },
  });

  const updated = await client.bins[":binId"].$patch({
    param: { binId },
    json: { config: { site: "https://example.test" } },
  });
  if (updated.status === 200) {
    void (await updated.json()).config.site;
  } else if (updated.status === 400 || updated.status === 409) {
    const failure = await updated.json();
    void failure.error.code;
    // @ts-expect-error Error responses omit undeclared fields.
    void failure.error.detail;
  }

  void client.bins[":binId"].$patch({
    param: { binId },
    // @ts-expect-error Public callers cannot replace the bin definition manifest registered by a runtime.
    json: { binDefinition: {} },
  });
  // @ts-expect-error The client rejects unknown routes.
  void client.unknown.$get();
  // @ts-expect-error This route has no DELETE method.
  void client.bins.$delete();
  // @ts-expect-error binId is a required path parameter.
  void client.bins[":binId"].$get({ param: {} });
}

void checkPublicBinContract;

async function checkPublicManualRunContract(): Promise<void> {
  const client = createApiClient("http://127.0.0.1:3000");
  const binId = "rss-main";
  const runId = "750e8400-e29b-41d4-a716-446655440000";

  const triggered = await client.bins[":binId"].runs.$post({
    param: { binId },
    json: { action: "collect", params: { limit: 20 } },
  });
  if (triggered.status === 202) {
    const run = await triggered.json();
    const returnedRunId: string = run.runId;
    const status = run.status;
    if (status === "cancelling") void run.cancellationRequestedAt;
    if (status === "cancelled") void run.stopConfirmedAt;
    void returnedRunId;
    void status;
    const output: unknown = run.result?.output;
    void output;
    const failureStage: string | undefined = run.result?.error?.stage;
    const failureTarget: string | undefined = run.result?.error?.target;
    const failureSessionState:
      | "authenticated"
      | "unauthenticated"
      | "challenge_required"
      | "unknown"
      | undefined = run.result?.error?.sessionState;
    const humanSessionStatus:
      | "none"
      | "pending"
      | "opening"
      | "ready"
      | "closing"
      | undefined = run.humanSession?.status;
    const failureAbortCause:
      | "user_cancelled"
      | "source_request_timeout"
      | "action_budget_exhausted"
      | "unknown"
      | undefined = run.result?.error?.abortCause;
    void failureStage;
    void failureTarget;
    void failureSessionState;
    void humanSessionStatus;
    void failureAbortCause;
    // @ts-expect-error Manual run failures do not carry prescriptive suggestion strings.
    void run.result?.error?.suggestion;
    // @ts-expect-error abortCause only allows the declared enum values.
    const invalidAbortCause: "network_reset" | undefined =
      run.result?.error?.abortCause;
    void invalidAbortCause;
    // @ts-expect-error The generic run type cannot assume a shape for dynamic action output.
    void run.result?.output.availability;
    // @ts-expect-error A successful trigger response has no error envelope.
    void run.error;
  } else if (
    triggered.status === 400 ||
    triggered.status === 404 ||
    triggered.status === 409
  ) {
    const failure = await triggered.json();
    void failure.error.code;
    // @ts-expect-error The error response has no run ID.
    void failure.runId;
  }

  const claimed = await client.bins[":binId"].runtime.runs.claim.$post({
    param: { binId },
    json: { runtimeId: "runtime-one" },
  });
  if (claimed.status === 200) {
    const result = await claimed.json();
    if (result.run !== null) {
      const claimedRunId: string = result.run.runId;
      const params: object = result.run.params;
      void claimedRunId;
      void params;
    }
  } else if (
    claimed.status === 400 ||
    claimed.status === 404 ||
    claimed.status === 409
  ) {
    const failure = await claimed.json();
    void failure.error.message;
  }

  void client.bins[":binId"].runtime.runs.claim.$post({
    param: { binId },
    // @ts-expect-error A claim requires runtimeId even when all other fields are valid.
    json: {},
  });
  void client.bins[":binId"].runs.$post({
    param: { binId },
    // @ts-expect-error params must be a JSON object even when the action is valid.
    json: { action: "collect", params: ["invalid"] },
  });
  void client.bins[":binId"].runs.$post({
    // @ts-expect-error Triggering a run requires the binId path parameter.
    param: {},
    json: { action: "collect", params: { limit: 20 } },
  });

  const completed = await client.bins[":binId"].runtime.runs[
    ":runId"
  ].complete.$post({
    param: { binId, runId },
    json: {
      runtimeId: "runtime-one",
      completion: {
        status: "completed",
        output: { completedScopes: ["main"] },
      },
    },
  });
  if (completed.status === 200) {
    const run = await completed.json();
    const completedRunId: string = run.runId;
    void completedRunId;
  } else if (
    completed.status === 400 ||
    completed.status === 404 ||
    completed.status === 409
  ) {
    void (await completed.json()).error.code;
  }
}

async function checkPublicManualRunCancellationContract(): Promise<void> {
  const client = createApiClient("http://127.0.0.1:3000");
  const response = await client.bins[":binId"].runs[":runId"].cancel.$post({
    param: {
      binId: "rss-main",
      runId: "750e8400-e29b-41d4-a716-446655440000",
    },
  });
  if (response.status === 200) {
    const run = await response.json();
    if (run.status === "cancelling") void run.cancellationRequestedAt;
    if (run.status === "cancelled") void run.stopConfirmedAt;
  } else if (
    response.status === 400 ||
    response.status === 404 ||
    response.status === 409
  ) {
    const error = await response.json();
    void error.error.code;
    // @ts-expect-error A failed cancellation response exposes no run data.
    void error.runId;
  }
}

void checkPublicManualRunCancellationContract;

void checkPublicManualRunContract;

async function checkPublicScheduleContract(): Promise<void> {
  const client = createApiClient("http://127.0.0.1:3000");
  const binId = "rss-main";
  const scheduleId = "650e8400-e29b-41d4-a716-446655440000";
  const createInput = {
    expression: "0 */15 * * * *",
    timeZone: "Europe/London",
    action: "collect",
    params: { feedIds: ["rss-main"] },
  };

  const created = await client.bins[":binId"].schedules.$post({
    param: { binId },
    json: createInput,
  });
  if (created.status === 201) {
    const schedule = await created.json();
    const timezone: string = schedule.timeZone;
    const overlapPolicy: "queue" | "skip" = schedule.overlapPolicy;
    const nextDueAt: string = schedule.nextDueAt;
    void timezone;
    void overlapPolicy;
    void nextDueAt;
    // @ts-expect-error schedule output has no undeclared action alias.
    void schedule.operation;
  } else if (
    created.status === 400 ||
    created.status === 404 ||
    created.status === 409
  ) {
    const error = await created.json();
    void error.error.code;
    // @ts-expect-error schedule errors do not expose a created schedule.
    void error.scheduleId;
  }

  void client.bins[":binId"].schedules.$post({
    param: { binId },
    // @ts-expect-error schedule parameters must be a JSON object.
    json: { ...createInput, params: ["invalid"] },
  });

  void client.bins[":binId"].schedules.$post({
    param: { binId },
    // @ts-expect-error The overlap policy accepts only queue or skip.
    json: { ...createInput, overlapPolicy: "parallel" },
  });

  const listedRuns = await client.runs.$get({
    query: {
      binId,
      action: "collect",
      status: "failed",
      createdFrom: "2026-11-01T00:00:00Z",
      createdBefore: "2026-11-05T00:00:00Z",
      limit: "10",
    },
  });
  if (listedRuns.status === 200) {
    const run = (await listedRuns.json()).runs[0];
    void run?.binId;
    void (run?.triggerType satisfies "manual" | "schedule" | undefined);
    void (run?.stopReasonCode satisfies string | undefined);
    // @ts-expect-error summary rows omit saved parameters.
    void run?.params;
  } else if (listedRuns.status === 400) {
    void (await listedRuns.json()).error.code;
  }

  const listedSchedules = await client.schedules.$get({
    query: { binId, action: "collect", enabled: "false", limit: "10" },
  });
  if (listedSchedules.status === 200) {
    const schedule = (await listedSchedules.json()).schedules[0];
    void schedule?.binId;
    // @ts-expect-error summary rows omit saved action parameters.
    void schedule?.params;
  } else if (listedSchedules.status === 400) {
    void (await listedSchedules.json()).error.code;
  }

  const updated = await client.bins[":binId"].schedules[":scheduleId"].$patch({
    param: { binId, scheduleId },
    json: {
      expression: "0 30 2 * * *",
      timeZone: "Europe/London",
      overlapPolicy: "skip",
    },
  });
  if (updated.status === 200) {
    void (await updated.json()).nextDueAt;
  } else if (
    updated.status === 400 ||
    updated.status === 404 ||
    updated.status === 409
  ) {
    void (await updated.json()).error.message;
  }

  const disabled = await client.bins[":binId"].schedules[
    ":scheduleId"
  ].disable.$post({
    param: { binId, scheduleId },
  });
  if (disabled.status === 200) void (await disabled.json()).enabled;
  else if (disabled.status === 404) void (await disabled.json()).error.code;

  const removed = await client.bins[":binId"].schedules[":scheduleId"].$delete({
    param: { binId, scheduleId },
  });
  if (removed.status === 200) void (await removed.json()).scheduleId;
  else if (removed.status === 404) void (await removed.json()).error.code;
}

void checkPublicScheduleContract;

async function checkPublicArchiveContract(): Promise<void> {
  const client = createApiClient("http://127.0.0.1:3000");

  const batchRead = await client.archives["batch-read"].$post({
    json: {
      references: [
        {
          itemId: "650e8400-e29b-41d4-a716-446655440000",
          binId: "rss-main",
          revisionId: "750e8400-e29b-41d4-a716-446655440000",
          archiveSeq: "12",
        },
      ],
    },
  });
  if (batchRead.status === 200) {
    const result = (await batchRead.json()).results[0];
    if (result?.status === "readable") {
      const bodyText: string | undefined = result.revision.state.body?.text;
      void bodyText;
      void (result.resources[0]?.status satisfies
        | "available"
        | "missing"
        | undefined);
    } else if (result?.status === "unreadable") {
      void (result.reason satisfies
        | "deleted"
        | "not_found"
        | "reference_mismatch");
      // @ts-expect-error An unreadable result has no revision payload.
      void result.revision;
    }
  } else if (
    batchRead.status === 400 ||
    batchRead.status === 413 ||
    batchRead.status === 422 ||
    batchRead.status === 503
  ) {
    const failure = await batchRead.json();
    void (failure.error.code satisfies string);
    void failure.error.path;
    if ("diagnostic" in failure.error) {
      void failure.error.diagnostic?.maxReferences;
      void failure.error.diagnostic?.requestedReferences;
      void failure.error.diagnostic?.maxResponseBytes;
      void failure.error.diagnostic?.references;
      void failure.error.diagnostic?.oversizedRevisionId;
    }
  }

  void client.archives["batch-read"].$post({
    json: {
      references: [
        // @ts-expect-error Every exact reference requires its observation archive sequence.
        {
          itemId: "650e8400-e29b-41d4-a716-446655440000",
          binId: "rss-main",
          revisionId: "750e8400-e29b-41d4-a716-446655440000",
        },
      ],
    },
  });

  void client.archives["batch-read"].$post({
    json: {
      references: [
        {
          itemId: "650e8400-e29b-41d4-a716-446655440000",
          binId: "rss-main",
          revisionId: "750e8400-e29b-41d4-a716-446655440000",
          archiveSeq: "12",
        },
      ],
      // @ts-expect-error Unrecognized request fields are rejected by the strict batch-read contract.
      budgetMs: 1,
    },
  });

  const revisionDiffResponse = await client.archives.revisions[
    ":firstRevisionId"
  ].diff[":secondRevisionId"].$get({
    param: {
      firstRevisionId: "650e8400-e29b-41d4-a716-446655440000",
      secondRevisionId: "750e8400-e29b-41d4-a716-446655440000",
    },
  });
  if (revisionDiffResponse.status === 200) {
    const revisionDiff = await revisionDiffResponse.json();
    void (revisionDiff.fields.body.status satisfies "unchanged" | "changed");
    void (revisionDiff.fields.extensions.status satisfies
      | "unchanged"
      | "changed");
    void (revisionDiff.resources.added satisfies readonly string[]);
    void (revisionDiff.hasChanges satisfies boolean);
    // @ts-expect-error hasChanges is a boolean.
    void (revisionDiff.hasChanges satisfies string);
    // @ts-expect-error The diff response does not expose arbitrary JSON Patch operations.
    void revisionDiff.operations;
  } else if (
    revisionDiffResponse.status === 400 ||
    revisionDiffResponse.status === 404 ||
    revisionDiffResponse.status === 409
  ) {
    const revisionDiffError = await revisionDiffResponse.json();
    void (revisionDiffError.error.code satisfies string);
    // @ts-expect-error Error codes must belong to the declared string union.
    void (revisionDiffError.error.code satisfies number);
    // @ts-expect-error Archive diff errors omit the success response fields.
    void revisionDiffError.fields;
  }

  void client.archives.revisions[":firstRevisionId"].diff[
    ":secondRevisionId"
  ].$get({
    // @ts-expect-error Both revision IDs are required path parameters.
    param: { firstRevisionId: "650e8400-e29b-41d4-a716-446655440000" },
  });

  const submission = await client.archives.$post({
    json: {
      requestId: "rss:request-7",
      binId: "rss-main",
      items: [
        {
          sourceKey: { namespace: "rss.example", key: "entry/7" },
          title: "Entry 7",
          sourcePublishedAt: null,
          sourceModifiedAt: null,
          extensions: {},
          body: { text: "Content body" },
          capture: {
            scope: { feed: "main" },
            completeness: "complete",
            missing: [],
          },
        },
      ],
      relations: [],
    },
  });

  if (submission.status === 201) {
    const commit = await submission.json();
    void commit.archiveSeq;
    void commit.items[0]?.revisionId;
    void commit.relations[0]?.relationId;
  } else if (
    submission.status === 400 ||
    submission.status === 404 ||
    submission.status === 409
  ) {
    const failure = await submission.json();
    void failure.error.code;
    void failure.error.path;
  }

  const item = await client.archives.items[":itemId"].$get({
    param: { itemId: "650e8400-e29b-41d4-a716-446655440000" },
    query: {},
  });
  if (item.status === 200) {
    void (await item.json()).views[0]?.state.body?.text;
  } else if (
    item.status === 400 ||
    item.status === 404 ||
    item.status === 409
  ) {
    void (await item.json()).error.code;
  }

  const deletion = await client.archives.items[":itemId"].$delete({
    param: { itemId: "650e8400-e29b-41d4-a716-446655440000" },
  });
  if (deletion.status === 200) {
    const deletionResult = await deletion.json();
    void (deletionResult.deletedItemIds satisfies readonly string[]);
    // @ts-expect-error Item IDs in deletion results are strings.
    void (deletionResult.deletedItemIds satisfies readonly number[]);
  }

  const historicalItem = await client.archives.items[":itemId"].$get({
    param: { itemId: "650e8400-e29b-41d4-a716-446655440000" },
    query: { binId: "rss-main", asOf: "12" },
  });
  if (historicalItem.status === 200) {
    const snapshotSequence: string = (await historicalItem.json()).snapshot
      .asOf;
    void snapshotSequence;
  }

  const timeline = await client.archives.items[":itemId"].timeline.$get({
    param: { itemId: "650e8400-e29b-41d4-a716-446655440000" },
    query: { binId: "rss-main", limit: "20" },
  });
  if (timeline.status === 200) {
    const page = await timeline.json();
    void page.nextCursor;
    const event = page.events[0];
    if (event?.kind === "item") void event.sourceModifiedAt;
    if (event?.kind === "relation" && event.status === "observed")
      void event.state.cascade;
    // @ts-expect-error Timeline events do not expose a state hash.
    void event?.stateHash;
  } else if (
    timeline.status === 400 ||
    timeline.status === 404 ||
    timeline.status === 409
  ) {
    void (await timeline.json()).error.path;
  }

  const commitRead = await client.archives.commits[":commitId"].$get({
    param: { commitId: "750e8400-e29b-41d4-a716-446655440000" },
  });
  if (commitRead.status === 200) {
    const commit = await commitRead.json();
    void commit.recordedAt;
    void commit.items[0]?.revisionId;
    void commit.relations[0]?.status;
  } else if (
    commitRead.status === 400 ||
    commitRead.status === 404 ||
    commitRead.status === 409
  ) {
    void (await commitRead.json()).error.code;
  }

  const revision = await client.archives.revisions[":revisionId"].$get({
    param: { revisionId: "750e8400-e29b-41d4-a716-446655440000" },
  });
  if (revision.status === 200) {
    void (await revision.json()).state.capture.completeness;
  } else if (
    revision.status === 400 ||
    revision.status === 404 ||
    revision.status === 409
  ) {
    void (await revision.json()).error.message;
  }

  const relations = await client.archives.items[":itemId"].relations.$get({
    param: { itemId: "650e8400-e29b-41d4-a716-446655440000" },
    query: { direction: "outgoing", binId: "rss-main", limit: "20" },
  });
  if (relations.status === 200) {
    const page = await relations.json();
    void page.snapshot.asOf;
    const relation = page.relations[0];
    if (relation?.status === "observed") {
      void relation.state.name;
      void relation.observation.recordedAt;
    }
    if (relation?.status === "withdrawn") void relation.observation.commitId;
    if (relation?.status === "unknown") void relation.from.status;
    if (relation !== undefined && relation.status !== "deleted") {
      if (relation.to.kind === "sourceRef") void relation.to.sourceRef;
    }
  } else if (
    relations.status === 400 ||
    relations.status === 404 ||
    relations.status === 409
  ) {
    void (await relations.json()).error.code;
  }

  const fixedSearch = await client.archives.search.$post({
    json: {
      bins: ["rss-main", "rss-backup"],
      text: {
        in: "both",
        groups: [["model", "release"], ["GPT"]],
      },
      asOf: "12",
      limit: 20,
    },
  });
  if (fixedSearch.status === 200) {
    const page = await fixedSearch.json();
    void page.snapshot.asOf;
    void page.hasMore;
    const result = page.results[0];
    if (result !== undefined) {
      void result.title;
      void result.sourceKey.namespace;
      void result.observedAt;
      const view = result.matches[0];
      if (view !== undefined) {
        void view.binId;
        void view.revisionId;
        void view.previousRevisionId;
        void view.archiveSeq;
        // @ts-expect-error search summaries do not include the complete body.
        void view.body;
      }
      // @ts-expect-error Search results do not expose an implementation query hash.
      void result.queryHash;
    }
  } else if (fixedSearch.status === 400 || fixedSearch.status === 422) {
    const failure = (await fixedSearch.json()).error;
    void failure.path;
    if (failure.code === "invalid_input") {
      void failure.diagnostic?.allowedValues;
      void failure.diagnostic?.allowedItemValues;
      void failure.diagnostic?.allowedOperations;
      void failure.diagnostic?.protocolOperations;
      void failure.diagnostic?.discovery?.binDefinitionId;
      void failure.diagnostic?.discovery?.binDefinitionVersion;
      void failure.diagnostic?.discovery?.binId;
      // @ts-expect-error Search diagnostics do not accept arbitrary evidence keys.
      void failure.diagnostic?.observedValues;
    }
  }

  const distributionSearch = await client.archives.search.$post({
    json: {
      bins: ["rss-main"],
      includeCandidates: false,
      distribution: {
        by: "extension",
        binDefinitionId: "rss",
        field: "categories",
        order: "count",
        limit: 10,
      },
    },
  });
  if (distributionSearch.status === 200) {
    const page = await distributionSearch.json();
    void page.candidatesIncluded;
    void page.distribution?.order;
    void page.distribution?.totalItems;
    if (page.distribution?.by === "extension") {
      const order: "key" | "count" = page.distribution.order;
      void order;
      void page.distribution.hasMore;
      const group = page.distribution.groups[0];
      if (group?.kind === "extension") {
        const scalar: string | number | boolean = group.value;
        void scalar;
      }
      if (group?.kind === "missing") void group.itemCount;
    }
  }

  void client.archives.search.$post({
    json: {
      includeCandidates: false,
      distribution: {
        by: "bin",
        // @ts-expect-error Distribution order only allows "key" or "count".
        order: "popular",
      },
    },
  });

  void client.archives.search.$post({
    // @ts-expect-error Extension distributions require an explicit bin scope.
    json: {
      includeCandidates: false,
      distribution: {
        by: "extension",
        binDefinitionId: "rss",
        field: "categories",
      },
    },
  });
  void client.archives.search.$post({
    json: {
      distribution: {
        by: "date",
        // @ts-expect-error Date distributions use a declared archive time field.
        field: "title",
        timeZone: "UTC",
      },
    },
  });

  void client.archives.search.$post({
    json: {
      bins: ["rss-main"],
      extensions: {
        binDefinitionId: "rss",
        filters: { category: { op: "eq", value: "post" } },
      },
    },
  });

  void client.archives.search.$post({
    // @ts-expect-error Extension filters require a non-empty explicit bin scope.
    json: {
      extensions: {
        binDefinitionId: "rss",
        filters: { category: { op: "eq", value: "post" } },
      },
    },
  });

  const timeWindowSearch = await client.archives.search.$post({
    json: {
      bins: ["rss-main"],
      timeWindow: {
        field: "sourcePublishedAt",
        from: "2026-11-08",
        until: "2026-11-09",
        timeZone: "Asia/Shanghai",
        review: "undetermined",
      },
    },
  });
  if (timeWindowSearch.status === 200) {
    const page = await timeWindowSearch.json();
    void page.candidateOrder?.field;
    void page.timeWindow?.from;
    void page.timeSummary?.certainItems;
    void page.timeSummary?.undeterminedItems;
    const result = page.results[0];
    if (result !== undefined) {
      void result.timeStatus;
      const timeMatch = result.matches[0]?.timeMatch;
      if (timeMatch?.status === "undetermined") void timeMatch.reason;
    }
  } else if (
    timeWindowSearch.status === 400 ||
    timeWindowSearch.status === 422
  ) {
    void (await timeWindowSearch.json()).error.path;
  }

  void client.archives.search.$post({
    json: {
      bins: ["rss-main"],
      timeWindow: {
        field: "sourcePublishedAt",
        from: "2026-11-08T06:00:00+08:00",
        until: "2026-11-08T12:00:00+08:00",
      },
    },
  });

  void client.archives.search.$post({
    json: {
      bins: ["rss-main"],
      timeWindow: {
        field: "sourcePublishedAt",
        from: "2026-11-08T06:00:00+08:00",
        until: "2026-11-08T12:00:00+08:00",
        // @ts-expect-error Time window review only accepts "certain" or "undetermined".
        review: "outside",
      },
    },
  });

  const relatedSearch = await client.archives.search.$post({
    json: {
      bins: ["linuxdo-main"],
      text: { in: "body", groups: [["reply"]] },
      related: {
        binDefinitionId: "linuxdo",
        include: ["topicRoot"],
      },
    },
  });
  if (relatedSearch.status === 200) {
    const page = await relatedSearch.json();
    const relatedMatch = page.results[0]?.matches[0]?.related?.topicRoot;
    if (relatedMatch?.status === "readable") {
      const rev = page.relatedRevisions?.[relatedMatch.reference.revisionId];
      void rev?.revision.state.body?.text;
      void rev?.resources[0]?.status;
    } else if (relatedMatch?.status === "unreadable") {
      void relatedMatch.reason;
    }
  }

  void client.archives.search.$post({
    json: {
      bins: ["linuxdo-main"],
      related: {
        binDefinitionId: "linuxdo",
        include: ["topicRoot"],
        // @ts-expect-error Related search requests reject undeclared fields.
        extra: true,
      },
    },
  });

  const relationOnly = await client.archives.$post({
    json: {
      requestId: "rss:relation-only",
      binId: "rss-main",
      items: [],
      relations: [
        {
          relationId: "rss:relation:entry-7-reply-8",
          value: {
            from: { namespace: "rss.example", key: "entry/7" },
            to: { sourceRef: "https://example.test/entry/8" },
            name: "reply",
            properties: { rank: 1 },
            cascade: false,
          },
        },
      ],
    },
  });
  if (relationOnly.status === 201) {
    const commit = await relationOnly.json();
    void commit.items.length;
    const relation = commit.relations[0];
    if (relation?.status === "observed") void relation.state.properties?.rank;
  }

  // @ts-expect-error The production client rejects unknown archive routes.
  void client.archives.unknown.$get();
  // @ts-expect-error Archive submissions accept only the request fields declared in the contract.
  void client.archives.$post({ json: { requestId: 7 } });
  // @ts-expect-error itemId is a required path parameter.
  void client.archives.items[":itemId"].$get({ param: {} });
  // @ts-expect-error The revision route has no POST method.
  void client.archives.revisions[":revisionId"].$post();
  void client.archives.items[":itemId"].$get({
    param: { itemId: "650e8400-e29b-41d4-a716-446655440000" },
    // @ts-expect-error asOf travels as a decimal string to preserve precision.
    query: { asOf: 12 },
  });
  void client.archives.items[":itemId"].timeline.$get({
    param: { itemId: "650e8400-e29b-41d4-a716-446655440000" },
    // @ts-expect-error The page size travels as a query string.
    query: { limit: 20 },
  });
  void client.archives.items[":itemId"].relations.$get({
    param: { itemId: "650e8400-e29b-41d4-a716-446655440000" },
    // @ts-expect-error Relationship direction and page size must use the declared query strings.
    query: { direction: "outgoing", binId: "rss-main", limit: 20 },
  });
  void client.archives.$post({
    json: {
      requestId: "rss:bad-relation-target",
      binId: "rss-main",
      items: [],
      relations: [
        {
          relationId: "rss:bad-relation",
          value: {
            from: { namespace: "rss.example", key: "entry/7" },
            // @ts-expect-error An endpoint requires a source key or an explicit source reference.
            to: "entry/8",
            name: "reply",
            cascade: false,
          },
        },
      ],
    },
  });
  // @ts-expect-error The commit route has no POST method.
  void client.archives.commits[":commitId"].$post();
}

void checkPublicArchiveContract;

async function checkPublicServiceDiscoveryContract(): Promise<void> {
  const client = createApiClient("http://127.0.0.1:3000");
  const metadataResponse = await client.meta.$get();
  if (metadataResponse.status === 200) {
    const metadata = await metadataResponse.json();
    const productVersion: string = metadata.product.version;
    const protocolVersion: number = metadata.protocols.httpApi;
    const queryContractPath: string = metadata.contracts.archiveQuery.path;
    const capabilities: readonly string[] = metadata.capabilities;
    void productVersion;
    void protocolVersion;
    void queryContractPath;
    void capabilities;
  }

  const queryContractResponse = await client.meta.query.$get();
  if (queryContractResponse.status === 200) {
    const queryContract = await queryContractResponse.json();
    const version: number = queryContract.version;
    const searchPath: string = queryContract.operations.search.path;
    const searchSchema: Record<string, unknown> =
      queryContract.operations.search.requestSchema;
    void version;
    void searchPath;
    void searchSchema;
  }

  // @ts-expect-error The production client rejects undeclared service discovery routes.
  void client.meta.unknown.$get();
}

void checkPublicServiceDiscoveryContract;

async function checkPublicHumanSessionContract(): Promise<void> {
  const client = createApiClient("http://127.0.0.1:3000");
  const binId = "browser-main";
  const sessionId = "650e8400-e29b-41d4-a716-446655440000";

  const opened = await client.bins[":binId"]["human-sessions"].$post({
    param: { binId },
  });
  if (opened.status === 201) {
    const created = await opened.json();
    const password: string = created.password;
    const status = created.status;
    void password;
    void status;
    // @ts-expect-error Native VNC creation response does not include legacy viewerPath.
    void created.viewerPath;
    // @ts-expect-error Native VNC creation response does not expose host port before ready.
    void created.port;
  } else if (opened.status === 404 || opened.status === 409) {
    void (await opened.json()).error.code;
  }

  const fetched = await client.bins[":binId"]["human-sessions"][
    ":sessionId"
  ].$get({
    param: { binId, sessionId },
  });
  if (fetched.status === 200) {
    const session = await fetched.json();
    const port: number | undefined = session.port;
    void port;
    // @ts-expect-error Human session GET must never expose the one-time VNC password.
    void session.password;
  } else if (fetched.status === 404) {
    void (await fetched.json()).error.code;
  }

  const closed = await client.bins[":binId"]["human-sessions"][
    ":sessionId"
  ].close.$post({
    param: { binId, sessionId },
  });
  if (closed.status === 200) {
    const state = await closed.json();
    void state.status;
    // @ts-expect-error Human session close does not expose VNC password.
    void state.password;
  }
}

void checkPublicHumanSessionContract;
