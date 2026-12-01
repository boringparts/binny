import assert from "node:assert/strict";
import { once } from "node:events";
import { describe, it } from "node:test";

import {
  runtimeActionParametersValidationPath,
  runtimeConfigurationValidationPath,
} from "@binny/contracts";
import {
  defineSourceAdapter,
  defineSourceAdapterAction,
} from "@binny/source-adapter-sdk";
import { z } from "zod";

import { createRuntimeServer } from "../src/runtime-server.ts";

const configSchema = z.object({});
const extensionsSchema = z.object({}).strict();
const environment = {
  browser: { required: false, profileReuseAfterRestart: false },
} as const;

function action() {
  return defineSourceAdapterAction(configSchema, extensionsSchema, {
    description: "Run the test action.",
    params: z.object({}),
    output: z.object({ accepted: z.boolean() }),
    async execute() {
      return { accepted: true };
    },
  });
}

function sourceAdapter(includeConstructor: boolean) {
  const actions = {
    check: action(),
    collect: action(),
  };
  const definition = {
    id: "test.runtime-action-lookup",
    version: "1.0.0",
    configSchema,
    extensionsSchema,
    environment,
  };
  return includeConstructor
    ? defineSourceAdapter({
        ...definition,
        actions: { ...actions, constructor: action() },
      })
    : defineSourceAdapter({ ...definition, actions });
}

async function withRuntimeServer(
  includeConstructor: boolean,
  run: (baseUrl: string) => Promise<void>,
  isReady?: () => { readonly ready: boolean; readonly reason?: string },
): Promise<void> {
  const server = createRuntimeServer({
    sourceAdapter: sourceAdapter(includeConstructor),
    ...(isReady === undefined ? {} : { isReady }),
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address !== null && typeof address !== "string");
  try {
    await run(`http://127.0.0.1:${address.port}`);
  } finally {
    server.close();
    await once(server, "close");
  }
}

async function validateAction(
  baseUrl: string,
  actionName: string,
): Promise<Response> {
  return await fetch(new URL(runtimeActionParametersValidationPath, baseUrl), {
    method: "POST",
    headers: { "content-type": "application/json" },
    signal: AbortSignal.timeout(500),
    body: JSON.stringify({
      sourceAdapterId: "test.runtime-action-lookup",
      sourceAdapterVersion: "1.0.0",
      action: actionName,
      params: {},
    }),
  });
}

void describe("runtime HTTP action parameter validation", () => {
  void it("rejects an undeclared constructor action and continues to serve other actions", async () => {
    await withRuntimeServer(false, async (baseUrl) => {
      const missing = await validateAction(baseUrl, "constructor");
      assert.equal(missing.status, 422);
      assert.deepEqual(await missing.json(), {
        valid: false,
        error: {
          code: "action_not_found",
          message: "The requested action is unavailable in this runtime.",
          path: ["action"],
        },
      });

      const health = await fetch(new URL("/health", baseUrl));
      assert.equal(health.status, 200);
      assert.deepEqual(await health.json(), { process: "ready" });

      const declared = await validateAction(baseUrl, "check");
      assert.equal(declared.status, 200);
      assert.deepEqual(await declared.json(), { valid: true });
    });
  });

  void it("accepts a constructor action explicitly declared by the adapter", async () => {
    await withRuntimeServer(true, async (baseUrl) => {
      const response = await validateAction(baseUrl, "constructor");
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { valid: true });
    });
  });

  void it("returns 503 for /health and native validation endpoints until browser readiness completes", async () => {
    let ready = false;
    await withRuntimeServer(
      false,
      async (baseUrl) => {
        const healthNotReady = await fetch(new URL("/health", baseUrl));
        assert.equal(healthNotReady.status, 503);

        const configNotReady = await fetch(
          new URL("/internal/configuration/validate", baseUrl),
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              sourceAdapterId: "test.runtime-action-lookup",
              sourceAdapterVersion: "1.0.0",
              config: {},
            }),
          },
        );
        assert.equal(configNotReady.status, 503);

        const actionNotReady = await validateAction(baseUrl, "check");
        assert.equal(actionNotReady.status, 503);

        ready = true;
        const healthReady = await fetch(new URL("/health", baseUrl));
        assert.equal(healthReady.status, 200);
        assert.deepEqual(await healthReady.json(), { process: "ready" });

        const actionReady = await validateAction(baseUrl, "check");
        assert.equal(actionReady.status, 200);
      },
      () =>
        ready ? { ready: true } : { ready: false, reason: "browser_starting" },
    );
  });

  void it("includes the unrecognized key in configuration validation error paths", async () => {
    const strictConfigSchema = z
      .object({
        feeds: z
          .array(
            z
              .object({
                id: z.string().min(1),
                url: z.url(),
              })
              .strict(),
          )
          .min(1),
      })
      .strict();
    const strictAdapter = defineSourceAdapter({
      id: "rss-atom",
      version: "2.0.0",
      configSchema: strictConfigSchema,
      extensionsSchema,
      environment,
      actions: {
        check: defineSourceAdapterAction(strictConfigSchema, extensionsSchema, {
          description: "Check.",
          params: z.object({}),
          output: z.object({ accepted: z.boolean() }),
          async execute() {
            return { accepted: true };
          },
        }),
        collect: defineSourceAdapterAction(
          strictConfigSchema,
          extensionsSchema,
          {
            description: "Collect.",
            params: z.object({}),
            output: z.object({ accepted: z.boolean() }),
            async execute() {
              return { accepted: true };
            },
          },
        ),
      },
    });
    const server = createRuntimeServer({ sourceAdapter: strictAdapter });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address !== null && typeof address !== "string");
    const baseUrl = `http://127.0.0.1:${address.port}`;
    try {
      const topLevel = await fetch(
        new URL(runtimeConfigurationValidationPath, baseUrl),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            sourceAdapterId: "rss-atom",
            sourceAdapterVersion: "2.0.0",
            config: {
              feeds: [{ id: "main", url: "https://example.org/feed.xml" }],
              githubApiBaseUrl: "https://api.github.com",
            },
          }),
        },
      );
      assert.equal(topLevel.status, 422);
      const topBody = (await topLevel.json()) as {
        readonly valid: boolean;
        readonly error?: { readonly code: string; readonly path?: unknown[] };
      };
      assert.equal(topBody.valid, false);
      assert.equal(topBody.error?.code, "invalid_configuration");
      assert.deepEqual(topBody.error?.path, ["githubApiBaseUrl"]);

      const perFeed = await fetch(
        new URL(runtimeConfigurationValidationPath, baseUrl),
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            sourceAdapterId: "rss-atom",
            sourceAdapterVersion: "2.0.0",
            config: {
              feeds: [
                {
                  id: "main",
                  url: "https://example.org/releases.atom",
                  githubApiBaseUrl: "https://api.github.com",
                },
              ],
            },
          }),
        },
      );
      assert.equal(perFeed.status, 422);
      const feedBody = (await perFeed.json()) as {
        readonly valid: boolean;
        readonly error?: { readonly code: string; readonly path?: unknown[] };
      };
      assert.equal(feedBody.valid, false);
      assert.equal(feedBody.error?.code, "invalid_configuration");
      assert.deepEqual(feedBody.error?.path, ["feeds", 0, "githubApiBaseUrl"]);
    } finally {
      server.close();
      await once(server, "close");
    }
  });
});
