import assert from "node:assert/strict";
import { describe, it } from "node:test";

import { sourceAdapterManifest } from "@binny/source-adapter-sdk";

import defaultExport, { sourceAdapter } from "../src/index.ts";

void describe("github-releases source adapter manifest", () => {
  void it("publishes a valid lightweight manifest with default five repositories and search summary fields", () => {
    assert.equal(defaultExport, sourceAdapter);
    const manifest = sourceAdapterManifest(sourceAdapter);

    assert.equal(manifest.id, "github-releases");
    assert.equal(manifest.version, "0.1.0");
    assert.equal(manifest.environment.browser.required, false);
    assert.equal(manifest.extensionsSchema.additionalProperties, false);
    assert.ok(manifest.actions.check);
    assert.ok(manifest.actions.collect);
    assert.ok(manifest.actions.sync);

    const parsedDefault = sourceAdapter.configSchema.parse({});
    assert.deepEqual(
      parsedDefault.repositories.map((entry) => entry.repository),
      [
        "vllm-project/vllm",
        "ggml-org/llama.cpp",
        "huggingface/transformers",
        "ollama/ollama",
        "sgl-project/sglang",
      ],
    );
    assert.equal(
      parsedDefault.repositories[0]?.atomUrl,
      "https://github.com/vllm-project/vllm/releases.atom",
    );
    assert.equal(parsedDefault.apiBaseUrl, "https://api.github.com");

    const extensionProps = manifest.extensionsSchema.properties ?? {};
    assert.equal(Object.hasOwn(extensionProps, "title"), false);
    assert.equal(Object.hasOwn(extensionProps, "sourcePublishedAt"), false);
    assert.equal(Object.hasOwn(extensionProps, "sourceModifiedAt"), false);
    for (const [key, schema] of Object.entries(extensionProps)) {
      const description =
        typeof schema === "object" && schema !== null && "description" in schema
          ? schema.description
          : undefined;
      assert.equal(
        typeof description === "string" && description.trim().length > 0,
        true,
        `Extension field "${key}" must have a non-empty description.`,
      );
    }

    assert.deepEqual(manifest.searchSummaryFields, [
      "repository",
      "releaseId",
      "tagName",
      "prerelease",
      "atomUpdatedAt",
      "assetCount",
    ]);
  });
});
