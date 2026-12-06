import assert from "node:assert/strict";
import { test } from "node:test";

import {
  createSourceAccessBudget,
  createSourceAccessCoordinator,
  createSourceAccessClient,
  SourceAccessBudgetExceededError,
  SourceAccessDeadlineExceededError,
  sourceAccessConfigSchema,
  type SourceAccessClock,
  type SourceAccessLease,
  type SourceAccessPersistentState,
  type SourceAccessTransport,
} from "../src/index.ts";

const declarations = sourceAccessConfigSchema.parse({
  groups: {
    linuxdo: {
      sources: ["site", "media"],
      minimumIntervalMs: 250,
      maxConcurrency: 1,
    },
  },
});

function createControlledClock(startEpochMs = 1_000_000): {
  readonly clock: SourceAccessClock;
  advanceBy(deltaMs: number): Promise<void>;
} {
  let monotonicMs = 0;
  let epochMs = startEpochMs;
  let nextTimerId = 0;
  const timers = new Map<
    number,
    { readonly dueAt: number; readonly callback: () => void }
  >();
  const clock: SourceAccessClock = {
    epochNow: () => epochMs,
    monotonicNow: () => monotonicMs,
    setTimer(callback, delayMs) {
      const id = ++nextTimerId;
      timers.set(id, { dueAt: monotonicMs + delayMs, callback });
      return id;
    },
    clearTimer(timer) {
      timers.delete(timer as number);
    },
  };
  return {
    clock,
    async advanceBy(deltaMs) {
      const target = monotonicMs + deltaMs;
      while (true) {
        let next:
          | [number, { readonly dueAt: number; readonly callback: () => void }]
          | undefined;
        for (const entry of timers) {
          if (
            entry[1].dueAt <= target &&
            (next === undefined || entry[1].dueAt < next[1].dueAt)
          )
            next = entry;
        }
        if (next === undefined) break;
        timers.delete(next[0]);
        const step = next[1].dueAt - monotonicMs;
        monotonicMs += step;
        epochMs += step;
        next[1].callback();
        await new Promise<void>((resolve) => setImmediate(resolve));
      }
      const step = target - monotonicMs;
      monotonicMs = target;
      epochMs += step;
      await new Promise<void>((resolve) => setImmediate(resolve));
    },
  };
}

