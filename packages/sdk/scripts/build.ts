import { spawnSync } from "node:child_process";
import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { build as esbuild } from "esbuild";

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const distDir = path.join(packageRoot, "dist");
const require = createRequire(import.meta.url);

function resolveDependencyDistDir(specifier: string): string {
  const resolved = require.resolve(specifier);
  const parentDir = path.dirname(resolved);
  return path.basename(parentDir) === "src"
    ? path.resolve(parentDir, "..", "dist")
    : parentDir;
}

function runTscDeclarations(): void {
  const tscBin = path.join(packageRoot, "node_modules/.bin/tsc");
  const result = spawnSync(
    tscBin,
    ["-p", "tsconfig.build.json", "--emitDeclarationOnly", "--pretty", "false"],
    {
      cwd: packageRoot,
      stdio: "inherit",
    },
  );
  if (result.error !== undefined) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(
      `TypeScript declaration emit failed with exit code ${String(result.status)}.`,
    );
  }
}

async function copyDeclarationTree(
  sourceDir: string,
  targetDir: string,
): Promise<void> {
  await mkdir(targetDir, { recursive: true });
  const entries = await readdir(sourceDir, { withFileTypes: true });
  for (const entry of entries) {
    const sourcePath = path.join(sourceDir, entry.name);
    const targetPath = path.join(targetDir, entry.name);
    if (entry.isDirectory()) {
      await copyDeclarationTree(sourcePath, targetPath);
    } else if (entry.isFile() && entry.name.endsWith(".d.ts")) {
      await copyFile(sourcePath, targetPath);
    }
  }
}

async function listDistFiles(directory: string): Promise<string[]> {
  const results: string[] = [];
  const entries = await readdir(directory, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await listDistFiles(fullPath)));
    } else if (entry.isFile()) {
      results.push(fullPath);
    }
  }
  return results;
}

function toPosixRelativeImport(fromDir: string, targetFile: string): string {
  const relative = path.posix.normalize(
    path.relative(fromDir, targetFile).split(path.sep).join("/"),
  );
  return relative.startsWith(".") ? relative : `./${relative}`;
}

function rewriteSpecifierExtensions(specifier: string): string {
  return specifier.endsWith(".ts")
    ? `${specifier.slice(0, -3)}.js`
    : specifier.endsWith(".js")
      ? specifier
      : `${specifier}.js`;
}

function internalPackageRootForFile(filePath: string): string {
  const contractsRoot = path.join(distDir, "_internal", "contracts");
  const apiRoot = path.join(distDir, "_internal", "api");
  if (
    filePath === contractsRoot ||
    filePath.startsWith(`${contractsRoot}${path.sep}`)
  ) {
    return contractsRoot;
  }
  if (filePath === apiRoot || filePath.startsWith(`${apiRoot}${path.sep}`)) {
    return apiRoot;
  }
  return distDir;
}

function rewriteDeclarationImports(filePath: string, content: string): string {
  const fileDir = path.dirname(filePath);
  const contractsEntry = toPosixRelativeImport(
    fileDir,
    path.join(distDir, "_internal", "contracts", "index.js"),
  );
  const internalRoot = internalPackageRootForFile(filePath);

  let updated = content.replace(
    /((?:from\s+|import\s*\(\s*))(["'])@binny\/contracts\2/gu,
    (_match, prefix: string, quote: string) =>
      `${prefix}${quote}${contractsEntry}${quote}`,
  );

  updated = updated.replace(
    /((?:from\s+|import\s*\(\s*))(["'])@binny\/api\/([^"']+)\2/gu,
    (_match, prefix: string, quote: string, subpath: string) => {
      const target = toPosixRelativeImport(
        fileDir,
        path.join(
          distDir,
          "_internal",
          "api",
          rewriteSpecifierExtensions(subpath),
        ),
      );
      return `${prefix}${quote}${target}${quote}`;
    },
  );

  updated = updated.replace(
    /((?:from\s+|import\s*\(\s*))(["'])#\/([^"']+)\2/gu,
    (_match, prefix: string, quote: string, subpath: string) => {
      const target = toPosixRelativeImport(
        fileDir,
        path.join(internalRoot, rewriteSpecifierExtensions(subpath)),
      );
      return `${prefix}${quote}${target}${quote}`;
    },
  );

  updated = updated.replace(
    /((?:from\s+|import\s*\(\s*))(["'])(\.\.?\/[^"']+?)\.ts\2/gu,
    (_match, prefix: string, quote: string, target: string) =>
      `${prefix}${quote}${target}.js${quote}`,
  );

  return updated;
}

async function auditDistArtifacts(files: readonly string[]): Promise<void> {
  const forbiddenChecks: readonly {
    readonly label: string;
    readonly pattern: RegExp;
  }[] = [
    { label: "workspace @binny/ specifier", pattern: /@binny\//u },
    {
      label: "internal #/ subpath specifier",
      pattern:
        /(?:(?:from|import|export)\s+|(?:import|require)\s*\(\s*)["']#\//u,
    },
    {
      label: "@hono/zod-validator reference",
      pattern: /@hono\/zod-validator/u,
    },
    {
      label: "browser automation dependency",
      pattern: /\b(?:patchright|playwright-core)\b/u,
    },
  ];

  for (const filePath of files) {
    if (!filePath.endsWith(".js") && !filePath.endsWith(".d.ts")) continue;
    const content = await readFile(filePath, "utf8");
    const relativePath = path.relative(packageRoot, filePath);
    for (const check of forbiddenChecks) {
      if (check.pattern.test(content)) {
        throw new Error(
          `SDK dist artifact ${relativePath} contains forbidden ${check.label}.`,
        );
      }
    }
  }
}

await rm(distDir, { recursive: true, force: true });
await mkdir(distDir, { recursive: true });

runTscDeclarations();

await esbuild({
  entryPoints: [path.join(packageRoot, "src/index.ts")],
  outfile: path.join(distDir, "index.js"),
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  external: [
    "node:*",
    "zod",
    "zod/*",
    "hono",
    "hono/*",
    "@hono/zod-validator",
    "parse5",
    "unpdf",
  ],
});

const contractsDistDir = resolveDependencyDistDir("@binny/contracts");
const apiDistDir = resolveDependencyDistDir("@binny/api/client");

await copyDeclarationTree(
  contractsDistDir,
  path.join(distDir, "_internal", "contracts"),
);
await copyDeclarationTree(apiDistDir, path.join(distDir, "_internal", "api"));

const distFiles = await listDistFiles(distDir);
for (const filePath of distFiles) {
  if (!filePath.endsWith(".d.ts")) continue;
  const original = await readFile(filePath, "utf8");
  const rewritten = rewriteDeclarationImports(filePath, original);
  if (rewritten !== original) {
    await writeFile(filePath, rewritten, "utf8");
  }
}

await auditDistArtifacts(distFiles);
