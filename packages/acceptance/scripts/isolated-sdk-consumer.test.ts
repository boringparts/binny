import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { runIsolatedSdkAndExternalAdapterAcceptance } from "./isolated-sdk-consumer.ts";

const artifactRoot = (() => {
  const value = process.env.BINNY_ACCEPTANCE_BUILD_CONTEXT;
  assert.ok(
    value !== undefined && value.trim() !== "",
    "BINNY_ACCEPTANCE_BUILD_CONTEXT must be set to the repository root.",
  );
  return value;
})();

void describe("isolated SDK consumer and external lightweight adapter", () => {
  void it("compiles @boringparts/binny-sdk@0.5.0 in isolation, rejects removed subpaths, and runs a brand-new external adapter Compose lifecycle", async () => {
    await runIsolatedSdkAndExternalAdapterAcceptance({ artifactRoot });
  });
});
