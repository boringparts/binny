import * as z from "zod";

import { postgresTextSchema } from "./postgres-text.ts";

/** Lifecycle state shared by run detail and the compact latest-run summary. */
export const manualRunStatusSchema = z.enum([
  "queued",
  "executing",
  "cancelling",
  "completed",
  "failed",
  "cancelled",
]);

export const manualRunTriggerTypeSchema = z.enum(["manual", "schedule"]);

/**
 * Latest action-run facts for one bin. Active runs omit `stopReasonCode`;
 * completed, failed, and cancelled runs must include it. The summary stays
 * intentionally smaller than a run-list row because scheduling diagnostics
 * remain on the detail view.
 */
export const binLastRunSummarySchema = z
  .object({
    runId: z.string().uuid(),
    action: postgresTextSchema.min(1),
    status: manualRunStatusSchema,
    triggerType: manualRunTriggerTypeSchema,
    createdAt: z.iso.datetime(),
    startedAt: z.iso.datetime().optional(),
    finishedAt: z.iso.datetime().optional(),
    stopReasonCode: postgresTextSchema.min(1).optional(),
  })
  .strict()
  .superRefine((run, context) => {
    const terminal =
      run.status === "completed" ||
      run.status === "failed" ||
      run.status === "cancelled";
    if (terminal && run.stopReasonCode === undefined) {
      context.addIssue({
        code: "custom",
        path: ["stopReasonCode"],
        message: "Terminal runs must include stopReasonCode.",
      });
    } else if (!terminal && run.stopReasonCode !== undefined) {
      context.addIssue({
        code: "custom",
        path: ["stopReasonCode"],
        message: "Active runs must not include stopReasonCode.",
      });
    }
  });

export type BinLastRunSummary = z.infer<typeof binLastRunSummarySchema>;
