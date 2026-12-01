import assert from "node:assert/strict";
import { cp, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

/** Copy the prepared artifacts without generated dependencies or build outputs. */
export async function copyImageBuildContext(
  sourceRoot: string,
  buildContextDirectory: string,
): Promise<void> {
  const excludedDirectories = new Set([
    "node_modules",
    "dist",
    "fixture-dist",
    ".turbo",
  ]);
  await cp(sourceRoot, buildContextDirectory, {
    recursive: true,
    filter(sourcePath) {
      const relative = path.relative(sourceRoot, sourcePath);
      const segments = relative.split(path.sep);
      return !segments.some((segment) => excludedDirectories.has(segment));
    },
  });
}

/** Change the source adapter version in the disposable build context for the image upgrade test. */
export async function setBuildContextSourceAdapterVersion(
  buildContextDirectory: string,
  sourceFile: string,
  sourceAdapterId: string,
  version: string,
): Promise<void> {
  assert.ok(sourceAdapterId.length > 0);
  assert.ok(version.length > 0);
  const sourcePath = path.join(buildContextDirectory, sourceFile);
  const source = await readFile(sourcePath, "utf8");
  const escapedId = sourceAdapterId.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const versionPattern = new RegExp(
    `(id: "${escapedId}",\\n  version: ")[^"]+("[,])`,
    "u",
  );
  assert.match(
    source,
    versionPattern,
    "The build context must contain the target source adapter manifest.",
  );
  const updated = source.replace(versionPattern, `$1${version}$2`);
  assert.notEqual(
    updated,
    source,
    "The source adapter version must change in the disposable manifest.",
  );
  await writeFile(sourcePath, updated);
}
