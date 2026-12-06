import assert from "node:assert/strict";
import { cp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

/** Copy the production Docker build context without local agent files or generated dependencies. */
export async function copyImageBuildContext(
  sourceRoot: string,
  buildContextDirectory: string,
): Promise<void> {
  const excludedDirectories = new Set([
    ".agents",
    ".changeset",
    ".codex",
    ".git",
    ".github",
    ".pnpm-store",
    ".scratch",
    ".turbo",
    ".vitest",
    ".vscode",
    "coverage",
    "data",
    "dist",
    "docs",
    "fixture-dist",
    "node_modules",
    "playwright-report",
    "test-results",
  ]);
  await cp(sourceRoot, buildContextDirectory, {
    recursive: true,
    filter(sourcePath) {
      const relative = path.relative(sourceRoot, sourcePath);
      const segments = relative.split(path.sep);
      return !segments.some(
        (segment) =>
          excludedDirectories.has(segment) ||
          segment === ".env" ||
          segment.startsWith(".env."),
      );
    },
  });
}

/** Change the bin definition version in the disposable build context for the image upgrade test. */
export async function setBuildContextBinDefinitionVersion(
  buildContextDirectory: string,
  sourceFile: string,
  binDefinitionId: string,
  version: string,
): Promise<void> {
  assert.ok(binDefinitionId.length > 0);
  assert.ok(version.length > 0);
  const sourcePath = path.join(buildContextDirectory, sourceFile);
  const source = await readFile(sourcePath, "utf8");
  const escapedId = binDefinitionId.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const versionPattern = new RegExp(
    `(id: "${escapedId}",\\n  version: ")[^"]+("[,])`,
    "u",
  );
  assert.match(
    source,
    versionPattern,
    "The build context must contain the target bin definition manifest.",
  );
  const updated = source.replace(versionPattern, `$1${version}$2`);
  assert.notEqual(
    updated,
    source,
    "The bin definition version must change in the disposable manifest.",
  );
  await writeFile(sourcePath, updated);
}