function createDelayedStore(
  controlled: ReturnType<typeof createControlledClock>,
  saveDelaysMs: readonly number[],
) {
  let saved: unknown;
  let saves = 0;
  return {
    store: {
      async load() {
        return saved;
      },
      async save(state: SourceAccessPersistentState) {
        const delayMs = saveDelaysMs[saves] ?? 0;
        saves++;
        if (delayMs > 0) await controlled.advanceBy(delayMs);
        saved = state;
      },
    },
    saves: () => saves,
  };
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

const pacingRequest = {
  runId: "run-pacing",
  groupId: "linuxdo",
  source: "site" as const,
  origin: "https://linux.do",
  minimumIntervalMs: 1_500,
  maxConcurrency: 1,
};

const pacingDeclarations = sourceAccessConfigSchema.parse({
  groups: {
    linuxdo: {
      sources: ["site"],
      minimumIntervalMs: 1_500,
      maxConcurrency: 1,
    },
  },
});

void test("measures the admission interval from when the permit is granted", async () => {
  const controlled = createControlledClock();
  const persistence = createDelayedStore(controlled, [250, 0, 0, 0]);
  const coordinator = await createSourceAccessCoordinator({
    clock: controlled.clock,
    store: persistence.store,
  });
  const first = await coordinator.acquire(
    "owner-pacing",
    pacingRequest,
    pacingDeclarations,
    new AbortController().signal,
  );
  const firstGrantedAt = controlled.clock.monotonicNow();
  await coordinator.release("owner-pacing", first.leaseId);

  let secondGrantedAt: number | undefined;
  const secondPending = coordinator
    .acquire(
      "owner-pacing",
      { ...pacingRequest, runId: "run-pacing-next" },
      pacingDeclarations,
      new AbortController().signal,
    )
    .then((lease) => {
      secondGrantedAt = controlled.clock.monotonicNow();
      return lease;
    });

  await controlled.advanceBy(1_499);
  assert.equal(secondGrantedAt, undefined);
  await controlled.advanceBy(1);
  const second = await secondPending;
  assert.ok(secondGrantedAt !== undefined);
  assert.ok(
    secondGrantedAt - firstGrantedAt >= 1_500,
    `The interval between permits was too short: ${secondGrantedAt - firstGrantedAt} ms`,
  );
  await coordinator.release("owner-pacing", second.leaseId);
});

void test("preserves the admission interval from the permit grant when the coordinator is rebuilt immediately", async () => {
  const controlled = createControlledClock();
  const persistence = createDelayedStore(controlled, [250, 0, 0, 0]);
  const firstCoordinator = await createSourceAccessCoordinator({
    clock: controlled.clock,
    store: persistence.store,
  });
  const first = await firstCoordinator.acquire(
    "owner-pacing-restart",
    pacingRequest,
    pacingDeclarations,
    new AbortController().signal,
  );
  const firstGrantedAt = controlled.clock.monotonicNow();
  await firstCoordinator.release("owner-pacing-restart", first.leaseId);

  const restarted = await createSourceAccessCoordinator({
    clock: controlled.clock,
    store: persistence.store,
  });
  let secondGrantedAt: number | undefined;
  const secondPending = restarted
    .acquire(
      "next-owner-pacing",
      { ...pacingRequest, runId: "run-pacing-after-restart" },
      pacingDeclarations,
      new AbortController().signal,
    )
    .then((lease) => {
      secondGrantedAt = controlled.clock.monotonicNow();
      return lease;
    });

  await controlled.advanceBy(1_499);
  assert.equal(secondGrantedAt, undefined);
  await controlled.advanceBy(1);
  const second = await secondPending;
  assert.ok(secondGrantedAt !== undefined);
  assert.ok(secondGrantedAt - firstGrantedAt >= 1_500);
  await restarted.release("next-owner-pacing", second.leaseId);
});

void test("withholds a permit when the persistent admission write finishes after the deadline", async () => {
  const controlled = createControlledClock();
  const persistence = createDelayedStore(controlled, [250, 0]);
  const coordinator = await createSourceAccessCoordinator({
    clock: controlled.clock,
    store: persistence.store,
  });
  const deadlineEpochMs = controlled.clock.epochNow() + 100;

  await assert.rejects(
    coordinator.acquire(
      "owner-pacing-deadline",
      { ...pacingRequest, deadlineEpochMs },
      pacingDeclarations,
      new AbortController().signal,
    ),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "source_access_deadline_exceeded",
  );
  assert.equal(persistence.saves(), 2);

  const restarted = await createSourceAccessCoordinator({
    clock: controlled.clock,
    store: persistence.store,
  });
  const next = await restarted.acquire(
    "next-owner-pacing-deadline",
    { ...pacingRequest, runId: "run-after-crossed-deadline" },
    pacingDeclarations,
    new AbortController().signal,
  );
  assert.equal(next.waitedMs, 0);
  await restarted.release("next-owner-pacing-deadline", next.leaseId);
});

void test("preserves the remaining interval after a rebuild despite a delayed permit acknowledgment", async () => {
  const controlled = createControlledClock();
  const persistence = createDelayedStore(controlled, [250, 250, 0, 0]);
  const coordinator = await createSourceAccessCoordinator({
    clock: controlled.clock,
    store: persistence.store,
  });
  const first = await coordinator.acquire(
    "owner-pacing-ack-delay",
    pacingRequest,
    pacingDeclarations,
    new AbortController().signal,
  );
  const firstGrantedAt = first.waitedMs;
  await coordinator.release("owner-pacing-ack-delay", first.leaseId);
  const restarted = await createSourceAccessCoordinator({
    clock: controlled.clock,
    store: persistence.store,
  });

  let secondGrantedAt: number | undefined;
  const secondPending = restarted
    .acquire(
      "next-owner-pacing-ack-delay",
      { ...pacingRequest, runId: "run-after-delayed-ack" },
      pacingDeclarations,
      new AbortController().signal,
    )
    .then((lease) => {
      secondGrantedAt = controlled.clock.monotonicNow();
      return lease;
    });
  await controlled.advanceBy(1_249);
  assert.equal(secondGrantedAt, undefined);
  await controlled.advanceBy(1);
  await new Promise<void>((resolve) => setImmediate(resolve));
  const grantedAfterRemainingInterval = secondGrantedAt !== undefined;
  if (!grantedAfterRemainingInterval) await controlled.advanceBy(250);
  const second = await secondPending;
  assert.equal(grantedAfterRemainingInterval, true);
  assert.equal(secondGrantedAt, firstGrantedAt + 1_500);
  await restarted.release("next-owner-pacing-ack-delay", second.leaseId);
});

void test("uses the recovery upper bound for pending admissions only on the first rebuild", async () => {
  const controlled = createControlledClock();
  let persisted: unknown = {
    version: 1,
    lastAdmittedAt: {},
    admissionRecoveryByGroup: { linuxdo: { phase: "pending" } },
  };
  const store = {
    async load() {
      return persisted;
    },
    async save(state: SourceAccessPersistentState) {
      persisted = state;
    },
  };
  await createSourceAccessCoordinator({ clock: controlled.clock, store });
  assert.deepEqual(persisted, {
    version: 1,
    lastAdmittedAt: {},
    admissionRecoveryByGroup: {
      linuxdo: { phase: "recovered", upperBoundEpochMs: 1_000_000 },
    },
  });

  await controlled.advanceBy(500);
  const restarted = await createSourceAccessCoordinator({
    clock: controlled.clock,
    store,
  });
  let settled = false;
  const pending = restarted
    .acquire(
      "owner-recovered-pending",
      pacingRequest,
      pacingDeclarations,
      new AbortController().signal,
    )
    .then((lease) => {
      settled = true;
      return lease;
    });
  await controlled.advanceBy(999);
  assert.equal(settled, false);
  await controlled.advanceBy(1);
  const lease = await pending;
  assert.equal(settled, true);
  await restarted.release("owner-recovered-pending", lease.leaseId);
});

void test("allows the operation after admission while release and closeOwner wait for persistence", async () => {
  const ackStarted = createDeferred();
  const finishAck = createDeferred();
  let persisted: unknown;
  let saves = 0;
  const coordinator = await createSourceAccessCoordinator({
    store: {
      async load() {
        return persisted;
      },
      async save(state) {
        saves++;
        if (saves === 2) {
          ackStarted.resolve();
          await finishAck.promise;
        }
        persisted = state;
      },
    },
  });
  const config = sourceAccessConfigSchema.parse({
    groups: {
      linuxdo: {
        sources: ["site"],
        minimumIntervalMs: 0,
        maxConcurrency: 2,
      },
    },
  });
  const ownerId = "owner-ack-pending";
  const transport: SourceAccessTransport = {
    async acquire(request, signal) {
      return await coordinator.acquire(ownerId, request, config, signal);
    },
    async release(leaseId) {
      await coordinator.release(ownerId, leaseId);
    },
    async observeResponse(request, response) {
      return await coordinator.observeResponse(
        ownerId,
        request,
        config,
        response,
      );
    },
  };
  const access = createSourceAccessClient({
    runId: "run-ack-pending",
    signal: new AbortController().signal,
    declarations: config,
    transport,
  });
  let operationStarted = false;
  let completed = false;
  const operation = access
    .withAdmission(
      { groupId: "linuxdo", source: "site", origin: "https://linux.do" },
      async () => {
        operationStarted = true;
        return "done";
      },
    )
    .then((value) => {
      completed = true;
      return value;
    });

  await ackStarted.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(operationStarted, true);
  assert.equal(completed, false);
  const closing = coordinator.closeOwner(ownerId);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(completed, false);
  finishAck.resolve();
  assert.equal(await operation, "done");
  await closing;
  assert.equal(completed, true);
});

void test("marks source access unavailable after a persistence acknowledgment fails and rejects later requests", async () => {
  let saves = 0;
  const coordinator = await createSourceAccessCoordinator({
    store: {
      async load() {
        return undefined;
      },
      async save() {
        saves++;
        if (saves === 2) throw new Error("ack disk write failed");
      },
    },
  });
  const config = sourceAccessConfigSchema.parse({
    groups: {
      linuxdo: {
        sources: ["site"],
        minimumIntervalMs: 0,
        maxConcurrency: 1,
      },
    },
  });
  const ownerId = "owner-ack-failed";
  const transport: SourceAccessTransport = {
    async acquire(request, signal) {
      return await coordinator.acquire(ownerId, request, config, signal);
    },
    async release(leaseId) {
      await coordinator.release(ownerId, leaseId);
    },
    async observeResponse(request, response) {
      return await coordinator.observeResponse(
        ownerId,
        request,
        config,
        response,
      );
    },
  };
  const access = createSourceAccessClient({
    runId: "run-ack-failed",
    signal: new AbortController().signal,
    declarations: config,
    transport,
  });
  let operations = 0;

  await assert.rejects(
    access.withAdmission(
      { groupId: "linuxdo", source: "site", origin: "https://linux.do" },
      async () => {
        operations++;
      },
    ),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "source_access_persistent_store_failed",
  );
  assert.equal(operations, 1);
  assert.equal(coordinator.snapshot().status, "unavailable");

  await assert.rejects(
    access.withAdmission(
      { groupId: "linuxdo", source: "site", origin: "https://linux.do" },
      async () => {
        operations++;
      },
    ),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "source_access_state_unavailable",
  );
  assert.equal(operations, 1);
  assert.equal(coordinator.snapshot().status, "unavailable");
  await coordinator.closeOwner(ownerId).catch(() => undefined);
});

void test("withholds admission after another source group fails to persist state", async () => {
  const config = sourceAccessConfigSchema.parse({
    groups: {
      first: {
        sources: ["site"],
        minimumIntervalMs: 0,
        maxConcurrency: 1,
      },
      second: {
        sources: ["site"],
        minimumIntervalMs: 0,
        maxConcurrency: 1,
      },
    },
  });
  let saves = 0;
  const coordinator = await createSourceAccessCoordinator({
    store: {
      async load() {
        return undefined;
      },
      save() {
        saves++;
        if (saves === 2) throw new Error("disk write failed");
        return Promise.resolve();
      },
    },
  });
  const attempt = async (groupId: "first" | "second") => {
    try {
      const lease = await coordinator.acquire(
        groupId,
        {
          runId: `run-${groupId}`,
          groupId,
          source: "site",
          origin: "https://linux.do",
          minimumIntervalMs: 0,
          maxConcurrency: 1,
        },
        config,
        new AbortController().signal,
      );
      await coordinator.release(groupId, lease.leaseId).catch(() => undefined);
      return { groupId, kind: "granted" as const };
    } catch (error) {
      return {
        groupId,
        kind: "rejected" as const,
        code:
          typeof error === "object" && error !== null && "code" in error
            ? error.code
            : undefined,
      };
    }
  };

  const outcomes = await Promise.all([attempt("first"), attempt("second")]);
  assert.deepEqual(
    outcomes.map(({ groupId, kind }) => ({ groupId, kind })),
    [
      { groupId: "first", kind: "rejected" },
      { groupId: "second", kind: "rejected" },
    ],
  );
  const firstOutcome = outcomes[0];
  assert.equal(firstOutcome.kind, "rejected");
  if (firstOutcome.kind === "rejected")
    assert.equal(firstOutcome.code, "source_access_state_unavailable");
  assert.equal(coordinator.snapshot().status, "unavailable");
});

void test("restores prior admission state and clears permits when preparation is canceled or the owner closes", async () => {
  for (const endMode of ["cancel", "close"] as const) {
    const controlled = createControlledClock();
    const saveStarted = createDeferred();
    const finishSave = createDeferred();
    let persisted: unknown;
    let saves = 0;
    const store = {
      async load() {
        return persisted;
      },
      async save(state: SourceAccessPersistentState) {
        saves++;
        if (saves === 1) {
          saveStarted.resolve();
          await finishSave.promise;
        }
        persisted = state;
      },
    };
    const coordinator = await createSourceAccessCoordinator({
      clock: controlled.clock,
      store,
    });
    const ownerId = `owner-prepare-${endMode}`;
    const abort = new AbortController();
    const pending = coordinator.acquire(
      ownerId,
      pacingRequest,
      pacingDeclarations,
      abort.signal,
    );
    await saveStarted.promise;
    const closing =
      endMode === "close" ? coordinator.closeOwner(ownerId) : undefined;
    if (endMode === "cancel") abort.abort();
    finishSave.resolve();
    await assert.rejects(pending, { name: "AbortError" });
    if (closing !== undefined) await closing;
    else await coordinator.closeOwner(ownerId);

    const restarted = await createSourceAccessCoordinator({
      clock: controlled.clock,
      store,
    });
    const next = await restarted.acquire(
      `next-${ownerId}`,
      { ...pacingRequest, runId: `run-next-${endMode}` },
      pacingDeclarations,
      new AbortController().signal,
    );
    assert.equal(next.waitedMs, 0);
    await restarted.release(`next-${ownerId}`, next.leaseId);
  }
});

void test("waits according to the injected clock and incorporates the earliest admission time from persistent state", async () => {
  const controlledClock = createControlledClock();
  const clock = controlledClock.clock;
  const intervalDeclarations = sourceAccessConfigSchema.parse({
    groups: {
      linuxdo: {
        sources: ["site", "media"],
        minimumIntervalMs: 1_000,
        maxConcurrency: 1,
      },
    },
  });
  let persisted: SourceAccessPersistentState = {
    version: 1,
    lastAdmittedAt: {},
  };
  const store = {
    async load() {
      return persisted;
    },
    async save(state: SourceAccessPersistentState) {
      persisted = state;
    },
  };
  const coordinator = await createSourceAccessCoordinator({ clock, store });
  const request = {
    runId: "run-interval",
    groupId: "linuxdo",
    source: "site" as const,
    origin: "https://linux.do",
    minimumIntervalMs: 1_000,
    maxConcurrency: 1,
  };
  const first = await coordinator.acquire(
    "owner",
    request,
    intervalDeclarations,
    new AbortController().signal,
  );
  await coordinator.release("owner", first.leaseId);

  let secondSettled = false;
  const secondPromise = coordinator
    .acquire(
      "owner",
      { ...request, runId: "run-next" },
      intervalDeclarations,
      new AbortController().signal,
    )
    .then((lease) => {
      secondSettled = true;
      return lease;
    });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(secondSettled, false);
  await controlledClock.advanceBy(999);
  assert.equal(secondSettled, false);
  await controlledClock.advanceBy(1);

  const second = await secondPromise;
  assert.equal(second.waitedMs, 1_000);
  assert.deepEqual(persisted, {
    version: 1,
    lastAdmittedAt: { linuxdo: 1_001_000 },
    cooldownByGroup: {},
  });
  await coordinator.release("owner", second.leaseId);

  const restarted = await createSourceAccessCoordinator({ clock, store });
  let thirdSettled = false;
  const thirdPromise = restarted
    .acquire(
      "owner",
      {
        ...request,
        runId: "run-with-deadline",
        notBeforeEpochMs: 1_005_000,
      },
      intervalDeclarations,
      new AbortController().signal,
    )
    .then((lease) => {
      thirdSettled = true;
      return lease;
    });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(thirdSettled, false);
  await controlledClock.advanceBy(3_999);
  assert.equal(thirdSettled, false);
  await controlledClock.advanceBy(1);
  const third = await thirdPromise;
  assert.equal(third.waitedMs, 4_000);
  await restarted.release("owner", third.leaseId);
});

void test("persists cooldowns from seconds or HTTP dates and uses the later of cooldown and retry time after restart", async () => {
  const startEpochMs = Date.parse("Tue, 03 Nov 2026 12:00:00 GMT");
  const controlledClock = createControlledClock(startEpochMs);
  const { clock } = controlledClock;
  const intervalDeclarations = sourceAccessConfigSchema.parse({
    groups: {
      linuxdo: {
        sources: ["site", "media"],
        minimumIntervalMs: 1_000,
        maxConcurrency: 1,
      },
    },
  });
  const state: SourceAccessPersistentState = {
    version: 1,
    lastAdmittedAt: {},
  };
  let persisted = state;
  const store = {
    async load() {
      return persisted;
    },
    async save(next: SourceAccessPersistentState) {
      persisted = next;
    },
  };
  const coordinator = await createSourceAccessCoordinator({ clock, store });
  const request = {
    runId: "run-rate-limited",
    groupId: "linuxdo",
    source: "site" as const,
    origin: "https://linux.do",
    minimumIntervalMs: 1_000,
    maxConcurrency: 1,
  };

  const seconds = await coordinator.observeResponse(
    "owner",
    request,
    intervalDeclarations,
    { status: 429, retryAfter: "2" },
  );
  assert.equal(seconds.outcome, "cooled");
  assert.equal(seconds.cooldownUntilEpochMs, startEpochMs + 2_000);

  const retryDate = new Date(startEpochMs + 3_000).toUTCString();
  const date = await coordinator.observeResponse(
    "owner",
    request,
    intervalDeclarations,
    { status: 503, retryAfter: retryDate },
  );
  assert.equal(date.outcome, "cooled");
  assert.equal(date.cooldownUntilEpochMs, startEpochMs + 3_000);
  assert.equal(
    coordinator.snapshot().cooldownByGroup.linuxdo?.notBeforeEpochMs,
    startEpochMs + 3_000,
  );

  const restarted = await createSourceAccessCoordinator({ clock, store });
  let settled = false;
  const pending = restarted
    .acquire(
      "next-owner",
      {
        ...request,
        runId: "run-after-restart",
        notBeforeEpochMs: startEpochMs + 4_000,
      },
      intervalDeclarations,
      new AbortController().signal,
    )
    .then((lease) => {
      settled = true;
      return lease;
    });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(settled, false);
  await controlledClock.advanceBy(3_999);
  assert.equal(settled, false);
  await controlledClock.advanceBy(1);
  const lease = await pending;
  assert.equal(lease.waitedMs, 4_000);
  await restarted.release("next-owner", lease.leaseId);
});

void test("ignores invalid, missing, and expired Retry-After values for persistent cooldowns", async () => {
  const { clock } = createControlledClock();
  let persisted: SourceAccessPersistentState = {
    version: 1,
    lastAdmittedAt: {},
  };
  const coordinator = await createSourceAccessCoordinator({
    clock,
    store: {
      async load() {
        return persisted;
      },
      async save(state: SourceAccessPersistentState) {
        persisted = state;
      },
    },
  });
  const request = {
    runId: "run-limited",
    groupId: "linuxdo",
    source: "site" as const,
    origin: "https://linux.do",
    minimumIntervalMs: 250,
    maxConcurrency: 1,
  };

  assert.equal(
    (
      await coordinator.observeResponse("owner", request, declarations, {
        status: 429,
      })
    ).outcome,
    "missing",
  );
  assert.equal(
    (
      await coordinator.observeResponse("owner", request, declarations, {
        status: 503,
        retryAfter: "tomorrow",
      })
    ).outcome,
    "invalid",
  );
  assert.equal(
    (
      await coordinator.observeResponse("owner", request, declarations, {
        status: 429,
        retryAfter: "Thu, 01 Jan 1970 00:00:00 GMT",
      })
    ).outcome,
    "past",
  );
  assert.deepEqual(coordinator.snapshot().cooldownByGroup, {});
  assert.equal(persisted.cooldownByGroup, undefined);

  const lease = await coordinator.acquire(
    "next-owner",
    { ...request, runId: "run-finite-next" },
    declarations,
    new AbortController().signal,
  );
  assert.equal(lease.waitedMs, 0);
  await coordinator.release("next-owner", lease.leaseId);
});

void test("rejects immediately when a persisted cooldown exceeds the admission deadline", async () => {
  const { clock } = createControlledClock();
  const coordinator = await createSourceAccessCoordinator({
    clock,
    store: {
      async load() {
        return {
          version: 1,
          lastAdmittedAt: {},
          cooldownByGroup: {
            linuxdo: {
              notBeforeEpochMs: 1_001_000,
              status: 429,
              observedAtEpochMs: 1_000_000,
              retryAfter: "1",
            },
          },
        };
      },
      async save() {},
    },
  });

  await assert.rejects(
    coordinator.acquire(
      "owner",
      {
        runId: "run-budget-expired",
        groupId: "linuxdo",
        source: "site",
        origin: "https://linux.do",
        minimumIntervalMs: 250,
        maxConcurrency: 1,
        deadlineEpochMs: 1_000_100,
      },
      declarations,
      new AbortController().signal,
    ),
    (error: unknown) =>
      error instanceof Error &&
      "code" in error &&
      error.code === "source_access_deadline_exceeded",
  );
});

void test("enforces the concurrency limit and removes canceled queued requests", async () => {
  const { clock } = createControlledClock();
  const config = sourceAccessConfigSchema.parse({
    groups: {
      linuxdo: {
        sources: ["site", "media"],
        minimumIntervalMs: 0,
        maxConcurrency: 1,
      },
    },
  });
  const coordinator = await createSourceAccessCoordinator({
    clock,
    store: {
      async load() {
        return undefined;
      },
      async save() {},
    },
  });
  const request = {
    runId: "run-concurrency",
    groupId: "linuxdo",
    source: "site" as const,
    origin: "https://linux.do",
    minimumIntervalMs: 0,
    maxConcurrency: 1,
  };
  const first = await coordinator.acquire(
    "owner",
    request,
    config,
    new AbortController().signal,
  );
  const abort = new AbortController();
  let secondSettled = false;
  const secondPromise = coordinator
    .acquire(
      "owner",
      { ...request, runId: "run-cancelled" },
      config,
      abort.signal,
    )
    .then((lease) => {
      secondSettled = true;
      return lease;
    });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(secondSettled, false);
  abort.abort();
  await assert.rejects(secondPromise, { name: "AbortError" });
  await coordinator.release("owner", first.leaseId);

  const next = await coordinator.acquire(
    "owner",
    { ...request, runId: "run-after-cancel" },
    config,
    new AbortController().signal,
  );
  assert.equal(next.waitedMs, 0);
  await coordinator.release("owner", next.leaseId);
});

void test("acquires a shared permit before the operation and releases it on completion", async () => {
  const events: string[] = [];
  const clock = { now: () => 1_000 };
  const transport: SourceAccessTransport = {
    async acquire(input) {
      assert.equal(input.notBeforeEpochMs, clock.now() + 125);
      events.push(`acquire:${input.groupId}:${input.source}:${input.origin}`);
      return { leaseId: "permit-1", waitedMs: 125 };
    },
    async release(leaseId) {
      events.push(`release:${leaseId}`);
    },
    async observeResponse() {
      return {
        status: 429,
        observedAtEpochMs: 1_000,
        outcome: "missing" as const,
      };
    },
  };
  const access = createSourceAccessClient({
    runId: "run-1",
    signal: new AbortController().signal,
    declarations,
    transport,
  });

  const result = await access.withAdmission(
    {
      groupId: "linuxdo",
      source: "site",
      origin: "https://linux.do",
      notBeforeEpochMs: clock.now() + 125,
    },
    async () => {
      events.push("operation");
      return "response";
    },
  );

  assert.equal(result, "response");
  assert.deepEqual(events, [
    "acquire:linuxdo:site:https://linux.do",
    "operation",
    "release:permit-1",
  ]);
  assert.deepEqual(access.snapshot(), {
    admittedAttempts: 1,
    waitedMs: 125,
    bySource: { site: 1, media: 0 },
  });
});

void test("counts a failed admitted request as an active attempt and releases the permit", async () => {
  let released = false;
  const access = createSourceAccessClient({
    runId: "run-2",
    signal: new AbortController().signal,
    declarations,
    transport: {
      async acquire() {
        return { leaseId: "permit-failed", waitedMs: 30 };
      },
      async release() {
        released = true;
      },
      async observeResponse() {
        return { status: 429, observedAtEpochMs: 1_000, outcome: "missing" };
      },
    },
  });
  const failure = new Error("Connection reset");

  await assert.rejects(
    access.withAdmission(
      {
        groupId: "linuxdo",
        source: "media",
        origin: "https://cdn.example",
      },
      async () => {
        throw failure;
      },
    ),
    failure,
  );

  assert.equal(released, true);
  assert.deepEqual(access.snapshot(), {
    admittedAttempts: 1,
    waitedMs: 30,
    bySource: { site: 0, media: 1 },
  });
});

void test("rejects access for undeclared source groups or access types", async () => {
  let acquired = false;
  const access = createSourceAccessClient({
    runId: "run-3",
    signal: new AbortController().signal,
    declarations,
    transport: {
      async acquire() {
        acquired = true;
        return { leaseId: "unused", waitedMs: 0 };
      },
      async release() {},
      async observeResponse() {
        return { status: 429, observedAtEpochMs: 1_000, outcome: "missing" };
      },
    },
  });

  await assert.rejects(
    access.withAdmission(
      { groupId: "unlisted", source: "site", origin: "https://linux.do" },
      async () => undefined,
    ),
    /is not declared/u,
  );
  await assert.rejects(
    access.withAdmission(
      {
        groupId: "linuxdo",
        source: "navigation" as "site",
        origin: "https://linux.do",
      },
      async () => undefined,
    ),
    /is not declared/u,
  );

  assert.equal(acquired, false);
  assert.equal(access.snapshot().admittedAttempts, 0);
});

void test("excludes canceled waits from admitted request counts", async () => {
  const abort = new AbortController();
  let released = false;
  const access = createSourceAccessClient({
    runId: "run-4",
    signal: abort.signal,
    declarations,
    transport: {
      async acquire(_input, signal) {
        assert.equal(signal, abort.signal);
        abort.abort();
        throw new DOMException("Canceled", "AbortError");
      },
      async release() {
        released = true;
      },
      async observeResponse() {
        return { status: 429, observedAtEpochMs: 1_000, outcome: "missing" };
      },
    },
  });

  await assert.rejects(
    access.withAdmission(
      {
        groupId: "linuxdo",
        source: "site",
        origin: "https://linux.do",
      },
      async () => undefined,
    ),
    { name: "AbortError" },
  );

  assert.equal(released, false);
  assert.deepEqual(access.snapshot(), {
    admittedAttempts: 0,
    waitedMs: 0,
    bySource: { site: 0, media: 0 },
  });
});

void test("releases a granted permit without calling the transport if canceled before the permit returns", async () => {
  const abort = new AbortController();
  let finishAcquire!: (lease: { leaseId: string; waitedMs: number }) => void;
  let signalAcquireStarted!: () => void;
  let released = false;
  let operationCalled = false;
  const acquireStarted = new Promise<void>((resolve) => {
    signalAcquireStarted = resolve;
  });
  const access = createSourceAccessClient({
    runId: "run-5",
    signal: abort.signal,
    declarations,
    transport: {
      async acquire(_input, signal) {
        assert.equal(signal, abort.signal);
        signalAcquireStarted();
        return await new Promise((resolve) => {
          finishAcquire = resolve;
        });
      },
      async release() {
        released = true;
      },
      async observeResponse() {
        return { status: 429, observedAtEpochMs: 1_000, outcome: "missing" };
      },
    },
  });

  const pending = access.withAdmission(
    { groupId: "linuxdo", source: "site", origin: "https://linux.do" },
    async () => {
      operationCalled = true;
    },
  );
  await acquireStarted;
  abort.abort();
  finishAcquire({ leaseId: "permit-cancelled", waitedMs: 10 });

  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(operationCalled, false);
  assert.equal(released, true);
  assert.deepEqual(access.snapshot(), {
    admittedAttempts: 0,
    waitedMs: 0,
    bySource: { site: 0, media: 0 },
  });
});

void test("forwards an admission deadline and optional cancellation signal from the public client", async () => {
  const actionSignal = new AbortController();
  const budgetSignal = new AbortController();
  let receivedSignal: AbortSignal | undefined;
  let receivedDeadline: number | undefined;
  const access = createSourceAccessClient({
    runId: "run-budgeted",
    signal: actionSignal.signal,
    declarations,
    transport: {
      async acquire(input, signal) {
        receivedSignal = signal;
        receivedDeadline = input.deadlineEpochMs;
        return await new Promise((resolve, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
      },
      async release() {},
      async observeResponse() {
        return { status: 429, observedAtEpochMs: 1_000, outcome: "missing" };
      },
    },
  });
  const pending = access.withAdmission(
    { groupId: "linuxdo", source: "site", origin: "https://linux.do" },
    async () => assert.fail("The operation must not run after cancellation."),
    { signal: budgetSignal.signal, deadlineEpochMs: 9_876 },
  );

  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(receivedDeadline, 9_876);
  assert.equal(receivedSignal?.aborted, false);
  budgetSignal.abort();
  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(receivedSignal?.aborted, true);
  assert.equal(actionSignal.signal.aborted, false);
});

void test("releases the permit without counting an active attempt when canceled between admission and execution", async () => {
  const budgetSignal = new AbortController();
  let finishAcquire!: (lease: SourceAccessLease) => void;
  let signalAcquireStarted!: () => void;
  let released = false;
  let operationCalled = false;
  const acquireStarted = new Promise<void>((resolve) => {
    signalAcquireStarted = resolve;
  });
  const access = createSourceAccessClient({
    runId: "run-budget-grant-race",
    signal: new AbortController().signal,
    declarations,
    transport: {
      async acquire() {
        signalAcquireStarted();
        return await new Promise<SourceAccessLease>((resolve) => {
          finishAcquire = resolve;
        });
      },
      async release() {
        released = true;
      },
      async observeResponse() {
        return { status: 429, observedAtEpochMs: 1_000, outcome: "missing" };
      },
    },
  });

  const pending = access.withAdmission(
    { groupId: "linuxdo", source: "site", origin: "https://linux.do" },
    async () => {
      operationCalled = true;
    },
    { signal: budgetSignal.signal },
  );
  await acquireStarted;
  finishAcquire({ leaseId: "permit-budget-race", waitedMs: 0 });
  budgetSignal.abort();

  await assert.rejects(pending, { name: "AbortError" });
  assert.equal(operationCalled, false);
  assert.equal(released, true);
  assert.deepEqual(access.snapshot(), {
    admittedAttempts: 0,
    waitedMs: 0,
    bySource: { site: 0, media: 0 },
  });
});

void test("requires stable group keys and enforces interval and concurrency ranges in the native source policy", () => {
  assert.equal(
    sourceAccessConfigSchema.safeParse({
      groups: {
        "bad group id": {
          sources: ["site"],
          minimumIntervalMs: 10,
          maxConcurrency: 1,
        },
      },
    }).success,
    false,
  );
  assert.equal(
    sourceAccessConfigSchema.safeParse({
      groups: {
        linuxdo: {
          sources: ["site"],
          minimumIntervalMs: 60_001,
          maxConcurrency: 1,
        },
      },
    }).success,
    false,
  );
});

void test("reserves and limits active requests before admission to the same source", async () => {
  const { clock } = createControlledClock();
  const config = sourceAccessConfigSchema.parse({
    groups: {
      linuxdo: {
        sources: ["site"],
        minimumIntervalMs: 0,
        maxConcurrency: 1,
      },
    },
  });
  const coordinator = await createSourceAccessCoordinator({
    clock,
    store: {
      async load() {
        return undefined;
      },
      async save() {},
    },
  });
  const ownerId = "owner-budget";
  const request = {
    runId: "run-request-budget",
    groupId: "linuxdo",
    source: "site" as const,
    origin: "https://linux.do",
    minimumIntervalMs: 0,
    maxConcurrency: 1,
  };
  const ownerSignal = new AbortController().signal;
  const held = await coordinator.acquire(
    ownerId,
    { ...request, runId: "run-holding-budget-permit" },
    config,
    ownerSignal,
  );
  const signal = new AbortController().signal;
  const transport: SourceAccessTransport = {
    async acquire(request, acquireSignal) {
      return await coordinator.acquire(ownerId, request, config, acquireSignal);
    },
    async release(leaseId) {
      await coordinator.release(ownerId, leaseId);
    },
    async observeResponse(request, response) {
      return await coordinator.observeResponse(
        ownerId,
        request,
        config,
        response,
      );
    },
  };
  const access = createSourceAccessClient({
    runId: "run-request-budget",
    signal,
    declarations: config,
    transport,
  });
  const budget = createSourceAccessBudget({
    client: access,
    signal,
    maxRequests: 1,
    maxElapsedMs: 5_000,
  });
  const clientRequest = {
    groupId: "linuxdo",
    source: "site" as const,
    origin: "https://linux.do",
  };
  let operations = 0;
  let pendingSettled = false;
  const pending = budget
    .withAdmission(clientRequest, async () => {
      operations++;
    })
    .then(
      () => {
        pendingSettled = true;
        return { kind: "completed" as const };
      },
      (error: unknown) => {
        pendingSettled = true;
        return { kind: "failed" as const, error };
      },
    );
  let heldReleased = false;

  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(pendingSettled, false);
    assert.equal(access.snapshot().admittedAttempts, 0);
    await assert.rejects(
      budget.withAdmission(clientRequest, async () => {
        operations++;
      }),
      (error: unknown) =>
        error instanceof SourceAccessBudgetExceededError &&
        error.reason === "request-limit",
    );
    assert.equal(pendingSettled, false);
    assert.equal(operations, 0);
    assert.equal(budget.signal.aborted, true);

    await coordinator.release(ownerId, held.leaseId);
    heldReleased = true;
    const settled = await pending;
    assert.equal(settled.kind, "failed");
    if (settled.kind === "failed") {
      assert.ok(settled.error instanceof SourceAccessBudgetExceededError);
      assert.equal(settled.error.reason, "request-limit");
    }
    assert.equal(operations, 0);
    assert.equal(access.snapshot().admittedAttempts, 0);
    assert.equal(budget.budgetSnapshot().stopReason, "request-limit");
  } finally {
    if (!heldReleased)
      await coordinator.release(ownerId, held.leaseId).catch(() => undefined);
    budget.close();
    await coordinator.closeOwner(ownerId);
  }
});

void test("cancels queued requests when the run budget closes without reporting budget exhaustion", async () => {
  const config = sourceAccessConfigSchema.parse({
    groups: {
      linuxdo: {
        sources: ["site"],
        minimumIntervalMs: 0,
        maxConcurrency: 1,
      },
    },
  });
  const coordinator = await createSourceAccessCoordinator({
    store: {
      async load() {
        return undefined;
      },
      async save() {},
    },
  });
  const ownerId = "owner-budget-close";
  const request = {
    runId: "run-budget-close",
    groupId: "linuxdo",
    source: "site" as const,
    origin: "https://linux.do",
    minimumIntervalMs: 0,
    maxConcurrency: 1,
  };
  const held = await coordinator.acquire(
    ownerId,
    { ...request, runId: "run-holding-close-permit" },
    config,
    new AbortController().signal,
  );
  const actionAbort = new AbortController();
  const transport: SourceAccessTransport = {
    async acquire(input, signal) {
      return await coordinator.acquire(ownerId, input, config, signal);
    },
    async release(leaseId) {
      await coordinator.release(ownerId, leaseId);
    },
    async observeResponse(input, response) {
      return await coordinator.observeResponse(
        ownerId,
        input,
        config,
        response,
      );
    },
  };
  const access = createSourceAccessClient({
    runId: request.runId,
    signal: actionAbort.signal,
    declarations: config,
    transport,
  });
  const budget = createSourceAccessBudget({
    client: access,
    signal: actionAbort.signal,
    maxRequests: 1,
    maxElapsedMs: 30_000,
  });
  let operationStarted = false;
  const pending = budget
    .withAdmission(
      { groupId: "linuxdo", source: "site", origin: "https://linux.do" },
      async () => {
        operationStarted = true;
      },
    )
    .then(
      () => ({ kind: "completed" as const }),
      (error: unknown) => ({ kind: "failed" as const, error }),
    );

  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(operationStarted, false);
    assert.equal(access.snapshot().admittedAttempts, 0);
    budget.close();
    assert.equal(budget.signal.aborted, true);
    const settled = await pending;
    assert.equal(settled.kind, "failed");
    if (settled.kind === "failed") {
      assert.ok(settled.error instanceof DOMException);
      assert.equal(settled.error.name, "AbortError");
    }

    await coordinator.release(ownerId, held.leaseId);
    assert.equal(operationStarted, false);
    assert.equal(access.snapshot().admittedAttempts, 0);
    assert.equal(budget.budgetSnapshot().stopReason, undefined);
  } finally {
    actionAbort.abort(new DOMException("test cleanup", "AbortError"));
    budget.close();
    await coordinator.release(ownerId, held.leaseId).catch(() => undefined);
    await coordinator.closeOwner(ownerId);
  }
});

void test("cancels in-flight operations when the run budget runs out and records exact monotonic elapsed time", async () => {
  const controlled = createControlledClock();
  const config = sourceAccessConfigSchema.parse({
    groups: {
      linuxdo: {
        sources: ["site"],
        minimumIntervalMs: 0,
        maxConcurrency: 1,
      },
    },
  });
  const coordinator = await createSourceAccessCoordinator({
    clock: controlled.clock,
    store: {
      async load() {
        return undefined;
      },
      async save() {},
    },
  });
  const actionAbort = new AbortController();
  const transport: SourceAccessTransport = {
    async acquire(request, signal) {
      return await coordinator.acquire(
        "owner-time-budget",
        request,
        config,
        signal,
      );
    },
    async release(leaseId) {
      await coordinator.release("owner-time-budget", leaseId);
    },
    async observeResponse(request, response) {
      return await coordinator.observeResponse(
        "owner-time-budget",
        request,
        config,
        response,
      );
    },
  };
  const access = createSourceAccessClient({
    runId: "run-time-budget",
    signal: actionAbort.signal,
    declarations: config,
    transport,
  });
  const budget = createSourceAccessBudget({
    client: access,
    signal: actionAbort.signal,
    clock: controlled.clock,
    maxRequests: 4,
    maxElapsedMs: 250,
  });
  let operationStarted = false;
  const result = budget
    .withAdmission(
      { groupId: "linuxdo", source: "site", origin: "https://linux.do" },
      async () => {
        operationStarted = true;
        await new Promise<void>((_resolve, reject) => {
          if (budget.signal.aborted) {
            reject(budget.signal.reason);
            return;
          }
          budget.signal.addEventListener(
            "abort",
            () => reject(budget.signal.reason),
            { once: true },
          );
        });
      },
    )
    .then(
      () => ({ kind: "completed" as const }),
      (error: unknown) => ({ kind: "failed" as const, error }),
    );

  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(operationStarted, true);
    await controlled.advanceBy(249);
    assert.equal(budget.budgetSnapshot().elapsedMs, 249);
    assert.equal(budget.signal.aborted, false);
    await controlled.advanceBy(1);
    assert.equal(budget.signal.aborted, true);
    const settled = await result;
    assert.equal(settled.kind, "failed");
    if (settled.kind === "failed") {
      assert.ok(settled.error instanceof SourceAccessBudgetExceededError);
      assert.equal(settled.error.reason, "elapsed-time-limit");
    }
    assert.equal(budget.budgetSnapshot().elapsedMs, 250);
    assert.equal(budget.budgetSnapshot().stopReason, "elapsed-time-limit");
  } finally {
    actionAbort.abort(new DOMException("test cleanup", "AbortError"));
    await result;
    budget.close();
    await coordinator.closeOwner("owner-time-budget");
  }
});

