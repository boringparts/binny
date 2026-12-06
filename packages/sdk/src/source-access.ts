import { randomUUID } from "node:crypto";

import * as z from "zod";

const sourceAccessGroupIdSchema = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u);

export const sourceAccessGroupSchema = z
  .object({
    sources: z
      .array(z.enum(["site", "media"]))
      .min(1)
      .max(2)
      .describe(
        "Active site and media access categories that share this group's rate limits.",
      ),
    minimumIntervalMs: z
      .number()
      .int()
      .min(0)
      .max(60_000)
      .describe(
        "Minimum time between successive request admissions in the group, from 0 to 60000 milliseconds.",
      ),
    maxConcurrency: z
      .number()
      .int()
      .min(1)
      .max(8)
      .describe(
        "Maximum concurrent active request permits in the group, from 1 to 8.",
      ),
  })
  .strict()
  .describe(
    "Active requests in a source group share a minimum interval and a concurrency limit. Site access includes JSON requests, explicit navigation, and recovery reads. Media access includes downloads from the source site and external sites.",
  );

export const sourceAccessConfigSchema = z
  .object({
    groups: z
      .record(sourceAccessGroupIdSchema, sourceAccessGroupSchema)
      .describe(
        "Active access policies keyed by the bin definition's stable source group IDs.",
      ),
  })
  .strict()
  .superRefine((config, context) => {
    for (const [groupId, group] of Object.entries(config.groups)) {
      if (new Set(group.sources).size !== group.sources.length) {
        context.addIssue({
          code: "custom",
          path: ["groups", groupId, "sources"],
          message: "Source access categories must be unique within a group.",
        });
      }
    }
  })
  .describe(
    "Shared source access groups and scheduling limits declared by the bin definition.",
  );

const sourceAccessAdmissionRecoverySchema = z.discriminatedUnion("phase", [
  z.object({ phase: z.literal("pending") }).strict(),
  z
    .object({
      phase: z.literal("recovered"),
      upperBoundEpochMs: z.int().nonnegative(),
    })
    .strict(),
]);

export const sourceAccessPersistentStateSchema = z
  .object({
    version: z.literal(1),
    lastAdmittedAt: z.record(z.string(), z.int().nonnegative()),
    admissionRecoveryByGroup: z
      .record(sourceAccessGroupIdSchema, sourceAccessAdmissionRecoverySchema)
      .optional(),
    cooldownByGroup: z
      .record(
        sourceAccessGroupIdSchema,
        z.object({
          notBeforeEpochMs: z.int().nonnegative(),
          status: z.union([z.literal(429), z.literal(503)]),
          observedAtEpochMs: z.int().nonnegative(),
          retryAfter: z.string().max(256),
        }),
      )
      .optional(),
  })
  .strict();

export type SourceAccessGroup = z.output<typeof sourceAccessGroupSchema>;
export type SourceAccessConfig = z.output<typeof sourceAccessConfigSchema>;
export type SourceAccessKind = SourceAccessGroup["sources"][number];
export type SourceAccessPersistentState = z.output<
  typeof sourceAccessPersistentStateSchema
>;
export type SourceAccessCooldown = {
  readonly notBeforeEpochMs: number;
  readonly status: 429 | 503;
  readonly observedAtEpochMs: number;
  readonly retryAfter: string;
};
export type SourceAccessResponse = {
  readonly status: number;
  readonly retryAfter?: string;
};
export type SourceAccessResponseObservation = {
  readonly status: 429 | 503;
  readonly observedAtEpochMs: number;
  readonly outcome: "cooled" | "missing" | "invalid" | "past";
  readonly cooldownUntilEpochMs?: number;
};
export type SourceAccessCoordinatorSnapshot = {
  readonly status: "available" | "unavailable";
  readonly lastAdmittedAt: Readonly<Record<string, number>>;
  readonly cooldownByGroup: Readonly<Record<string, SourceAccessCooldown>>;
};

export type SourceAccessPersistentStore = {
  /** Returns undefined if absent. The SDK rejects corrupt state. */
  load(): Promise<unknown>;
  /** Returns only after persisting the write so the SDK can safely grant the permit. */
  save(state: SourceAccessPersistentState): Promise<void>;
};

/** Clock used by the SDK scheduler. A test clock can control both time and waiting. */
export type SourceAccessClock = {
  epochNow(): number;
  monotonicNow(): number;
  setTimer(callback: () => void, delayMs: number): unknown;
  clearTimer(timer: unknown): void;
};

export type SourceAccessAcquireInput = {
  readonly runId: string;
  readonly groupId: string;
  readonly source: SourceAccessKind;
  readonly origin: string;
  readonly minimumIntervalMs: number;
  readonly maxConcurrency: number;
  /** Earliest admission time from a cooldown or retry policy. The scheduler takes the later of this time and the minimum interval boundary. */
  readonly notBeforeEpochMs?: number;
  /** Latest time the request may start. The SDK rejects requests immediately if admission would exceed it. */
  readonly deadlineEpochMs?: number;
};

