import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { runIsolatedSdkAndExternalAdapterAcceptance } from "./isolated-sdk-consumer.ts";

const artifactRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../../..",
);

void describe("isolated SDK consumer and external lightweight adapter", () => {
  void it("compiles @boringparts/binny-sdk@0.5.0 in isolation, rejects removed subpaths, and runs a brand-new external adapter Compose lifecycle", async () => {
    await runIsolatedSdkAndExternalAdapterAcceptance({ artifactRoot });
  });
});