void test("cancels admissions queued in the shared coordinator when the run time budget expires", async () => {
  const controlled = createControlledClock();
  const config = sourceAccessConfigSchema.parse({
    groups: {
      linuxdo: {
        sources: ["site"],
        minimumIntervalMs: 0,
        maxConcurrency: 1,
      },
    },
  });
  const coordinator = await createSourceAccessCoordinator({
    clock: controlled.clock,
    store: {
      async load() {
        return undefined;
      },
      async save() {},
    },
  });
  const ownerId = "owner-budget-wait";
  const request = {
    runId: "run-budget-wait",
    groupId: "linuxdo",
    source: "site" as const,
    origin: "https://linux.do",
    minimumIntervalMs: 0,
    maxConcurrency: 1,
  };
  const held = await coordinator.acquire(
    ownerId,
    { ...request, runId: "run-holding-permit" },
    config,
    new AbortController().signal,
  );
  const actionAbort = new AbortController();
  const transport: SourceAccessTransport = {
    async acquire(input, signal) {
      return await coordinator.acquire(ownerId, input, config, signal);
    },
    async release(leaseId) {
      await coordinator.release(ownerId, leaseId);
    },
    async observeResponse(input, response) {
      return await coordinator.observeResponse(
        ownerId,
        input,
        config,
        response,
      );
    },
  };
  const access = createSourceAccessClient({
    runId: request.runId,
    signal: actionAbort.signal,
    declarations: config,
    transport,
  });
  const budget = createSourceAccessBudget({
    client: access,
    signal: actionAbort.signal,
    clock: controlled.clock,
    maxRequests: 2,
    maxElapsedMs: 250,
  });
  let operationStarted = false;
  let pendingSettled = false;
  const pending = budget
    .withAdmission(
      { groupId: "linuxdo", source: "site", origin: "https://linux.do" },
      async () => {
        operationStarted = true;
      },
    )
    .then(
      () => {
        pendingSettled = true;
        return { kind: "completed" as const };
      },
      (error: unknown) => {
        pendingSettled = true;
        return { kind: "failed" as const, error };
      },
    );

  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(pendingSettled, false);
    await controlled.advanceBy(250);
    assert.equal(budget.signal.aborted, true);
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(pendingSettled, true);
    assert.equal(operationStarted, false);
    assert.equal(access.snapshot().admittedAttempts, 0);
    const settled = await pending;
    assert.equal(settled.kind, "failed");
    if (settled.kind === "failed") {
      assert.ok(settled.error instanceof SourceAccessBudgetExceededError);
      assert.equal(settled.error.reason, "elapsed-time-limit");
    }
    assert.equal(budget.budgetSnapshot().elapsedMs, 250);
  } finally {
    actionAbort.abort(new DOMException("test cleanup", "AbortError"));
    await pending;
    budget.close();
    await coordinator.release(ownerId, held.leaseId);
    await coordinator.closeOwner(ownerId);
  }
});