export type SourceAccessLease = {
  readonly leaseId: string;
  readonly waitedMs: number;
};

export type SourceAccessTransport = {
  acquire(
    input: SourceAccessAcquireInput,
    signal: AbortSignal,
  ): Promise<SourceAccessLease>;
  release(leaseId: string): Promise<void>;
  observeResponse(
    input: SourceAccessAcquireInput,
    response: SourceAccessResponse,
  ): Promise<SourceAccessResponseObservation>;
};

export type SourceAccessRequest = {
  readonly groupId: string;
  readonly source: SourceAccessKind;
  readonly origin: string;
  /** Earliest admission time from a cooldown or retry policy, applied to the shared wait. */
  readonly notBeforeEpochMs?: number;
};

export type SourceAccessAdmissionOptions = {
  readonly signal?: AbortSignal;
  readonly deadlineEpochMs?: number;
};

export type SourceAccessSnapshot = {
  readonly admittedAttempts: number;
  readonly waitedMs: number;
  readonly bySource: Readonly<Record<SourceAccessKind, number>>;
};

export type SourceAccessCoordinator = {
  acquire(
    ownerId: string,
    request: SourceAccessAcquireInput,
    declarations: SourceAccessConfig,
    signal: AbortSignal,
  ): Promise<SourceAccessLease>;
  observeResponse(
    ownerId: string,
    request: SourceAccessAcquireInput,
    declarations: SourceAccessConfig,
    response: SourceAccessResponse,
  ): Promise<SourceAccessResponseObservation>;
  snapshot(): SourceAccessCoordinatorSnapshot;
  release(ownerId: string, leaseId: string): Promise<void>;
  closeOwner(ownerId: string): Promise<void>;
};

export type SourceAccessDeadlineWaitReason =
  | "source_cooldown"
  | "pacing_interval"
  | "concurrency";

export class SourceAccessDeadlineExceededError extends Error {
  readonly code = "source_access_deadline_exceeded";
  readonly waitReason?: SourceAccessDeadlineWaitReason | undefined;
  readonly notBeforeEpochMs?: number | undefined;
  readonly cooldownStatus?: 429 | 503 | undefined;
  readonly retryAfter?: string | undefined;

  constructor(details?: {
    readonly waitReason?: SourceAccessDeadlineWaitReason;
    readonly notBeforeEpochMs?: number;
    readonly cooldownStatus?: 429 | 503;
    readonly retryAfter?: string;
  }) {
    super(
      details?.waitReason === "source_cooldown" &&
        details.notBeforeEpochMs !== undefined
        ? `Source requested cooldown until ${new Date(details.notBeforeEpochMs).toISOString()} (HTTP ${String(details.cooldownStatus ?? 429)}), exceeding the remaining time budget for this run.`
        : "Remaining time budget for this run is insufficient to wait for source admission.",
      { cause: undefined },
    );
    this.name = "SourceAccessDeadlineExceededError";
    this.waitReason = details?.waitReason;
    this.notBeforeEpochMs = details?.notBeforeEpochMs;
    this.cooldownStatus = details?.cooldownStatus;
    this.retryAfter = details?.retryAfter;
  }
}

export class SourceAccessPersistentStoreError extends Error {
  readonly code = "source_access_persistent_store_failed";

  constructor(cause: unknown) {
    super(
      "Could not persist source admission state. Affected source access has stopped.",
      { cause },
    );
    this.name = "SourceAccessPersistentStoreError";
  }
}

export class SourceAccessStateUnavailableError extends Error {
  readonly code = "source_access_state_unavailable";

  constructor() {
    super(
      "Source access state is unavailable. This active request was stopped.",
    );
    this.name = "SourceAccessStateUnavailableError";
  }
}

type CoordinatorWaiter = {
  readonly ownerId: string;
  readonly request: SourceAccessAcquireInput;
  readonly group: SourceAccessGroup;
  readonly signal: AbortSignal;
  readonly queuedAt: number;
  readonly resolve: (lease: SourceAccessLease) => void;
  readonly reject: (error: unknown) => void;
  abort?: () => void;
};

type CoordinatorGroupState = {
  readonly queue: CoordinatorWaiter[];
  readonly leases: Set<string>;
  lastAdmittedAt: number;
  timer: unknown;
  pumping: boolean;
};

type CoordinatorLease = {
  readonly ownerId: string;
  readonly groupId: string;
  readonly acknowledgement: Promise<void>;
  releasePromise?: Promise<void>;
};

type SourceAccessAdmissionRecovery = z.output<
  typeof sourceAccessAdmissionRecoverySchema
>;

