import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import {
  jsonObjectSchema,
  scheduleCreateInputSchema,
  scheduleLastErrorSchema,
  scheduleLastSkipSchema,
  scheduleSchema,
  scheduleUpdateInputSchema,
  type Schedule,
  type ScheduleApiError,
  type ScheduleOperation,
  type ScheduleOperations,
} from "@binny/contracts";
import {
  binConfigurations,
  manualRuns,
  schedules,
  type Database,
  type ReservedDatabaseConnection,
  type Transaction,
} from "@binny/db";
import { CronExpressionParser } from "cron-parser";
import { and, asc, desc, eq, inArray, isNull, lte, or, sql } from "drizzle-orm";

import { createQueuedRunInTransaction } from "./manual-run.ts";
import {
  actionInputSnapshotStillCurrent,
  checkActionPreflightPreconditions,
  preflightActionInput,
} from "./runtime-action-validation.ts";
import type { RuntimeContainerCoordinator } from "./runtime-container.ts";

type ScheduleStore = ScheduleOperations & {
  readonly processDueSchedules: () => Promise<void>;
  readonly skipOverdueSchedules: () => Promise<void>;
};

export type ScheduleDispatcher = {
  readonly close: () => Promise<void>;
  readonly ensureActiveSession: () => Promise<void>;
};

const scheduleAdvisoryNamespace = 0x4249_4e59;
const scheduleBootstrapLockKey = 1;
const scheduleLifecycleLockKey = 2;

type DueResult =
  | { readonly ok: true; readonly value: Date }
  | { readonly ok: false; readonly error: ScheduleApiError };

function failure<T>(
  status: 400 | 404 | 409,
  code: ScheduleApiError["code"],
  message: string,
  path?: readonly (string | number)[],
): ScheduleOperation<T> {
  return {
    ok: false,
    status,
    error: {
      code,
      message,
      ...(path === undefined ? {} : { path: [...path] }),
    },
  };
}

function pathParts(path: readonly PropertyKey[]): (string | number)[] {
  return path.map((part) => (typeof part === "symbol" ? String(part) : part));
}

type ZodIssueLike = {
  readonly message: string;
  readonly path: readonly PropertyKey[];
};

function inputFailure<T>(error: { readonly issues: readonly ZodIssueLike[] }) {
  const issue = error.issues[0];
  const path = issue === undefined ? undefined : pathParts(issue.path);
  return failure<T>(
    400,
    "invalid_input",
    issue?.message ?? "The schedule request has an invalid format.",
    path,
  );
}

function computeNextDue(
  expression: string,
  timeZone: string,
  scheduleId: string,
  after: Date,
): DueResult {
  try {
    const formatter = new Intl.DateTimeFormat("en-US", { timeZone });
    formatter.format(after);
  } catch {
    return {
      ok: false,
      error: {
        code: "invalid_time_zone",
        message: "The time zone must be a valid IANA time zone name.",
        path: ["timeZone"],
      },
    };
  }

  try {
    // Use a stable seed for H fields. Let cron-parser handle skipped and repeated times at DST transitions.
    const iterator = CronExpressionParser.parse(expression, {
      currentDate: after,
      hashSeed: scheduleId,
      strict: true,
      tz: timeZone,
    });
    return { ok: true, value: iterator.next().toDate() };
  } catch {
    return {
      ok: false,
      error: {
        code: "invalid_schedule_expression",
        message:
          "Use a strict cron-parser expression. Specify at most one of day of month and day of week.",
        path: ["expression"],
      },
    };
  }
}

