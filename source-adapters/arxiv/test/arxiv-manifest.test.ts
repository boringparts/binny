import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { sourceAdapterManifest } from "@binny/source-adapter-sdk";

import defaultExport, { sourceAdapter } from "../src/index.ts";

void describe("arxiv source adapter manifest", () => {
  void it("publishes a valid lightweight manifest with default and named exports", () => {
    assert.equal(defaultExport, sourceAdapter);
    const manifest = sourceAdapterManifest(sourceAdapter);

    assert.equal(manifest.id, "arxiv");
    assert.equal(manifest.version, "0.1.0");
    assert.equal(manifest.environment.browser.required, false);
    assert.equal(manifest.extensionsSchema.additionalProperties, false);
    assert.ok(manifest.actions.check);
    assert.ok(manifest.actions.collect);
    assert.ok(manifest.actions.sync);
  });
});
