import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import type { ManualRunCompletion } from "@binny/contracts";

import { resolveInstalledPlaywrightVersion } from "../src/browser-lifecycle.ts";

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const workerEntry = path.join(packageRoot, "src/worker.ts");
const fixtureAdapter = path.join(
  packageRoot,
  "test/fixtures/browser-version-source-adapter.ts",
);

async function runBrowserWorkerCheck(
  playwrightVersion: string,
): Promise<ManualRunCompletion> {
  return await new Promise((resolve, reject) => {
    const child = fork(workerEntry, [], {
      cwd: packageRoot,
      execArgv: ["--conditions=source"],
      env: {
        ...process.env,
        BINNY_API_URL: "http://127.0.0.1:1",
        BINNY_RUNTIME_ID: "test-browser-runtime",
        BINNY_SOURCE_ADAPTER_ENTRY: fixtureAdapter,
      },
      stdio: ["ignore", "pipe", "pipe", "ipc"],
    });
    let completion: ManualRunCompletion | undefined;
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    child.on("message", (raw: unknown) => {
      const message =
        typeof raw === "string"
          ? (JSON.parse(raw) as {
              type?: string;
              completion?: ManualRunCompletion;
            })
          : (raw as { type?: string; completion?: ManualRunCompletion });
      if (message.type === "ready") {
        child.send(
          JSON.stringify({
            type: "execute",
            runtimeId: "test-browser-runtime",
            ownerGeneration: "1",
            browser: {
              protocol: "playwright",
              endpoint: "ws://127.0.0.1:41234/playwright",
              playwrightVersion,
            },
            run: {
              runId: randomUUID(),
              binId: "test-browser-bin",
              identityId: "test-browser-identity",
              sourceAdapterId: "test.browser-playwright-version",
              sourceAdapterVersion: "1.0.0",
              action: "check",
              params: {},
              config: {},
              referenceTime: "2026-11-18T00:00:00.000Z",
            },
          }),
        );
        return;
      }
      if (message.type === "completion") {
        completion = message.completion;
      }
    });
    child.once("error", reject);
    child.once("exit", (code) => {
      if (completion !== undefined) {
        resolve(completion);
      } else {
        reject(
          new Error(
            `Worker exited (${String(code)}) without completion: ${stderr}`,
          ),
        );
      }
    });
  });
}

void describe("browser runtime playwrightVersion alignment", () => {
  void it("derives playwrightVersion from the installed patchright-core package", () => {
    const require = createRequire(import.meta.url);
    const patchrightPackage = JSON.parse(
      readFileSync(require.resolve("patchright-core/package.json"), "utf8"),
    ) as { readonly version: string };

    assert.equal(
      resolveInstalledPlaywrightVersion(),
      patchrightPackage.version,
    );
    assert.equal(resolveInstalledPlaywrightVersion(), "1.64.2");
  });

  void it("accepts a matching runtime playwrightVersion in worker execution", async () => {
    const completion = await runBrowserWorkerCheck(
      resolveInstalledPlaywrightVersion(),
    );
    assert.equal(completion.status, "completed");
    assert.deepEqual(completion.output, { playwrightVersion: "1.64.2" });
  });

  void it("returns a locatable mismatch diagnostic when runtime playwrightVersion differs", async () => {
    const completion = await runBrowserWorkerCheck("1.99.0");
    assert.equal(completion.status, "failed");
    assert.equal(completion.error.code, "browser_playwright_version_mismatch");
    assert.deepEqual(completion.error.path, ["browser", "playwrightVersion"]);
    assert.equal(completion.error.stage, "connecting-browser");
    assert.equal(completion.error.requiresHuman, false);
    assert.match(completion.error.message, /1\.99\.0/u);
    assert.match(completion.error.message, /1\.64\.2/u);
  });
});