async function latestScheduleRunIds(
  database: Database | Transaction,
  binId: string,
  scheduleIds: readonly string[],
): Promise<ReadonlyMap<string, string>> {
  if (scheduleIds.length === 0) return new Map();
  const rows = await database
    .select({
      scheduleId: manualRuns.scheduleId,
      runId: manualRuns.runId,
    })
    .from(manualRuns)
    .where(
      and(
        eq(manualRuns.binId, binId),
        inArray(manualRuns.scheduleId, scheduleIds),
      ),
    )
    .orderBy(
      asc(manualRuns.scheduleId),
      desc(manualRuns.createdAt),
      desc(manualRuns.runId),
    );
  const latest = new Map<string, string>();
  for (const row of rows) {
    if (row.scheduleId !== null && !latest.has(row.scheduleId)) {
      latest.set(row.scheduleId, row.runId);
    }
  }
  return latest;
}

async function hasActiveOrUnconfirmedScheduleRun(
  transaction: Transaction,
  binId: string,
  scheduleId: string,
): Promise<boolean> {
  const rows = await transaction
    .select({ runId: manualRuns.runId })
    .from(manualRuns)
    .where(
      and(
        eq(manualRuns.binId, binId),
        eq(manualRuns.scheduleId, scheduleId),
        or(
          inArray(manualRuns.status, ["queued", "executing", "cancelling"]),
          and(
            eq(manualRuns.status, "failed"),
            isNull(manualRuns.stopConfirmedAt),
            sql`${manualRuns.failure}->>'code' = ${"runtime_interrupted"}`,
          ),
        ),
      ),
    )
    .for("update")
    .limit(1);
  return rows.length > 0;
}