const systemSourceAccessClock: SourceAccessClock = {
  epochNow: () => Math.floor(performance.timeOrigin + performance.now()),
  monotonicNow: () => performance.now(),
  setTimer: (callback, delayMs) => setTimeout(callback, delayMs),
  clearTimer: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

/** The runtime supplies the persistent state store. The SDK handles spacing, concurrency, cancellation, and permits. */
export async function createSourceAccessCoordinator(input: {
  readonly store: SourceAccessPersistentStore;
  readonly clock?: SourceAccessClock;
}): Promise<SourceAccessCoordinator> {
  const saved = await input.store.load();
  const clock = input.clock ?? systemSourceAccessClock;
  const parsed = {
    version: 1 as const,
    lastAdmittedAt: {},
    cooldownByGroup: {},
  };
  if (saved !== undefined) {
    const checked = sourceAccessPersistentStateSchema.safeParse(saved);
    if (!checked.success)
      throw new Error(
        "Could not load persistent source admission state because its format is invalid.",
        {
          cause: checked.error,
        },
      );
    const recoveryByGroup = {
      ...checked.data.admissionRecoveryByGroup,
    };
    const pendingGroups = Object.entries(recoveryByGroup).filter(
      ([, recovery]) => recovery.phase === "pending",
    );
    if (pendingGroups.length > 0) {
      const startupNow = Math.floor(clock.epochNow());
      if (!Number.isSafeInteger(startupNow) || startupNow < 0)
        throw new Error(
          "The source admission clock returned an invalid epoch time.",
        );
      for (const [groupId] of pendingGroups)
        recoveryByGroup[groupId] = {
          phase: "recovered",
          upperBoundEpochMs: startupNow,
        };
      try {
        await input.store.save({
          ...checked.data,
          admissionRecoveryByGroup:
            Object.keys(recoveryByGroup).length === 0
              ? undefined
              : recoveryByGroup,
        });
      } catch (error) {
        throw new SourceAccessPersistentStoreError(error);
      }
    }
    const recoveredState = {
      ...checked.data,
      ...(Object.keys(recoveryByGroup).length === 0
        ? { admissionRecoveryByGroup: undefined }
        : { admissionRecoveryByGroup: recoveryByGroup }),
    };
    return new SdkSourceAccessCoordinator(input.store, clock, recoveredState);
  }
  return new SdkSourceAccessCoordinator(input.store, clock, parsed);
}

class SdkSourceAccessCoordinator implements SourceAccessCoordinator {
  private readonly lastAdmittedAt = new Map<string, number>();
  private readonly admissionRecoveryByGroup = new Map<
    string,
    SourceAccessAdmissionRecovery
  >();
  private readonly cooldownByGroup = new Map<string, SourceAccessCooldown>();
  private readonly groups = new Map<string, CoordinatorGroupState>();
  private readonly leases = new Map<string, CoordinatorLease>();
  private readonly closedOwners = new Set<string>();
  private readonly ownerTasks = new Map<string, Set<Promise<void>>>();
  private persistTail: Promise<void> = Promise.resolve();
  private readonly store: SourceAccessPersistentStore;
  private readonly clock: SourceAccessClock;
  private unavailable = false;

  constructor(
    store: SourceAccessPersistentStore,
    clock: SourceAccessClock,
    saved: SourceAccessPersistentState,
  ) {
    this.store = store;
    this.clock = clock;
    for (const [groupId, timestamp] of Object.entries(saved.lastAdmittedAt))
      this.lastAdmittedAt.set(groupId, timestamp);
    for (const [groupId, recovery] of Object.entries(
      saved.admissionRecoveryByGroup ?? {},
    ))
      this.admissionRecoveryByGroup.set(groupId, recovery);
    for (const [groupId, cooldown] of Object.entries(
      saved.cooldownByGroup ?? {},
    ))
      this.cooldownByGroup.set(groupId, cooldown);
  }

  acquire(
    ownerId: string,
    request: SourceAccessAcquireInput,
    rawDeclarations: SourceAccessConfig,
    signal: AbortSignal,
  ): Promise<SourceAccessLease> {
    if (this.unavailable)
      return Promise.reject(new SourceAccessStateUnavailableError());
    if (this.closedOwners.has(ownerId))
      return Promise.reject(new DOMException("Worker exited", "AbortError"));
    const declarations = sourceAccessConfigSchema.parse(rawDeclarations);
    const group = declarations.groups[request.groupId];
    if (
      group === undefined ||
      !group.sources.includes(request.source) ||
      group.minimumIntervalMs !== request.minimumIntervalMs ||
      group.maxConcurrency !== request.maxConcurrency ||
      !validSourceAccessOrigin(request.origin) ||
      (request.notBeforeEpochMs !== undefined &&
        (!Number.isSafeInteger(request.notBeforeEpochMs) ||
          request.notBeforeEpochMs < 0)) ||
      (request.deadlineEpochMs !== undefined &&
        (!Number.isSafeInteger(request.deadlineEpochMs) ||
          request.deadlineEpochMs < 0))
    )
      return Promise.reject(
        new Error(
          "The worker request does not match the source admission policy for this run.",
        ),
      );
    if (signal.aborted)
      return Promise.reject(
        signal.reason ?? new DOMException("Canceled", "AbortError"),
      );

    const state = this.groupState(request.groupId);
    return new Promise((resolve, reject) => {
      const waiter: CoordinatorWaiter = {
        ownerId,
        request,
        group,
        signal,
        queuedAt: this.clock.monotonicNow(),
        resolve,
        reject,
      };
      waiter.abort = () => {
        const index = state.queue.indexOf(waiter);
        if (index !== -1) state.queue.splice(index, 1);
        signal.removeEventListener("abort", waiter.abort!);
        reject(signal.reason ?? new DOMException("Canceled", "AbortError"));
        this.schedulePump(request.groupId, state);
      };
      state.queue.push(waiter);
      signal.addEventListener("abort", waiter.abort, { once: true });
      this.schedulePump(request.groupId, state);
    });
  }

  async observeResponse(
    _ownerId: string,
    request: SourceAccessAcquireInput,
    rawDeclarations: SourceAccessConfig,
    response: SourceAccessResponse,
  ): Promise<SourceAccessResponseObservation> {
    if (this.unavailable) throw new SourceAccessStateUnavailableError();
    const declarations = sourceAccessConfigSchema.parse(rawDeclarations);
    const group = declarations.groups[request.groupId];
    if (
      group === undefined ||
      !group.sources.includes(request.source) ||
      group.minimumIntervalMs !== request.minimumIntervalMs ||
      group.maxConcurrency !== request.maxConcurrency ||
      !validSourceAccessOrigin(request.origin)
    )
      throw new Error(
        "The worker response does not match the source admission policy for this run.",
      );
    if (
      !Number.isSafeInteger(response.status) ||
      response.status < 100 ||
      response.status > 599 ||
      (response.retryAfter !== undefined &&
        typeof response.retryAfter !== "string")
    )
      throw new Error("The source response cooldown observation is invalid.");

    if (response.status !== 429 && response.status !== 503)
      throw new Error(
        "Only HTTP 429 and 503 responses can set a source cooldown.",
      );
    const status = response.status;
    const observedAtEpochMs = Math.floor(this.clock.epochNow());
    if (!Number.isSafeInteger(observedAtEpochMs) || observedAtEpochMs < 0)
      throw new Error(
        "The source admission clock returned an invalid epoch time.",
      );
    if (response.retryAfter !== undefined && response.retryAfter.length > 256)
      return { status: response.status, observedAtEpochMs, outcome: "invalid" };
    if (response.retryAfter === undefined || response.retryAfter.trim() === "")
      return { status: response.status, observedAtEpochMs, outcome: "missing" };

    const retryAfter = response.retryAfter.trim();
    const requestedUntil = parseRetryAfter(retryAfter, observedAtEpochMs);
    if (requestedUntil === undefined)
      return { status: response.status, observedAtEpochMs, outcome: "invalid" };
    if (requestedUntil < observedAtEpochMs)
      return { status: response.status, observedAtEpochMs, outcome: "past" };

    const previous = this.cooldownByGroup.get(request.groupId);
    const cooldownUntilEpochMs = Math.max(
      requestedUntil,
      previous?.notBeforeEpochMs ?? 0,
    );
    if (cooldownUntilEpochMs !== previous?.notBeforeEpochMs) {
      await this.persistMutation(
        () =>
          this.cooldownByGroup.set(request.groupId, {
            notBeforeEpochMs: cooldownUntilEpochMs,
            status,
            observedAtEpochMs,
            retryAfter,
          }),
        () => {
          if (previous === undefined)
            this.cooldownByGroup.delete(request.groupId);
          else this.cooldownByGroup.set(request.groupId, previous);
        },
      );
    }
    return {
      status: response.status,
      observedAtEpochMs,
      outcome: "cooled",
      cooldownUntilEpochMs,
    };
  }

  snapshot(): SourceAccessCoordinatorSnapshot {
    return {
      status: this.unavailable ? "unavailable" : "available",
      lastAdmittedAt: Object.fromEntries(this.lastAdmittedAt),
      cooldownByGroup: Object.fromEntries(this.cooldownByGroup),
    };
  }

  async release(ownerId: string, leaseId: string): Promise<void> {
    const lease = this.leases.get(leaseId);
    if (lease === undefined || lease.ownerId !== ownerId)
      throw new Error(
        "The worker cannot release a source access permit it does not own.",
      );
    await this.releaseLease(leaseId, lease);
  }

  async closeOwner(ownerId: string): Promise<void> {
    this.closedOwners.add(ownerId);
    for (const [groupId, state] of this.groups) {
      for (let index = state.queue.length - 1; index >= 0; index--) {
        const waiter = state.queue[index]!;
        if (waiter.ownerId !== ownerId) continue;
        this.removeWaiter(state, waiter);
        waiter.reject(new DOMException("Worker exited", "AbortError"));
      }
      if (state.queue.length > 0 || !state.pumping)
        this.schedulePump(groupId, state);
    }

    const tasks = [...(this.ownerTasks.get(ownerId) ?? [])];
    await Promise.allSettled(tasks);

    const releaseResults = await Promise.allSettled(
      [...this.leases.entries()]
        .filter(([, lease]) => lease.ownerId === ownerId)
        .map(([leaseId, lease]) => this.releaseLease(leaseId, lease)),
    );
    const failure = releaseResults.find(
      (result): result is PromiseRejectedResult => result.status === "rejected",
    );
    if (failure !== undefined) throw failure.reason;
  }

  private groupState(groupId: string): CoordinatorGroupState {
    let state = this.groups.get(groupId);
    if (state === undefined) {
      state = {
        queue: [],
        leases: new Set(),
        lastAdmittedAt: this.lastAdmittedAt.get(groupId) ?? 0,
        timer: undefined,
        pumping: false,
      };
      this.groups.set(groupId, state);
    }
    return state;
  }

  private effectiveLastAdmittedAt(groupId: string): number {
    const recovery = this.admissionRecoveryByGroup.get(groupId);
    return Math.max(
      this.lastAdmittedAt.get(groupId) ?? 0,
      recovery?.phase === "recovered" ? recovery.upperBoundEpochMs : 0,
    );
  }

  private removeWaiter(
    state: CoordinatorGroupState,
    waiter: CoordinatorWaiter,
  ): void {
    const index = state.queue.indexOf(waiter);
    if (index !== -1) state.queue.splice(index, 1);
    if (waiter.abort !== undefined)
      waiter.signal.removeEventListener("abort", waiter.abort);
  }

  private schedulePump(groupId: string, state: CoordinatorGroupState): void {
    if (state.pumping) return;
    if (this.unavailable) {
      if (state.timer !== undefined) this.clock.clearTimer(state.timer);
      state.timer = undefined;
      while (state.queue.length > 0) {
        const waiter = state.queue[0]!;
        this.removeWaiter(state, waiter);
        waiter.reject(new SourceAccessStateUnavailableError());
      }
      return;
    }
    if (state.queue.length === 0) {
      if (state.timer !== undefined) this.clock.clearTimer(state.timer);
      state.timer = undefined;
      return;
    }
    if (state.timer !== undefined) this.clock.clearTimer(state.timer);
    const waiter = state.queue[0]!;
    const cooldown = this.cooldownByGroup.get(groupId);
    const nextAt = Math.max(
      this.effectiveLastAdmittedAt(groupId) + waiter.group.minimumIntervalMs,
      waiter.request.notBeforeEpochMs ?? 0,
      cooldown?.notBeforeEpochMs ?? 0,
    );
    const now = this.clock.epochNow();
    if (
      waiter.request.deadlineEpochMs !== undefined &&
      nextAt > waiter.request.deadlineEpochMs
    ) {
      this.removeWaiter(state, waiter);
      waiter.reject(this.deadlineError(nextAt, cooldown, "pacing_interval"));
      this.schedulePump(groupId, state);
      return;
    }
    if (state.leases.size >= waiter.group.maxConcurrency) {
      if (waiter.request.deadlineEpochMs !== undefined) {
        const untilDeadline = waiter.request.deadlineEpochMs - now + 1;
        if (untilDeadline <= 0) {
          this.removeWaiter(state, waiter);
          waiter.reject(
            new SourceAccessDeadlineExceededError({
              waitReason: "concurrency",
            }),
          );
          this.schedulePump(groupId, state);
          return;
        }
        state.timer = this.clock.setTimer(() => {
          state.timer = undefined;
          this.schedulePump(groupId, state);
        }, untilDeadline);
      }
      return;
    }
    const waitMs = Math.max(0, nextAt - now);
    if (waitMs > 0) {
      state.timer = this.clock.setTimer(() => {
        state.timer = undefined;
        this.schedulePump(groupId, state);
      }, waitMs);
      return;
    }
    state.pumping = true;
    const task = this.grantNext(groupId, state);
    this.trackOwnerTask(waiter.ownerId, task);
  }

  private async grantNext(
    groupId: string,
    state: CoordinatorGroupState,
  ): Promise<void> {
    try {
      const waiter = state.queue[0];
      if (waiter === undefined) return;
      if (this.unavailable) {
        this.removeWaiter(state, waiter);
        waiter.reject(new SourceAccessStateUnavailableError());
        return;
      }
      if (waiter.signal.aborted || this.closedOwners.has(waiter.ownerId)) {
        this.removeWaiter(state, waiter);
        waiter.reject(
          waiter.signal.reason ??
            new DOMException("Worker exited", "AbortError"),
        );
        return;
      }
      const previousRecovery = this.admissionRecoveryByGroup.get(groupId);
      try {
        await this.persistMutation(
          () =>
            this.admissionRecoveryByGroup.set(groupId, { phase: "pending" }),
          () => this.restoreRecovery(groupId, previousRecovery),
        );
      } catch (error) {
        this.removeWaiter(state, waiter);
        waiter.reject(error);
        return;
      }

      if (this.unavailable) {
        this.removeWaiter(state, waiter);
        waiter.reject(new SourceAccessStateUnavailableError());
        return;
      }
      const stillQueued = state.queue.includes(waiter);
      if (
        !stillQueued ||
        waiter.signal.aborted ||
        this.closedOwners.has(waiter.ownerId)
      ) {
        await this.restorePreparedAdmission(groupId, previousRecovery);
        if (stillQueued) this.removeWaiter(state, waiter);
        waiter.reject(
          waiter.signal.reason ??
            new DOMException("Worker exited", "AbortError"),
        );
        return;
      }

      const timestamp = Math.floor(this.clock.epochNow());
      if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
        await this.restorePreparedAdmission(groupId, previousRecovery);
        this.removeWaiter(state, waiter);
        waiter.reject(
          new Error(
            "The source admission clock returned an invalid epoch time.",
          ),
        );
        return;
      }
      const cooldown = this.cooldownByGroup.get(groupId);
      const requiredAt = Math.max(
        this.effectiveLastAdmittedAt(groupId) + waiter.group.minimumIntervalMs,
        waiter.request.notBeforeEpochMs ?? 0,
        cooldown?.notBeforeEpochMs ?? 0,
      );
      if (
        waiter.request.deadlineEpochMs !== undefined &&
        Math.max(requiredAt, timestamp) > waiter.request.deadlineEpochMs
      ) {
        await this.restorePreparedAdmission(groupId, previousRecovery);
        this.removeWaiter(state, waiter);
        waiter.reject(
          this.deadlineError(requiredAt, cooldown, "pacing_interval"),
        );
        return;
      }
      if (timestamp < requiredAt) {
        await this.restorePreparedAdmission(groupId, previousRecovery);
        return;
      }

      this.removeWaiter(state, waiter);
      const leaseId = randomUUID();
      state.leases.add(leaseId);
      state.lastAdmittedAt = timestamp;
      const previousLastAdmittedAt = this.lastAdmittedAt.get(groupId);
      const acknowledgement = this.persistMutation(
        () => {
          this.lastAdmittedAt.set(groupId, timestamp);
          this.admissionRecoveryByGroup.delete(groupId);
        },
        () => {
          this.restoreLastAdmittedAt(groupId, previousLastAdmittedAt);
          this.admissionRecoveryByGroup.set(groupId, { phase: "pending" });
        },
      );
      void acknowledgement.catch(() => undefined);
      this.leases.set(leaseId, {
        ownerId: waiter.ownerId,
        groupId,
        acknowledgement,
      });
      waiter.resolve({
        leaseId,
        waitedMs: Math.max(
          0,
          Math.ceil(this.clock.monotonicNow() - waiter.queuedAt),
        ),
      });
      await acknowledgement.catch(() => undefined);
    } finally {
      state.pumping = false;
      this.schedulePump(groupId, state);
    }
  }

  private deadlineError(
    requiredAt: number,
    cooldown: SourceAccessCooldown | undefined,
    fallbackWaitReason: SourceAccessDeadlineWaitReason,
  ): SourceAccessDeadlineExceededError {
    if (cooldown !== undefined && cooldown.notBeforeEpochMs >= requiredAt) {
      return new SourceAccessDeadlineExceededError({
        waitReason: "source_cooldown",
        notBeforeEpochMs: cooldown.notBeforeEpochMs,
        cooldownStatus: cooldown.status,
        retryAfter: cooldown.retryAfter,
      });
    }
    return new SourceAccessDeadlineExceededError({
      waitReason: fallbackWaitReason,
      notBeforeEpochMs: requiredAt,
    });
  }

  private trackOwnerTask(ownerId: string, task: Promise<void>): void {
    let tasks = this.ownerTasks.get(ownerId);
    if (tasks === undefined) {
      tasks = new Set();
      this.ownerTasks.set(ownerId, tasks);
    }
    tasks.add(task);
    const remove = () => {
      tasks.delete(task);
      if (tasks.size === 0) this.ownerTasks.delete(ownerId);
    };
    void task.then(remove, remove);
  }

  private async restorePreparedAdmission(
    groupId: string,
    previous: SourceAccessAdmissionRecovery | undefined,
  ): Promise<void> {
    await this.persistMutation(
      () => this.restoreRecovery(groupId, previous),
      () => this.admissionRecoveryByGroup.set(groupId, { phase: "pending" }),
    );
  }

  private restoreRecovery(
    groupId: string,
    previous: SourceAccessAdmissionRecovery | undefined,
  ): void {
    if (previous === undefined) this.admissionRecoveryByGroup.delete(groupId);
    else this.admissionRecoveryByGroup.set(groupId, previous);
  }

  private restoreLastAdmittedAt(
    groupId: string,
    previous: number | undefined,
  ): void {
    if (previous === undefined) this.lastAdmittedAt.delete(groupId);
    else this.lastAdmittedAt.set(groupId, previous);
  }

  private async releaseLease(
    leaseId: string,
    lease: CoordinatorLease,
  ): Promise<void> {
    if (lease.releasePromise !== undefined) return await lease.releasePromise;
    lease.releasePromise = (async () => {
      let acknowledgementError: unknown;
      try {
        await lease.acknowledgement;
      } catch (error) {
        acknowledgementError = error;
      } finally {
        const state = this.groups.get(lease.groupId);
        state?.leases.delete(leaseId);
        this.leases.delete(leaseId);
        if (state !== undefined) this.schedulePump(lease.groupId, state);
      }
      if (acknowledgementError !== undefined) throw acknowledgementError;
    })();
    return await lease.releasePromise;
  }

  private async persistMutation(
    apply: () => void,
    rollback: () => void,
  ): Promise<void> {
    const prior = this.persistTail;
    let release!: () => void;
    this.persistTail = new Promise<void>((resolve) => {
      release = resolve;
    });
    await prior;
    let applied = false;
    try {
      if (this.unavailable) throw new SourceAccessStateUnavailableError();
      apply();
      applied = true;
      await this.store.save({
        version: 1,
        lastAdmittedAt: Object.fromEntries(this.lastAdmittedAt),
        ...(this.admissionRecoveryByGroup.size === 0
          ? {}
          : {
              admissionRecoveryByGroup: Object.fromEntries(
                this.admissionRecoveryByGroup,
              ),
            }),
        cooldownByGroup: Object.fromEntries(this.cooldownByGroup),
      });
    } catch (error) {
      if (applied) rollback();
      const stateUnavailable = hasErrorCode(
        error,
        "source_access_state_unavailable",
      );
      const failure = stateUnavailable
        ? error
        : new SourceAccessPersistentStoreError(error);
      if (!stateUnavailable) this.latchUnavailable();
      throw failure;
    } finally {
      release();
    }
  }

  private latchUnavailable(): void {
    this.unavailable = true;
    for (const [groupId, state] of this.groups) {
      if (state.timer !== undefined) this.clock.clearTimer(state.timer);
      state.timer = undefined;
      if (!state.pumping) this.schedulePump(groupId, state);
    }
  }
}

