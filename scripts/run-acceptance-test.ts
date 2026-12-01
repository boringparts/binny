import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);

/** Runs an `@binny/acceptance` test script with `BINNY_ACCEPTANCE_BUILD_CONTEXT` set to the repository root. */
export async function runAcceptanceTest(testScript: string): Promise<void> {
  const args = [
    "--filter",
    "@binny/acceptance",
    "exec",
    "node",
    "--conditions=source",
    "--test",
    "--test-reporter=spec",
    testScript,
  ];
  const code = await new Promise<number>((resolve, reject) => {
    const child = spawn("pnpm", args, {
      cwd: repositoryRoot,
      env: {
        ...process.env,
        BINNY_ACCEPTANCE_BUILD_CONTEXT: repositoryRoot,
      },
      stdio: "inherit",
    });
    child.once("error", reject);
    child.once("close", (status) => resolve(status ?? 1));
  });
  assert.equal(code, 0, `Acceptance test failed: pnpm ${args.join(" ")}`);
}