void test("stops waiting immediately if the earliest source admission is after the budget deadline", async () => {
  const controlled = createControlledClock();
  const config = sourceAccessConfigSchema.parse({
    groups: {
      linuxdo: {
        sources: ["site"],
        minimumIntervalMs: 0,
        maxConcurrency: 1,
      },
    },
  });
  const ownerId = "owner-budget-deadline";
  const coordinator = await createSourceAccessCoordinator({
    clock: controlled.clock,
    store: {
      async load() {
        return undefined;
      },
      async save() {},
    },
  });
  const signal = new AbortController().signal;
  const transport: SourceAccessTransport = {
    async acquire(request, acquireSignal) {
      return await coordinator.acquire(ownerId, request, config, acquireSignal);
    },
    async release(leaseId) {
      await coordinator.release(ownerId, leaseId);
    },
    async observeResponse(request, response) {
      return await coordinator.observeResponse(
        ownerId,
        request,
        config,
        response,
      );
    },
  };
  const access = createSourceAccessClient({
    runId: "run-budget-deadline",
    signal,
    declarations: config,
    transport,
  });
  const budget = createSourceAccessBudget({
    client: access,
    signal,
    clock: controlled.clock,
    maxRequests: 2,
    maxElapsedMs: 250,
  });
  let operationStarted = false;

  try {
    await assert.rejects(
      budget.withAdmission(
        {
          groupId: "linuxdo",
          source: "site",
          origin: "https://linux.do",
          notBeforeEpochMs: 1_001_000,
        },
        async () => {
          operationStarted = true;
        },
      ),
      (error: unknown) =>
        error instanceof SourceAccessBudgetExceededError &&
        (error.reason as string) === "wait-exceeds-budget",
    );
    assert.equal(operationStarted, false);
    assert.equal(access.snapshot().admittedAttempts, 0);
    assert.equal(budget.budgetSnapshot().stopReason, "wait-exceeds-budget");
    assert.equal(budget.budgetSnapshot().elapsedMs, 0);
  } finally {
    budget.close();
    await coordinator.closeOwner(ownerId);
  }
});

