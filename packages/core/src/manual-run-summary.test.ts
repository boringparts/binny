import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { binLastRunSummarySchema } from "@binny/contracts";

const terminalBase = {
  runId: "550e8400-e29b-41d4-a716-446655440000",
  action: "collect",
  triggerType: "manual",
  createdAt: "2026-12-01T10:00:00.000000Z",
} as const;

void describe("bin last-run summary contract", () => {
  void it("requires a stop reason for terminal runs and rejects one for active runs", () => {
    for (const status of ["completed", "failed", "cancelled"] as const) {
      assert.equal(
        binLastRunSummarySchema.safeParse({ ...terminalBase, status }).success,
        false,
      );
      assert.equal(
        binLastRunSummarySchema.safeParse({
          ...terminalBase,
          status,
          stopReasonCode: status,
        }).success,
        true,
      );
    }

    for (const status of ["queued", "executing", "cancelling"] as const) {
      assert.equal(
        binLastRunSummarySchema.safeParse({ ...terminalBase, status }).success,
        true,
      );
      assert.equal(
        binLastRunSummarySchema.safeParse({
          ...terminalBase,
          status,
          stopReasonCode: "failed",
        }).success,
        false,
      );
    }
  });
});