function toSchedule(
  row: typeof schedules.$inferSelect,
  lastRunId?: string,
): Schedule {
  return scheduleSchema.parse({
    scheduleId: row.scheduleId,
    binId: row.binId,
    expression: row.expression,
    timeZone: row.timeZone,
    action: row.action,
    params: row.params,
    overlapPolicy: row.overlapPolicy,
    enabled: row.enabled,
    nextDueAt: row.nextDueAt.toISOString(),
    ...(lastRunId === undefined ? {} : { lastRunId }),
    ...(row.lastSkip === null
      ? {}
      : { lastSkip: scheduleLastSkipSchema.parse(row.lastSkip) }),
    ...(row.lastError === null
      ? {}
      : { lastError: scheduleLastErrorSchema.parse(row.lastError) }),
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

function readBinForRun(transaction: Transaction, binId: string) {
  return transaction
    .select({
      id: binConfigurations.id,
      sourceAdapter: binConfigurations.sourceAdapter,
      identityId: binConfigurations.identityId,
      config: binConfigurations.config,
      configNativeValid: binConfigurations.configNativeValid,
      status: binConfigurations.status,
    })
    .from(binConfigurations)
    .where(eq(binConfigurations.id, binId))
    .for("update");
}

async function unlockScheduleAdvisoryLock(
  session: ReservedDatabaseConnection,
  lockKey: number,
  shared: boolean,
): Promise<void> {
  const { rows } = await session.database.execute<{
    readonly unlocked: boolean;
  }>(
    shared
      ? sql`select pg_advisory_unlock_shared(${scheduleAdvisoryNamespace}, ${lockKey}) as unlocked`
      : sql`select pg_advisory_unlock(${scheduleAdvisoryNamespace}, ${lockKey}) as unlocked`,
  );
  if (rows[0]?.unlocked !== true)
    throw new Error(
      "The scheduler session did not hold the expected PostgreSQL advisory lock.",
    );
}

type ScheduleSessionMarker = {
  readonly pid: number;
  readonly backendStart: string;
};

async function readScheduleSessionMarker(
  session: ReservedDatabaseConnection,
): Promise<ScheduleSessionMarker> {
  const { rows } = await session.database.execute<{
    readonly pid: number;
    readonly backendStart: string;
  }>(
    // Keep the microsecond precision of backend_start when comparing identities.
    sql`select pid, backend_start::text as "backendStart" from pg_stat_activity where pid = pg_backend_pid()`,
  );
  const marker = rows[0];
  if (marker === undefined)
    throw new Error("Could not identify the PostgreSQL scheduler session.");
  return marker;
}

async function hasSharedScheduleSessionMarker(
  database: Database,
  marker: ScheduleSessionMarker,
): Promise<boolean> {
  // Use the pool because a PostgreSQL restart may have closed the reserved session.
  const { rows } = await database.execute<{ readonly active: boolean }>(
    sql`select exists (
      select 1
      from pg_stat_activity as activity
      join pg_locks as locks on locks.pid = activity.pid
      where activity.pid = ${marker.pid}
        and activity.backend_start = ${marker.backendStart}::timestamptz
        and locks.locktype = 'advisory'
        and locks.classid = ${scheduleAdvisoryNamespace}::oid
        and locks.objid = ${scheduleLifecycleLockKey}::oid
        and locks.objsubid = 2
        and locks.mode = 'ShareLock'
        and locks.granted
    ) as active`,
  );
  return rows[0]?.active === true;
}

/** Reserve a PostgreSQL advisory lock so other dispatchers can detect this active scheduler. */
export async function startScheduleDispatcher(
  schedulesStore: Pick<ScheduleStore, "skipOverdueSchedules">,
  database: Database,
  reserveSession: () => Promise<ReservedDatabaseConnection>,
): Promise<ScheduleDispatcher> {
  const session = await reserveSession();
  let active:
    | {
        readonly session: ReservedDatabaseConnection;
        readonly marker: ScheduleSessionMarker;
      }
    | undefined;
  let closed = false;

  try {
    await session.database.execute(
      sql`select pg_advisory_lock(${scheduleAdvisoryNamespace}, ${scheduleBootstrapLockKey})`,
    );
    const { rows } = await session.database.execute<{
      readonly acquired: boolean;
    }>(
      sql`select pg_try_advisory_lock(${scheduleAdvisoryNamespace}, ${scheduleLifecycleLockKey}) as acquired`,
    );
    const hasExclusiveLifecycleLock = rows[0]?.acquired === true;

    if (hasExclusiveLifecycleLock) await schedulesStore.skipOverdueSchedules();

    await session.database.execute(
      sql`select pg_advisory_lock_shared(${scheduleAdvisoryNamespace}, ${scheduleLifecycleLockKey})`,
    );
    if (hasExclusiveLifecycleLock)
      await unlockScheduleAdvisoryLock(
        session,
        scheduleLifecycleLockKey,
        false,
      );
    active = { session, marker: await readScheduleSessionMarker(session) };
    await unlockScheduleAdvisoryLock(session, scheduleBootstrapLockKey, false);
  } catch (error) {
    session.release(true);
    throw error;
  }

  return {
    ensureActiveSession: async () => {
      if (closed) throw new Error("The scheduler is closed.");
      if (
        active !== undefined &&
        (await hasSharedScheduleSessionMarker(database, active.marker))
      )
        return;

      // This dispatcher is still polling, so reconnect without skipping due schedules.
      active?.session.release(true);
      active = undefined;
      const replacement = await reserveSession();
      try {
        await replacement.database.execute(
          sql`select pg_advisory_lock_shared(${scheduleAdvisoryNamespace}, ${scheduleLifecycleLockKey})`,
        );
        active = {
          session: replacement,
          marker: await readScheduleSessionMarker(replacement),
        };
      } catch (error) {
        replacement.release(true);
        throw error;
      }
    },
    close: async () => {
      if (closed) return;
      closed = true;
      if (active === undefined) return;
      let unlocked = false;
      try {
        await unlockScheduleAdvisoryLock(
          active.session,
          scheduleLifecycleLockKey,
          true,
        );
        unlocked = true;
      } catch {
        // Closing the backend releases its locks if the reserved session cannot run SQL.
      } finally {
        active.session.release(!unlocked);
      }
    },
  };
}

export function createScheduleStore(
  database: Database,
  options?: { readonly containerCoordinator?: RuntimeContainerCoordinator },
): ScheduleStore {
  const containerCoordinator = options?.containerCoordinator;
  return {
    async getSchedule(binId, scheduleId) {
      return await database.transaction(async (transaction) => {
        const [bin] = await transaction
          .select({ id: binConfigurations.id })
          .from(binConfigurations)
          .where(eq(binConfigurations.id, binId));
        if (bin === undefined) {
          return failure(404, "bin_not_found", "The bin was not found.", [
            "binId",
          ]);
        }
        const rows = await transaction
          .select()
          .from(schedules)
          .where(
            and(
              eq(schedules.binId, binId),
              eq(schedules.scheduleId, scheduleId),
            ),
          )
          .limit(1);
        const row = rows[0];
        if (row === undefined) {
          return failure(
            404,
            "schedule_not_found",
            "The schedule was not found.",
            ["scheduleId"],
          );
        }
        const lastRunIds = await latestScheduleRunIds(transaction, binId, [
          row.scheduleId,
        ]);
        return {
          ok: true,
          value: toSchedule(row, lastRunIds.get(row.scheduleId)),
        };
      });
    },

    async createSchedule(binId, input) {
      const checked = scheduleCreateInputSchema.safeParse(input);
      if (!checked.success) return inputFailure(checked.error);
      const scheduleId = randomUUID();
      const initialNextDue = computeNextDue(
        checked.data.expression,
        checked.data.timeZone,
        scheduleId,
        new Date(),
      );
      if (!initialNextDue.ok)
        return { ok: false, status: 400, error: initialNextDue.error };

      const executeCreate = async (): Promise<ScheduleOperation<Schedule>> => {
        const preflight = await preflightActionInput(
          database,
          binId,
          checked.data.action,
          checked.data.params,
        );
        if (!preflight.ok) return preflight;
        const nextDue = computeNextDue(
          checked.data.expression,
          checked.data.timeZone,
          scheduleId,
          new Date(),
        );
        if (!nextDue.ok)
          return { ok: false, status: 400, error: nextDue.error };

        return await database.transaction(async (transaction) => {
          const [bin] = await readBinForRun(transaction, binId);
          if (bin === undefined) {
            return failure(404, "bin_not_found", "The bin was not found.", [
              "binId",
            ]);
          }
          if (
            !(await actionInputSnapshotStillCurrent(
              transaction,
              preflight.snapshot,
            ))
          ) {
            return failure(
              409,
              "action_input_changed",
              "Persistent configuration or runtime changed during native schedule parameter validation; schedule was not saved.",
              ["params"],
            );
          }
          const [row] = await transaction
            .insert(schedules)
            .values({
              scheduleId,
              binId,
              expression: checked.data.expression,
              timeZone: checked.data.timeZone,
              action: checked.data.action,
              params: checked.data.params,
              overlapPolicy: checked.data.overlapPolicy,
              enabled: checked.data.enabled ?? true,
              nextDueAt: nextDue.value,
            })
            .returning();
          if (row === undefined)
            throw new Error("Schedule creation returned no record.");
          return { ok: true, value: toSchedule(row) };
        });
      };

      if (containerCoordinator !== undefined) {
        const preconditionFailure = await checkActionPreflightPreconditions(
          database,
          binId,
        );
        if (preconditionFailure !== undefined) return preconditionFailure;
        const wake = await containerCoordinator.ensureAwakeAndRun(
          binId,
          executeCreate,
        );
        if (!wake.ok) {
          return failure(
            409,
            "runtime_action_validation_unavailable",
            wake.message,
            ["params"],
          );
        }
        return wake.value;
      }

      return await executeCreate();
    },

    async updateSchedule(binId, scheduleId, input) {
      const checked = scheduleUpdateInputSchema.safeParse(input);
      if (!checked.success) return inputFailure(checked.error);
      const initial = await database.transaction(async (transaction) => {
        const [bin] = await readBinForRun(transaction, binId);
        if (bin === undefined) return { error: "bin_not_found" as const };
        const [current] = await transaction
          .select()
          .from(schedules)
          .where(
            and(
              eq(schedules.binId, binId),
              eq(schedules.scheduleId, scheduleId),
            ),
          )
          .limit(1);
        return current === undefined
          ? { error: "schedule_not_found" as const }
          : { current };
      });
      if ("error" in initial) {
        return initial.error === "bin_not_found"
          ? failure(404, "bin_not_found", "The bin was not found.", ["binId"])
          : failure(404, "schedule_not_found", "The schedule was not found.", [
              "scheduleId",
            ]);
      }

      const hasInputChange =
        checked.data.action !== undefined || checked.data.params !== undefined;
      const initialUpdated = {
        expression: checked.data.expression ?? initial.current.expression,
        timeZone: checked.data.timeZone ?? initial.current.timeZone,
        action: checked.data.action ?? initial.current.action,
        params:
          checked.data.params ?? jsonObjectSchema.parse(initial.current.params),
      };
      const initialNextDue = computeNextDue(
        initialUpdated.expression,
        initialUpdated.timeZone,
        initial.current.scheduleId,
        new Date(),
      );
      if (!initialNextDue.ok)
        return { ok: false, status: 400, error: initialNextDue.error };

      const executeUpdate = async (): Promise<ScheduleOperation<Schedule>> => {
        const preflight = hasInputChange
          ? await preflightActionInput(
              database,
              binId,
              initialUpdated.action,
              initialUpdated.params,
            )
          : undefined;
        if (preflight !== undefined && !preflight.ok) return preflight;

        return await database.transaction(async (transaction) => {
          const [bin] = await readBinForRun(transaction, binId);
          if (bin === undefined) {
            return failure(404, "bin_not_found", "The bin was not found.", [
              "binId",
            ]);
          }
          const rows = await transaction
            .select()
            .from(schedules)
            .where(
              and(
                eq(schedules.binId, binId),
                eq(schedules.scheduleId, scheduleId),
              ),
            )
            .for("update")
            .limit(1);
          const current = rows[0];
          if (current === undefined) {
            return failure(
              404,
              "schedule_not_found",
              "The schedule was not found.",
              ["scheduleId"],
            );
          }
          if (
            hasInputChange &&
            (preflight === undefined ||
              current.action !== initial.current.action ||
              !isDeepStrictEqual(current.params, initial.current.params) ||
              !(await actionInputSnapshotStillCurrent(
                transaction,
                preflight.snapshot,
              )))
          ) {
            return failure(
              409,
              "action_input_changed",
              "Schedule parameters, persistent configuration, or runtime changed during native validation; schedule was not saved.",
              ["params"],
            );
          }
          const updated = {
            expression: checked.data.expression ?? current.expression,
            timeZone: checked.data.timeZone ?? current.timeZone,
            action: checked.data.action ?? current.action,
            params: checked.data.params ?? current.params,
            overlapPolicy: checked.data.overlapPolicy ?? current.overlapPolicy,
          };
          const nextDue = computeNextDue(
            updated.expression,
            updated.timeZone,
            current.scheduleId,
            new Date(),
          );
          if (!nextDue.ok)
            return { ok: false, status: 400, error: nextDue.error };
          const [row] = await transaction
            .update(schedules)
            .set({
              ...updated,
              nextDueAt: nextDue.value,
              lastError: null,
              updatedAt: sql`clock_timestamp()`,
            })
            .where(eq(schedules.scheduleId, scheduleId))
            .returning();
          if (row === undefined)
            throw new Error("The schedule update returned no record.");
          const lastRunIds = await latestScheduleRunIds(transaction, binId, [
            scheduleId,
          ]);
          return {
            ok: true,
            value: toSchedule(row, lastRunIds.get(scheduleId)),
          };
        });
      };

      if (hasInputChange && containerCoordinator !== undefined) {
        const preconditionFailure = await checkActionPreflightPreconditions(
          database,
          binId,
        );
        if (preconditionFailure !== undefined) return preconditionFailure;
        const wake = await containerCoordinator.ensureAwakeAndRun(
          binId,
          executeUpdate,
        );
        if (!wake.ok) {
          return failure(
            409,
            "runtime_action_validation_unavailable",
            wake.message,
            ["params"],
          );
        }
        return wake.value;
      }

      return await executeUpdate();
    },

    async setScheduleEnabled(binId, scheduleId, enabled) {
      return await database.transaction(async (transaction) => {
        const [bin] = await readBinForRun(transaction, binId);
        if (bin === undefined) {
          return failure(404, "bin_not_found", "The bin was not found.", [
            "binId",
          ]);
        }
        const rows = await transaction
          .select()
          .from(schedules)
          .where(
            and(
              eq(schedules.binId, binId),
              eq(schedules.scheduleId, scheduleId),
            ),
          )
          .for("update")
          .limit(1);
        const current = rows[0];
        if (current === undefined) {
          return failure(
            404,
            "schedule_not_found",
            "The schedule was not found.",
            ["scheduleId"],
          );
        }
        const nextDue = computeNextDue(
          current.expression,
          current.timeZone,
          current.scheduleId,
          new Date(),
        );
        if (!nextDue.ok)
          return { ok: false, status: 400, error: nextDue.error };
        const [row] = await transaction
          .update(schedules)
          .set({
            enabled,
            nextDueAt: nextDue.value,
            ...(enabled ? { lastError: null } : {}),
            updatedAt: sql`clock_timestamp()`,
          })
          .where(eq(schedules.scheduleId, scheduleId))
          .returning();
        if (row === undefined)
          throw new Error("The schedule status update returned no record.");
        const lastRunIds = await latestScheduleRunIds(transaction, binId, [
          scheduleId,
        ]);
        return {
          ok: true,
          value: toSchedule(row, lastRunIds.get(scheduleId)),
        };
      });
    },

    async deleteSchedule(binId, scheduleId) {
      return await database.transaction(async (transaction) => {
        const [bin] = await transaction
          .select({ id: binConfigurations.id })
          .from(binConfigurations)
          .where(eq(binConfigurations.id, binId))
          .for("update");
        if (bin === undefined) {
          return failure(404, "bin_not_found", "The bin was not found.", [
            "binId",
          ]);
        }
        const [row] = await transaction
          .delete(schedules)
          .where(
            and(
              eq(schedules.binId, binId),
              eq(schedules.scheduleId, scheduleId),
            ),
          )
          .returning({ scheduleId: schedules.scheduleId });
        if (row === undefined) {
          return failure(
            404,
            "schedule_not_found",
            "The schedule was not found.",
            ["scheduleId"],
          );
        }
        return {
          ok: true,
          value: { removed: true as const, scheduleId: row.scheduleId },
        };
      });
    },

    async skipOverdueSchedules() {
      const now = new Date();
      const dueRows = await database
        .select({ binId: schedules.binId, scheduleId: schedules.scheduleId })
        .from(schedules)
        .where(and(eq(schedules.enabled, true), lte(schedules.nextDueAt, now)))
        .orderBy(schedules.nextDueAt, schedules.binId, schedules.scheduleId);

      for (const due of dueRows) {
        await database.transaction(async (transaction) => {
          const [bin] = await readBinForRun(transaction, due.binId);
          if (bin === undefined) return;
          const rows = await transaction
            .select()
            .from(schedules)
            .where(
              and(
                eq(schedules.binId, due.binId),
                eq(schedules.scheduleId, due.scheduleId),
                eq(schedules.enabled, true),
                lte(schedules.nextDueAt, now),
              ),
            )
            .for("update")
            .limit(1);
          const current = rows[0];
          if (current === undefined) return;

          const nextDue = computeNextDue(
            current.expression,
            current.timeZone,
            current.scheduleId,
            now,
          );
          if (!nextDue.ok) {
            await transaction
              .update(schedules)
              .set({
                enabled: false,
                lastError: nextDue.error,
                updatedAt: sql`clock_timestamp()`,
              })
              .where(eq(schedules.scheduleId, current.scheduleId));
            return;
          }

          // Advance the schedule past this due time without creating a run. Keep the existing queued run.
          await transaction
            .update(schedules)
            .set({
              nextDueAt: nextDue.value,
              updatedAt: sql`clock_timestamp()`,
            })
            .where(eq(schedules.scheduleId, current.scheduleId));
        });
      }
    },

    async processDueSchedules() {
      const now = new Date();
      const dueRows = await database
        .select({ binId: schedules.binId, scheduleId: schedules.scheduleId })
        .from(schedules)
        .where(and(eq(schedules.enabled, true), lte(schedules.nextDueAt, now)))
        .orderBy(schedules.nextDueAt, schedules.binId, schedules.scheduleId);

      for (const due of dueRows) {
        let enqueuedBinId: string | undefined;
        await database.transaction(async (transaction) => {
          // Lock the bin, schedule, then run in every schedule operation to avoid deadlocking configuration changes against due-time processing.
          const [bin] = await readBinForRun(transaction, due.binId);
          if (bin === undefined) return;
          const rows = await transaction
            .select()
            .from(schedules)
            .where(
              and(
                eq(schedules.binId, due.binId),
                eq(schedules.scheduleId, due.scheduleId),
                eq(schedules.enabled, true),
                lte(schedules.nextDueAt, now),
              ),
            )
            .for("update")
            .limit(1);
          const current = rows[0];
          if (current === undefined) return;

          const nextDue = computeNextDue(
            current.expression,
            current.timeZone,
            current.scheduleId,
            now,
          );
          if (!nextDue.ok) {
            await transaction
              .update(schedules)
              .set({
                enabled: false,
                lastError: nextDue.error,
                updatedAt: sql`clock_timestamp()`,
              })
              .where(eq(schedules.scheduleId, current.scheduleId));
            return;
          }

          if (
            current.overlapPolicy === "skip" &&
            (await hasActiveOrUnconfirmedScheduleRun(
              transaction,
              current.binId,
              current.scheduleId,
            ))
          ) {
            await transaction
              .update(schedules)
              .set({
                nextDueAt: nextDue.value,
                lastSkip: {
                  reason: "overlap",
                  scheduledFor: current.nextDueAt.toISOString(),
                  skippedAt: new Date().toISOString(),
                },
                updatedAt: sql`clock_timestamp()`,
              })
              .where(eq(schedules.scheduleId, current.scheduleId));
            return;
          }

          const run = await createQueuedRunInTransaction(
            transaction,
            bin,
            {
              action: current.action,
              params: jsonObjectSchema.parse(current.params),
            },
            {
              kind: "schedule",
              scheduleId: current.scheduleId,
              scheduledFor: current.nextDueAt.toISOString(),
            },
          );
          // If the bin is disabled or its parameters are invalid, record the reason and advance the schedule without creating a run.
          // Backfill only the earliest unprocessed due time. Create the run and skip subsequent missed triggers in the same transaction.
          const lastError = run.ok
            ? null
            : {
                code: run.error.code,
                message: run.error.message,
                ...(run.error.path === undefined
                  ? {}
                  : { path: run.error.path }),
              };
          await transaction
            .update(schedules)
            .set({
              nextDueAt: nextDue.value,
              lastError,
              updatedAt: sql`clock_timestamp()`,
            })
            .where(eq(schedules.scheduleId, current.scheduleId));
          if (run.ok) enqueuedBinId = current.binId;
        });
        if (enqueuedBinId !== undefined) {
          containerCoordinator?.requestWake(enqueuedBinId);
        }
      }
    },
  };
}
