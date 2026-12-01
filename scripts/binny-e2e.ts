import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { copyImageBuildContext } from "./binny-image-update-context.ts";

const repositoryRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const context = await mkdtemp(
  path.join(tmpdir(), "binny-integration-artifacts-"),
);

async function run(
  args: readonly string[],
  cwd: string,
  env = process.env,
): Promise<void> {
  const code = await new Promise<number>((resolve, reject) => {
    const child = spawn("pnpm", [...args], { cwd, env, stdio: "inherit" });
    child.once("error", reject);
    child.once("close", (status) => resolve(status ?? 1));
  });
  assert.equal(
    code,
    0,
    `Integration acceptance step failed: pnpm ${args.join(" ")}`,
  );
}

try {
  // Prepare the production build inputs in a disposable directory for the acceptance package.
  await copyImageBuildContext(repositoryRoot, context);
  await run(["install", "--offline", "--frozen-lockfile"], context);
  await run(["--filter", "@boringparts/binny...", "build"], context);
  await run(
    [
      "--filter",
      "@binny/acceptance",
      "exec",
      "node",
      "--conditions=source",
      "scripts/e2e.ts",
    ],
    repositoryRoot,
    {
      ...process.env,
      BINNY_ACCEPTANCE_BUILD_CONTEXT: context,
      BINNY_ACCEPTANCE_COMMIT: execFileSync("git", ["rev-parse", "HEAD"], {
        cwd: repositoryRoot,
        encoding: "utf8",
      }).trim(),
      BINNY_ACCEPTANCE_TREE: execFileSync("git", ["rev-parse", "HEAD^{tree}"], {
        cwd: repositoryRoot,
        encoding: "utf8",
      }).trim(),
    },
  );
} finally {
  await rm(context, { recursive: true, force: true });
}