void test("leaves unconfigured budget dimensions unbounded and waits through cooldown past former defaults", async () => {
  const controlled = createControlledClock();
  const config = sourceAccessConfigSchema.parse({
    groups: {
      linuxdo: {
        sources: ["site"],
        minimumIntervalMs: 0,
        maxConcurrency: 1,
      },
    },
  });
  const ownerId = "owner-unbounded-budget";
  const coordinator = await createSourceAccessCoordinator({
    clock: controlled.clock,
    store: {
      async load() {
        return undefined;
      },
      async save() {},
    },
  });
  const signal = new AbortController().signal;
  const transport: SourceAccessTransport = {
    async acquire(request, acquireSignal) {
      return await coordinator.acquire(ownerId, request, config, acquireSignal);
    },
    async release(leaseId) {
      await coordinator.release(ownerId, leaseId);
    },
    async observeResponse(request, response) {
      return await coordinator.observeResponse(
        ownerId,
        request,
        config,
        response,
      );
    },
  };
  const access = createSourceAccessClient({
    runId: "run-unbounded-budget",
    signal,
    declarations: config,
    transport,
  });
  const budget = createSourceAccessBudget({
    client: access,
    signal,
    clock: controlled.clock,
  });

  try {
    assert.equal(budget.remainingMs(), undefined);
    assert.deepEqual(budget.budgetSnapshot(), { elapsedMs: 0 });
    assert.equal("maxRequests" in budget.budgetSnapshot(), false);
    assert.equal("maxElapsedMs" in budget.budgetSnapshot(), false);
    assert.equal("remainingMs" in budget.budgetSnapshot(), false);

    // Exceed old 200-request and 300_000ms defaults without stopping.
    for (let index = 0; index < 205; index++) {
      await budget.withAdmission(
        { groupId: "linuxdo", source: "site", origin: "https://linux.do" },
        async () => undefined,
      );
    }
    await controlled.advanceBy(350_000);
    assert.equal(budget.signal.aborted, false);
    assert.equal(budget.remainingMs(), undefined);

    await budget.observeResponse(
      { groupId: "linuxdo", source: "site", origin: "https://linux.do" },
      { status: 429, retryAfter: "5" },
    );

    let admittedAfterCooldown = false;
    const pending = budget.withAdmission(
      { groupId: "linuxdo", source: "site", origin: "https://linux.do" },
      async () => {
        admittedAfterCooldown = true;
      },
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(admittedAfterCooldown, false);
    await controlled.advanceBy(5_000);
    await pending;
    assert.equal(admittedAfterCooldown, true);
    assert.equal(access.snapshot().admittedAttempts, 206);
    assert.deepEqual(budget.budgetSnapshot(), { elapsedMs: 355_000 });
  } finally {
    budget.close();
    await coordinator.closeOwner(ownerId);
  }
});

void test("enforces single explicitly configured budget dimensions independently", async () => {
  const controlled = createControlledClock();
  const config = sourceAccessConfigSchema.parse({
    groups: {
      linuxdo: {
        sources: ["site"],
        minimumIntervalMs: 0,
        maxConcurrency: 1,
      },
    },
  });
  const ownerId = "owner-single-dimension-budget";
  const coordinator = await createSourceAccessCoordinator({
    clock: controlled.clock,
    store: {
      async load() {
        return undefined;
      },
      async save() {},
    },
  });
  const transport: SourceAccessTransport = {
    async acquire(request, acquireSignal) {
      return await coordinator.acquire(ownerId, request, config, acquireSignal);
    },
    async release(leaseId) {
      await coordinator.release(ownerId, leaseId);
    },
    async observeResponse(request, response) {
      return await coordinator.observeResponse(
        ownerId,
        request,
        config,
        response,
      );
    },
  };

  // Case 1: maxRequests only (maxElapsedMs omitted)
  const requestOnlyAccess = createSourceAccessClient({
    runId: "run-requests-only",
    signal: new AbortController().signal,
    declarations: config,
    transport,
  });
  const requestOnlyBudget = createSourceAccessBudget({
    client: requestOnlyAccess,
    signal: new AbortController().signal,
    clock: controlled.clock,
    maxRequests: 2,
  });
  try {
    assert.equal(requestOnlyBudget.remainingMs(), undefined);
    await controlled.advanceBy(400_000);
    await requestOnlyBudget.withAdmission(
      { groupId: "linuxdo", source: "site", origin: "https://linux.do" },
      async () => undefined,
    );
    await requestOnlyBudget.withAdmission(
      { groupId: "linuxdo", source: "site", origin: "https://linux.do" },
      async () => undefined,
    );
    await assert.rejects(
      requestOnlyBudget.withAdmission(
        { groupId: "linuxdo", source: "site", origin: "https://linux.do" },
        async () => undefined,
      ),
      (error: unknown) =>
        error instanceof SourceAccessBudgetExceededError &&
        error.reason === "request-limit",
    );
    assert.deepEqual(requestOnlyBudget.budgetSnapshot(), {
      maxRequests: 2,
      elapsedMs: 400_000,
      stopReason: "request-limit",
    });
  } finally {
    requestOnlyBudget.close();
  }

  // Case 2: maxElapsedMs only (maxRequests omitted)
  const timeOnlyAccess = createSourceAccessClient({
    runId: "run-time-only",
    signal: new AbortController().signal,
    declarations: config,
    transport,
  });
  const timeOnlyBudget = createSourceAccessBudget({
    client: timeOnlyAccess,
    signal: new AbortController().signal,
    clock: controlled.clock,
    maxElapsedMs: 1_000,
  });
  try {
    for (let index = 0; index < 205; index++) {
      await timeOnlyBudget.withAdmission(
        { groupId: "linuxdo", source: "site", origin: "https://linux.do" },
        async () => undefined,
      );
    }
    assert.equal(timeOnlyAccess.snapshot().admittedAttempts, 205);
    assert.deepEqual(timeOnlyBudget.budgetSnapshot(), {
      maxElapsedMs: 1_000,
      elapsedMs: 0,
      remainingMs: 1_000,
    });
    await controlled.advanceBy(1_000);
    assert.equal(timeOnlyBudget.signal.aborted, true);
    assert.ok(
      timeOnlyBudget.signal.reason instanceof SourceAccessBudgetExceededError &&
        timeOnlyBudget.signal.reason.reason === "elapsed-time-limit",
    );
  } finally {
    timeOnlyBudget.close();
    await coordinator.closeOwner(ownerId);
  }
});

void test("preserves cooldown wait reason when source cooldown exceeds explicit elapsed budget", async () => {
  const controlled = createControlledClock();
  const config = sourceAccessConfigSchema.parse({
    groups: {
      linuxdo: {
        sources: ["site"],
        minimumIntervalMs: 0,
        maxConcurrency: 1,
      },
    },
  });
  const ownerId = "owner-cooldown-exceeds-budget";
  const coordinator = await createSourceAccessCoordinator({
    clock: controlled.clock,
    store: {
      async load() {
        return undefined;
      },
      async save() {},
    },
  });
  const signal = new AbortController().signal;
  const transport: SourceAccessTransport = {
    async acquire(request, acquireSignal) {
      return await coordinator.acquire(ownerId, request, config, acquireSignal);
    },
    async release(leaseId) {
      await coordinator.release(ownerId, leaseId);
    },
    async observeResponse(request, response) {
      return await coordinator.observeResponse(
        ownerId,
        request,
        config,
        response,
      );
    },
  };
  const access = createSourceAccessClient({
    runId: "run-cooldown-exceeds-budget",
    signal,
    declarations: config,
    transport,
  });
  await access.observeResponse(
    { groupId: "linuxdo", source: "site", origin: "https://linux.do" },
    { status: 429, retryAfter: "30" },
  );
  const budget = createSourceAccessBudget({
    client: access,
    signal,
    clock: controlled.clock,
    maxElapsedMs: 5_000,
  });
  try {
    await assert.rejects(
      budget.withAdmission(
        { groupId: "linuxdo", source: "site", origin: "https://linux.do" },
        async () => undefined,
      ),
      (error: unknown) =>
        error instanceof SourceAccessBudgetExceededError &&
        error.reason === "wait-exceeds-budget" &&
        error.cause instanceof SourceAccessDeadlineExceededError &&
        error.cause.waitReason === "source_cooldown" &&
        error.cause.cooldownStatus === 429 &&
        error.cause.notBeforeEpochMs === 1_030_000,
    );
  } finally {
    budget.close();
    await coordinator.closeOwner(ownerId);
  }
});