function parseRetryAfter(
  value: string,
  nowEpochMs: number,
): number | undefined {
  if (/^[0-9]+$/u.test(value)) {
    const delayMs = Number(value) * 1_000;
    const result = nowEpochMs + delayMs;
    return Number.isSafeInteger(delayMs) && Number.isSafeInteger(result)
      ? result
      : undefined;
  }

  const parsed = Date.parse(value);
  if (!Number.isFinite(parsed) || parsed < 0) return undefined;
  const isHttpDate =
    /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) \d{4} \d{2}:\d{2}:\d{2} GMT$/u.test(
      value,
    ) ||
    /^(?:Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), \d{2}-(?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec)-\d{2} \d{2}:\d{2}:\d{2} GMT$/u.test(
      value,
    ) ||
    /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) (?:Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) {1,2}\d{1,2} \d{2}:\d{2}:\d{2} \d{4}$/u.test(
      value,
    );
  return isHttpDate && Number.isSafeInteger(parsed) ? parsed : undefined;
}

function validSourceAccessOrigin(origin: string): boolean {
  try {
    const url = new URL(origin);
    return (
      url.origin === origin &&
      (url.protocol === "http:" || url.protocol === "https:")
    );
  } catch {
    return false;
  }
}

function hasErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  );
}

/** Reads the discoverable source admission policy from the bin definition's native configuration, if declared. */
export function sourceAccessConfigFromBinConfig(
  config: unknown,
): SourceAccessConfig | undefined {
  if (
    typeof config !== "object" ||
    config === null ||
    !("sourceAccess" in config)
  )
    return undefined;
  const value = config.sourceAccess;
  return value === undefined
    ? undefined
    : sourceAccessConfigSchema.parse(value);
}

