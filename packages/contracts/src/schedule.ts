import * as z from "zod";

import {
  binIdSchema,
  sourceAdapterActionNameSchema,
  jsonObjectSchema,
} from "./bin-configuration.ts";
import {
  postgresTextSchema,
  toPostgresJsonSchema,
  withPostgresJsonSchemaProjection,
} from "./postgres-text.ts";

const scheduleIdSchema = z.string().uuid();

export const scheduleOverlapPolicySchema = z
  .enum(["queue", "skip"])
  .describe(
    "Queue or skip a due trigger when the schedule already has an unfinished run.",
  );

export const scheduleLastSkipSchema = withPostgresJsonSchemaProjection(
  z
    .object({
      reason: z
        .literal("overlap")
        .describe("The schedule already has an unfinished run."),
      scheduledFor: z.iso
        .datetime()
        .describe("Scheduled time of the skipped trigger."),
      skippedAt: z.iso
        .datetime()
        .describe("Time when the trigger was processed and skipped."),
    })
    .strict(),
);

/** Uses strict cron-parser rules, including supported macros, and requires an IANA time zone. */
export const scheduleCreateInputSchema = withPostgresJsonSchemaProjection(
  z
    .object({
      expression: postgresTextSchema.min(1).max(256),
      timeZone: postgresTextSchema.min(1).max(128),
      action: sourceAdapterActionNameSchema,
      params: jsonObjectSchema,
      overlapPolicy: scheduleOverlapPolicySchema.default("queue"),
      enabled: z.boolean().optional(),
    })
    .strict(),
);

export const scheduleUpdateInputSchema = withPostgresJsonSchemaProjection(
  z
    .object({
      expression: postgresTextSchema.min(1).max(256).optional(),
      timeZone: postgresTextSchema.min(1).max(128).optional(),
      action: sourceAdapterActionNameSchema.optional(),
      params: jsonObjectSchema.optional(),
      overlapPolicy: scheduleOverlapPolicySchema.optional(),
    })
    .strict()
    .refine((value) => Object.keys(value).length > 0, {
      message: "Provide at least one field to update.",
    }),
);

export const scheduleLastErrorSchema = withPostgresJsonSchemaProjection(
  z
    .object({
      code: postgresTextSchema.min(1).max(128),
      message: postgresTextSchema.min(1),
      path: z.array(z.union([postgresTextSchema, z.number()])).optional(),
    })
    .strict(),
);

export const scheduleSchema = withPostgresJsonSchemaProjection(
  z
    .object({
      scheduleId: scheduleIdSchema,
      binId: binIdSchema,
      expression: postgresTextSchema.min(1).max(256),
      timeZone: postgresTextSchema.min(1).max(128),
      action: sourceAdapterActionNameSchema,
      params: jsonObjectSchema,
      overlapPolicy: scheduleOverlapPolicySchema,
      enabled: z.boolean(),
      nextDueAt: z.iso.datetime(),
      lastRunId: scheduleIdSchema
        .optional()
        .describe(
          "ID of the most recently created run for this schedule. The run may still be queued.",
        ),
      lastSkip: scheduleLastSkipSchema
        .optional()
        .describe(
          "Reason and time of the latest skipped trigger, reported separately from run references and history.",
        ),
      lastError: scheduleLastErrorSchema.optional(),
      createdAt: z.iso.datetime(),
      updatedAt: z.iso.datetime(),
    })
    .strict(),
);

export const scheduleDeleteResultSchema = z
  .object({ removed: z.literal(true), scheduleId: scheduleIdSchema })
  .strict();

export const scheduleErrorSchema = withPostgresJsonSchemaProjection(
  z
    .object({
      error: z
        .object({
          code: z.enum([
            "invalid_input",
            "bin_not_found",
            "bin_disabled",
            "schedule_not_found",
            "invalid_schedule_expression",
            "invalid_time_zone",
            "action_not_found",
            "invalid_action_parameters",
            "invalid_configuration",
            "runtime_action_validation_unavailable",
            "action_input_changed",
          ]),
          message: postgresTextSchema,
          path: z.array(z.union([z.string(), z.number()])).optional(),
        })
        .strict(),
    })
    .strict(),
);

/**
 * The nextDueAt field is an absolute instant. The cron expression uses the declared IANA time zone.
 * When the bin is disabled, the schedule advances without creating a run and records the reason in lastError.
 */
export type Schedule = z.infer<typeof scheduleSchema>;
export type ScheduleCreateInput = z.infer<typeof scheduleCreateInputSchema>;
export type ScheduleUpdateInput = z.infer<typeof scheduleUpdateInputSchema>;
export type ScheduleLastError = z.infer<typeof scheduleLastErrorSchema>;
export type ScheduleOverlapPolicy = z.infer<typeof scheduleOverlapPolicySchema>;
export type ScheduleLastSkip = z.infer<typeof scheduleLastSkipSchema>;
export type ScheduleApiError = z.infer<typeof scheduleErrorSchema>["error"];
export type ScheduleOperation<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly status: 400 | 404 | 409;
      readonly error: ScheduleApiError;
    };

export type ScheduleOperations = {
  getSchedule(
    binId: string,
    scheduleId: string,
  ): Promise<ScheduleOperation<Schedule>>;
  /** Applies strict cron-parser rules, including supported macros. The first due time is after creation. */
  createSchedule(
    binId: string,
    input: ScheduleCreateInput,
  ): Promise<ScheduleOperation<Schedule>>;
  /** Updates recalculate nextDueAt from the current time and skip triggers missed during the edit. */
  updateSchedule(
    binId: string,
    scheduleId: string,
    input: ScheduleUpdateInput,
  ): Promise<ScheduleOperation<Schedule>>;
  /**
   * After a delayed scan or restart, create one run for the earliest unprocessed trigger.
   * Coalesce the other missed triggers and move nextDueAt to the first matching time after the scan.
   * A disabled schedule creates no runs. Disabling or re-enabling it recalculates nextDueAt from the current time
   * without replaying triggers missed while disabled.
   */
  setScheduleEnabled(
    binId: string,
    scheduleId: string,
    enabled: boolean,
  ): Promise<ScheduleOperation<Schedule>>;
  deleteSchedule(
    binId: string,
    scheduleId: string,
  ): Promise<ScheduleOperation<z.infer<typeof scheduleDeleteResultSchema>>>;
};

export const scheduleApiSchemas = {
  create: toPostgresJsonSchema(scheduleCreateInputSchema, "input"),
  update: toPostgresJsonSchema(scheduleUpdateInputSchema, "input"),
  schedule: toPostgresJsonSchema(scheduleSchema, "output"),
  error: toPostgresJsonSchema(scheduleErrorSchema, "output"),
};