/** Resolves the configured `sourceAccess` group ID matching `source`, preferring `preferredGroupIds`. */
export function resolveSourceAccessGroupId(
  config: unknown,
  source: SourceAccessKind,
  preferredGroupIds: readonly string[] = [],
): string | undefined {
  const accessConfig = sourceAccessConfigFromBinConfig(config);
  const groups = accessConfig?.groups;
  if (groups === undefined) return undefined;
  for (const preferred of preferredGroupIds) {
    if (groups[preferred]?.sources.includes(source)) {
      return preferred;
    }
  }
  for (const [groupId, group] of Object.entries(groups)) {
    if (group.sources.includes(source)) {
      return groupId;
    }
  }
  return undefined;
}

export type SourceAccessClient = {
  withAdmission<T>(
    request: SourceAccessRequest,
    operation: () => Promise<T>,
    options?: SourceAccessAdmissionOptions,
  ): Promise<T>;
  observeResponse(
    request: SourceAccessRequest,
    response: SourceAccessResponse,
  ): Promise<SourceAccessResponseObservation>;
  snapshot(): SourceAccessSnapshot;
};

/** Runs an active request under its source group's admission policy and records admission statistics. */
export function createSourceAccessClient(input: {
  readonly runId: string;
  readonly signal: AbortSignal;
  readonly declarations: SourceAccessConfig;
  readonly transport: SourceAccessTransport;
}): SourceAccessClient {
  const groups = input.declarations.groups;

  let admittedAttempts = 0;
  let waitedMs = 0;
  const bySource: Record<SourceAccessKind, number> = { site: 0, media: 0 };

  return {
    async withAdmission<T>(
      request: SourceAccessRequest,
      operation: () => Promise<T>,
      options?: SourceAccessAdmissionOptions,
    ): Promise<T> {
      const group = groups[request.groupId];
      if (group === undefined || !group.sources.includes(request.source))
        throw new Error(
          "The source admission group or access type for this active request is not declared.",
        );
      if (
        request.notBeforeEpochMs !== undefined &&
        (!Number.isSafeInteger(request.notBeforeEpochMs) ||
          request.notBeforeEpochMs < 0)
      )
        throw new Error(
          "The earliest source admission time must be a nonnegative safe integer timestamp in milliseconds.",
        );
      const deadlineEpochMs = options?.deadlineEpochMs;
      if (
        deadlineEpochMs !== undefined &&
        (!Number.isSafeInteger(deadlineEpochMs) || deadlineEpochMs < 0)
      )
        throw new Error(
          "The source admission deadline must be a nonnegative safe integer timestamp in milliseconds.",
        );
      let origin: string;
      try {
        const parsedOrigin = new URL(request.origin);
        if (
          (parsedOrigin.protocol !== "http:" &&
            parsedOrigin.protocol !== "https:") ||
          parsedOrigin.origin !== request.origin
        )
          throw new Error("invalid origin");
        origin = parsedOrigin.origin;
      } catch {
        throw new Error(
          "Source admission requires an HTTP or HTTPS origin with no path.",
        );
      }

      const effectiveSignal =
        options?.signal === undefined
          ? input.signal
          : AbortSignal.any([input.signal, options.signal]);
      const lease = await input.transport.acquire(
        {
          runId: input.runId,
          groupId: request.groupId,
          source: request.source,
          origin,
          minimumIntervalMs: group.minimumIntervalMs,
          maxConcurrency: group.maxConcurrency,
          ...(request.notBeforeEpochMs === undefined
            ? {}
            : { notBeforeEpochMs: request.notBeforeEpochMs }),
          ...(deadlineEpochMs === undefined ? {} : { deadlineEpochMs }),
        },
        effectiveSignal,
      );
      if (effectiveSignal.aborted) {
        await input.transport.release(lease.leaseId).catch(() => undefined);
        throw (
          effectiveSignal.reason ?? new DOMException("Canceled", "AbortError")
        );
      }
      admittedAttempts++;
      waitedMs += lease.waitedMs;
      bySource[request.source]++;

      let result: T | undefined;
      let operationFailed = false;
      let operationFailure: unknown;
      try {
        result = await operation();
      } catch (error) {
        operationFailed = true;
        operationFailure = error;
      }

      let releaseFailed = false;
      let releaseFailure: unknown;
      try {
        await input.transport.release(lease.leaseId);
      } catch (error) {
        releaseFailed = true;
        releaseFailure = error;
      }
      if (operationFailed) throw operationFailure;
      if (releaseFailed) throw releaseFailure;
      return result as T;
    },
    async observeResponse(request, response) {
      const group = groups[request.groupId];
      if (group === undefined || !group.sources.includes(request.source))
        throw new Error(
          "The source admission group or access type for this response is not declared.",
        );
      const origin = new URL(request.origin);
      if (
        (origin.protocol !== "http:" && origin.protocol !== "https:") ||
        origin.origin !== request.origin
      )
        throw new Error(
          "A source response requires an HTTP or HTTPS origin with no path.",
        );
      if (response.status !== 429 && response.status !== 503)
        throw new Error(
          "Only HTTP 429 and 503 responses can set a source cooldown.",
        );
      return await input.transport.observeResponse(
        {
          runId: input.runId,
          groupId: request.groupId,
          source: request.source,
          origin: origin.origin,
          minimumIntervalMs: group.minimumIntervalMs,
          maxConcurrency: group.maxConcurrency,
        },
        response,
      );
    },
    snapshot() {
      return {
        admittedAttempts,
        waitedMs,
        bySource: { ...bySource },
      };
    },
  };
}
