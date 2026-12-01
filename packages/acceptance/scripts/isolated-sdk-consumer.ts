import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import {
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

import { resolveBakeComposeContexts } from "@binny/tooling-config/bake-compose-contexts";

type ProcessResult = {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
};

type CliWire<T> = {
  readonly kind: string;
  readonly variant: string;
  readonly data: T;
};

type CliFailureWire = {
  readonly kind: string;
  readonly variant: string;
  readonly data: {
    readonly code: string;
    readonly message: string;
    readonly path?: readonly (string | number)[];
  };
};

type AcceptanceOptions = {
  readonly artifactRoot: string;
};

const defaultSubnet = "10.253.81.0/24";

function run(
  command: string,
  args: readonly string[],
  cwd: string,
  env?: Readonly<Record<string, string>>,
): Promise<ProcessResult> {
  return new Promise((resolveResult, reject) => {
    const child = spawn(command, [...args], {
      cwd,
      env: env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.once("error", reject);
    child.once("close", (code) => {
      resolveResult({ code: code ?? 1, stdout, stderr });
    });
  });
}

async function runChecked(
  command: string,
  args: readonly string[],
  cwd: string,
  env?: Readonly<Record<string, string>>,
): Promise<ProcessResult> {
  const result = await run(command, args, cwd, env);
  assert.equal(
    result.code,
    0,
    `${command} ${args.join(" ")} failed\n${(result.stdout + result.stderr).slice(-12_000)}`,
  );
  return result;
}

async function packPackage(
  packageDirectory: string,
  artifactDirectory: string,
): Promise<string> {
  const before = new Set(await readdir(artifactDirectory));
  await runChecked(
    "pnpm",
    ["pack", "--pack-destination", artifactDirectory],
    packageDirectory,
  );
  const created = (await readdir(artifactDirectory)).filter(
    (entry) => entry.endsWith(".tgz") && !before.has(entry),
  );
  assert.equal(
    created.length,
    1,
    `${packageDirectory} must produce one tarball.`,
  );
  return path.join(artifactDirectory, created[0]!);
}

function publishedHostAddress(): string {
  return (
    process.env.BINNY_RUNTIME_PUBLISHED_HOST ??
    (existsSync("/.dockerenv") ? "172.17.0.1" : "127.0.0.1")
  );
}

function validateSubnet(subnet: string): void {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})\/24$/u.exec(
    subnet,
  );
  assert.ok(match !== null, `Invalid IPv4 /24 subnet: ${subnet}`);
  assert.ok(
    match.slice(1).every((octet) => Number(octet) <= 255),
    `Invalid IPv4 /24 subnet octets: ${subnet}`,
  );
}

function cliData<T>(result: ProcessResult, variant: string): T {
  assert.equal(result.code, 0, result.stdout + result.stderr);
  const wire = JSON.parse(result.stdout) as CliWire<T>;
  assert.equal(wire.kind, "data");
  assert.equal(wire.variant, variant);
  return wire.data;
}

function cliFailure(result: ProcessResult): CliFailureWire["data"] {
  assert.notEqual(result.code, 0, "Expected CLI failure, got exit code 0.");
  const wire = JSON.parse(result.stderr) as CliFailureWire;
  assert.equal(wire.kind, "failure");
  return wire.data;
}

async function listInstalledPackages(
  nodeModulesDir: string,
): Promise<readonly string[]> {
  if (!existsSync(nodeModulesDir)) return [];
  const entries = await readdir(nodeModulesDir, { withFileTypes: true });
  const names: string[] = [];
  for (const entry of entries) {
    if (entry.name === ".bin" || entry.name === ".package-lock.json") continue;
    if (entry.name.startsWith("@")) {
      const scopeDir = path.join(nodeModulesDir, entry.name);
      const scoped = await readdir(scopeDir, { withFileTypes: true });
      for (const child of scoped) {
        if (child.isDirectory() || child.isSymbolicLink()) {
          names.push(`${entry.name}/${child.name}`);
        }
      }
    } else if (entry.isDirectory() || entry.isSymbolicLink()) {
      names.push(entry.name);
    }
  }
  return names;
}

async function verifyInstalledSdkPackage(
  externalProjectDir: string,
): Promise<void> {
  const nodeModulesDir = path.join(externalProjectDir, "node_modules");
  const topLevelPackages = await listInstalledPackages(nodeModulesDir);
  assert.equal(
    topLevelPackages.some((name) => name.startsWith("@binny/")),
    false,
    `External SDK consumer must not install any @binny/* package, found: ${topLevelPackages.join(", ")}`,
  );
  assert.equal(
    existsSync(path.join(nodeModulesDir, "patchright")),
    false,
    "External SDK consumer must not pull in patchright.",
  );
  assert.equal(
    existsSync(path.join(nodeModulesDir, "patchright-core")),
    false,
    "External SDK consumer must not pull in patchright-core.",
  );
  assert.equal(
    existsSync(path.join(nodeModulesDir, "playwright")),
    false,
    "External SDK consumer must not pull in playwright.",
  );
  assert.equal(
    existsSync(path.join(nodeModulesDir, "playwright-core")),
    false,
    "External SDK consumer must not pull in playwright-core.",
  );

  const installedSdkDir = path.join(
    nodeModulesDir,
    "@boringparts",
    "binny-sdk",
  );
  const sdkStat = await lstat(installedSdkDir);
  assert.equal(
    sdkStat.isSymbolicLink(),
    false,
    "Tarball install must extract @boringparts/binny-sdk rather than symlinking workspace packages.",
  );

  const sdkManifest = JSON.parse(
    await readFile(path.join(installedSdkDir, "package.json"), "utf8"),
  ) as {
    readonly name?: unknown;
    readonly version?: unknown;
    readonly exports?: unknown;
    readonly dependencies?: Readonly<Record<string, string>>;
    readonly devDependencies?: Readonly<Record<string, string>>;
    readonly optionalDependencies?: Readonly<Record<string, string>>;
    readonly peerDependencies?: Readonly<Record<string, string>>;
  };

  assert.equal(sdkManifest.name, "@boringparts/binny-sdk");
  assert.equal(sdkManifest.version, "0.5.0");
  assert.deepEqual(sdkManifest.exports, {
    ".": {
      types: "./dist/index.d.ts",
      default: "./dist/index.js",
    },
  });
  assert.deepEqual(
    Object.keys(sdkManifest.dependencies ?? {}).sort(),
    ["hono", "parse5", "unpdf"],
    "SDK dependencies must only declare external runtime packages.",
  );
  assert.deepEqual(sdkManifest.peerDependencies, { zod: "^4.0.0" });

  const declaredDeps = [
    ...Object.entries(sdkManifest.dependencies ?? {}),
    ...Object.entries(sdkManifest.peerDependencies ?? {}),
    ...Object.entries(sdkManifest.optionalDependencies ?? {}),
  ];
  for (const [depName, depRange] of declaredDeps) {
    assert.ok(
      !depName.startsWith("@binny/"),
      `Packed SDK must not depend on workspace package ${depName}.`,
    );
    assert.ok(
      !depRange.startsWith("workspace:") && !depRange.startsWith("link:"),
      `Packed SDK dependency ${depName} must not use ${depRange}.`,
    );
  }

  assert.equal(
    existsSync(path.join(installedSdkDir, "node_modules", "zod")),
    false,
    "SDK must use the consumer's peer zod rather than bundling a nested zod copy.",
  );
  assert.equal(
    existsSync(path.join(installedSdkDir, "LICENSE")),
    true,
    "Packed SDK must include LICENSE.",
  );
  const sdkFiles = await readdir(installedSdkDir);
  assert.equal(
    sdkFiles.some((file) => /^readme(?:\.|$)/iu.test(file)),
    false,
    "Packed SDK must omit a README.",
  );
}

function externalAdapterSource(): string {
  return `import {
  archiveBodyWithResources,
  archivedMedia,
  cleanContent,
  defineSourceAdapter,
  defineSourceAdapterAction,
  requirePlaywrightBrowserConnection,
  searchSummaryField,
  SourceAdapterActionError,
  sourceTimeFrom,
} from "@boringparts/binny-sdk";
import { z } from "zod";

const configSchema = z
  .object({
    feedTitle: z.string().min(1),
    topic: z.string().min(1),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.feedTitle === "forbidden") {
      ctx.addIssue({
        code: "custom",
        path: ["feedTitle"],
        message: "The feedTitle 'forbidden' is rejected by native adapter validation.",
      });
    }
  });

const extensionsSchema = z
  .object({
    topic: searchSummaryField(z.string()),
    sourceKind: z.literal("external-demo"),
  })
  .strict();

export function verifyBrowserGuard(): void {
  try {
    requirePlaywrightBrowserConnection(undefined, "1.64.2");
  } catch (error) {
    if (!(error instanceof SourceAdapterActionError)) {
      throw error;
    }
    return;
  }
  throw new Error("Expected requirePlaywrightBrowserConnection to reject.");
}

export default defineSourceAdapter({
  id: "external-demo-feed",
  version: "0.1.0",
  description: "External standalone lightweight source adapter for SDK acceptance.",
  environment: {
    browser: { required: false, profileReuseAfterRestart: false },
  },
  configSchema,
  extensionsSchema,
  actions: {
    check: defineSourceAdapterAction(configSchema, extensionsSchema, {
      description: "Verify configuration and availability of the external demo adapter.",
      params: z.object({}),
      output: z.object({
        available: z.literal(true),
        topic: z.string(),
      }),
      async execute(context) {
        return {
          available: true as const,
          topic: context.config.topic,
        };
      },
    }),
    collect: defineSourceAdapterAction(configSchema, extensionsSchema, {
      description: "Archive a synthetic item and media resource from the external demo adapter.",
      params: z.object({}),
      output: z.object({
        archivedTitle: z.string(),
        resourceId: z.string(),
      }),
      async execute(context) {
        const cleaned = cleanContent(
          "<article><p>External adapter <strong>demo</strong> body for " +
            context.config.feedTitle +
            ".</p></article>",
          { format: "html" },
        );
        const svgBytes = new TextEncoder().encode(
          '<svg xmlns="http://www.w3.org/2000/svg" width="4" height="4"></svg>',
        );
        const uploaded = await context.resources.upload(
          svgBytes,
          "image/svg+xml",
        );
        if (!uploaded.ok) {
          throw new SourceAdapterActionError({
            code: "resource_upload_failed",
            message: uploaded.error.message,
            impact: "Could not upload external demo attachment.",
            requiresHuman: false,
          });
        }
        const media = archivedMedia(uploaded.resource);
        const bodyParts = archiveBodyWithResources([
          "<p>" + cleaned.text + '</p><figure><img src="',
          media,
          '"></figure>',
        ]);
        const title = context.config.feedTitle + " Entry";
        await context.archive.submit({
          requestId: "external-demo:" + context.runId,
          items: [
            {
              sourceKey: {
                namespace: "external-demo-feed",
                key: context.binId + ":item-1",
              },
              title,
              sourcePublishedAt: sourceTimeFrom("2026-12-01T12:00:00Z"),
              sourceModifiedAt: null,
              extensions: {
                topic: context.config.topic,
                sourceKind: "external-demo",
              },
              body: {
                text: cleaned.text,
                html: bodyParts.content,
                searchText: title + " " + cleaned.text,
              },
              resources: [...bodyParts.resources],
              capture: {
                scope: { topic: context.config.topic },
                completeness: "complete",
                missing: [],
              },
            },
          ],
        });
        return {
          archivedTitle: title,
          resourceId: uploaded.resource.resourceId,
        };
      },
    }),
  },
});
`;
}

async function verifySubpathRejection(
  externalProjectDir: string,
  tscBin: string,
): Promise<void> {
  for (const blockedSubpath of [
    "@boringparts/binny-sdk/github-releases",
    "@boringparts/binny-sdk/arxiv-paper",
  ]) {
    const runtimeCheck = await run(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import(${JSON.stringify(blockedSubpath)}).then(() => process.exit(0), (err) => { console.error(err.code); process.exit(err.code === "ERR_PACKAGE_PATH_NOT_EXPORTED" ? 42 : 1); });`,
      ],
      externalProjectDir,
    );
    assert.equal(
      runtimeCheck.code,
      42,
      `Expected ERR_PACKAGE_PATH_NOT_EXPORTED for ${blockedSubpath}, got code=${String(runtimeCheck.code)} stderr=${runtimeCheck.stderr}`,
    );
  }

  const badTsFile = path.join(externalProjectDir, "src", "bad-subpath.ts");
  await writeFile(
    badTsFile,
    [
      'import "@boringparts/binny-sdk/github-releases";',
      'import "@boringparts/binny-sdk/arxiv-paper";',
      "",
    ].join("\n"),
  );
  const badTsconfig = path.join(
    externalProjectDir,
    "tsconfig.bad-subpath.json",
  );
  await writeFile(
    badTsconfig,
    JSON.stringify(
      {
        extends: "./tsconfig.json",
        include: ["src/bad-subpath.ts"],
      },
      null,
      2,
    ) + "\n",
  );
  const tscFailure = await run(
    tscBin,
    ["-p", badTsconfig, "--noEmit", "--pretty", "false"],
    externalProjectDir,
  );
  assert.notEqual(
    tscFailure.code,
    0,
    "tsc must reject removed site-specific SDK subpaths.",
  );
  await rm(badTsFile, { force: true });
  await rm(badTsconfig, { force: true });
}

async function ensureLightweightBaseImage(
  artifactRoot: string,
  temporaryRuntimeTag: string,
): Promise<{ readonly image: string; readonly owned: boolean }> {
  const configured = process.env.BINNY_RUNTIME_LIGHTWEIGHT_IMAGE;
  if (configured !== undefined && configured.trim() !== "") {
    return { image: configured.trim(), owned: false };
  }
  const bakeContexts = resolveBakeComposeContexts(artifactRoot);
  await runChecked(
    "docker",
    [
      "buildx",
      "bake",
      "--load",
      "--file",
      "package.json",
      "--file",
      "docker-bake.hcl",
      "runtime-lightweight",
    ],
    artifactRoot,
    {
      ...process.env,
      ...bakeContexts,
      BINNY_IMAGE_BUILD_CONTEXT: artifactRoot,
    },
  );
  await runChecked(
    "docker",
    ["tag", "binny/source-adapter-runtime:lightweight-v1", temporaryRuntimeTag],
    artifactRoot,
  );
  return { image: temporaryRuntimeTag, owned: true };
}

async function resolveServerImage(
  artifactRoot: string,
  temporaryServerTag: string,
): Promise<{ readonly image: string; readonly owned: boolean }> {
  const configured = process.env.BINNY_IMAGE;
  if (configured !== undefined && configured.trim() !== "") {
    return { image: configured.trim(), owned: false };
  }
  const bakeContexts = resolveBakeComposeContexts(artifactRoot);
  await runChecked(
    "docker",
    [
      "buildx",
      "bake",
      "--load",
      "--file",
      "package.json",
      "--file",
      "docker-bake.hcl",
      "server",
    ],
    artifactRoot,
    {
      ...process.env,
      ...bakeContexts,
      BINNY_IMAGE: temporaryServerTag,
    },
  );
  return { image: temporaryServerTag, owned: true };
}

export async function runIsolatedSdkAndExternalAdapterAcceptance({
  artifactRoot,
}: AcceptanceOptions): Promise<void> {
  const tempRoot = await mkdtemp(
    path.join(tmpdir(), "binny-isolated-sdk-consumer-"),
  );
  const artifactDir = path.join(tempRoot, "artifacts");
  const externalProjectDir = path.join(tempRoot, "external-adapter-project");
  const cliConsumerDir = path.join(tempRoot, "cli-consumer");
  const projectName = `binny-ext-sdk-${process.pid.toString(10)}`;
  const externalAdapterImage = `${projectName}:external-adapter`;
  const tempRuntimeTag = `${projectName}:runtime-lightweight`;
  const tempServerTag = `${projectName}:server`;
  const subnet = process.env.BINNY_EXTERNAL_ADAPTER_SUBNET ?? defaultSubnet;
  validateSubnet(subnet);

  let runtimeImageOwned = false;
  let lightweightBaseImage = tempRuntimeTag;
  let serverImageOwned = false;
  let serverImage = tempServerTag;
  let composeStarted = false;
  let adapterImageBuilt = false;

  try {
    await mkdir(artifactDir, { recursive: true });
    await mkdir(path.join(externalProjectDir, "src"), { recursive: true });
    await mkdir(cliConsumerDir, { recursive: true });

    const configuredSdkTarball = process.env.BINNY_SDK_TARBALL_PATH;
    const sdkTarballSource =
      configuredSdkTarball !== undefined && configuredSdkTarball.trim() !== ""
        ? path.resolve(configuredSdkTarball.trim())
        : await packPackage(
            path.join(artifactRoot, "packages/source-adapter-sdk"),
            artifactDir,
          );
    const localSdkTarball = path.join(
      externalProjectDir,
      "boringparts-binny-sdk-0.5.0.tgz",
    );
    await copyFile(sdkTarballSource, localSdkTarball);

    const zodManifest = JSON.parse(
      await readFile(
        path.join(
          artifactRoot,
          "packages/source-adapter-sdk/node_modules/zod/package.json",
        ),
        "utf8",
      ),
    ) as { readonly version: string };

    await writeFile(
      path.join(externalProjectDir, "package.json"),
      JSON.stringify(
        {
          name: "external-binny-adapter-demo",
          version: "1.0.0",
          private: true,
          type: "module",
          dependencies: {
            "@boringparts/binny-sdk": "file:./boringparts-binny-sdk-0.5.0.tgz",
            zod: `^${zodManifest.version}`,
          },
        },
        null,
        2,
      ) + "\n",
    );

    await runChecked(
      "npm",
      ["install", "--omit=dev", "--no-audit", "--no-fund"],
      externalProjectDir,
    );
    await verifyInstalledSdkPackage(externalProjectDir);

    await writeFile(
      path.join(externalProjectDir, "src", "index.ts"),
      externalAdapterSource(),
    );
    await writeFile(
      path.join(externalProjectDir, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2024",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            lib: ["ES2024", "DOM"],
            strict: true,
            exactOptionalPropertyTypes: true,
            noUncheckedIndexedAccess: true,
            customConditions: [],
            rootDir: "src",
            outDir: "dist",
            skipLibCheck: false,
            types: [],
          },
          include: ["src/**/*.ts"],
        },
        null,
        2,
      ) + "\n",
    );

    const tscBin = path.join(artifactRoot, "node_modules", ".bin", "tsc");
    await runChecked(
      tscBin,
      ["-p", "tsconfig.json", "--noEmit", "--pretty", "false"],
      externalProjectDir,
    );
    await runChecked(
      tscBin,
      ["-p", "tsconfig.json", "--pretty", "false"],
      externalProjectDir,
    );

    await verifySubpathRejection(externalProjectDir, tscBin);

    const runtimeLoadCheck = await runChecked(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        [
          'import assert from "node:assert/strict";',
          'import { sourceAdapterManifest } from "@boringparts/binny-sdk";',
          'import adapter, { verifyBrowserGuard } from "./dist/index.js";',
          "verifyBrowserGuard();",
          "const manifest = sourceAdapterManifest(adapter);",
          'assert.equal(manifest.id, "external-demo-feed");',
          'assert.deepEqual(manifest.searchSummaryFields, ["topic"]);',
        ].join("\n"),
      ],
      externalProjectDir,
    );
    assert.equal(runtimeLoadCheck.code, 0);

    const sourceConditionLoadCheck = await runChecked(
      process.execPath,
      [
        "--conditions=source",
        "--input-type=module",
        "-e",
        [
          'import assert from "node:assert/strict";',
          'import { defineSourceAdapter } from "@boringparts/binny-sdk";',
          'assert.equal(typeof defineSourceAdapter, "function");',
        ].join("\n"),
      ],
      externalProjectDir,
    );
    assert.equal(sourceConditionLoadCheck.code, 0);

    // Install the packed @boringparts/binny CLI outside the repo to drive the Compose lifecycle.
    const configuredCliTarball = process.env.BINNY_CLI_TARBALL_PATH;
    const cliTarball =
      configuredCliTarball !== undefined && configuredCliTarball.trim() !== ""
        ? path.resolve(configuredCliTarball.trim())
        : await packPackage(path.join(artifactRoot, "apps/cli"), artifactDir);
    await writeFile(
      path.join(cliConsumerDir, "package.json"),
      JSON.stringify(
        {
          name: "external-cli-driver",
          version: "1.0.0",
          private: true,
          type: "module",
          dependencies: {
            "@boringparts/binny": `file:${cliTarball}`,
          },
        },
        null,
        2,
      ) + "\n",
    );
    await runChecked(
      "npm",
      ["install", "--omit=dev", "--no-audit", "--no-fund"],
      cliConsumerDir,
    );
    const cliBin = path.join(cliConsumerDir, "node_modules", ".bin", "binny");

    const resolvedRuntime = await ensureLightweightBaseImage(
      artifactRoot,
      tempRuntimeTag,
    );
    lightweightBaseImage = resolvedRuntime.image;
    runtimeImageOwned = resolvedRuntime.owned;
    const resolvedServer = await resolveServerImage(
      artifactRoot,
      tempServerTag,
    );
    serverImage = resolvedServer.image;
    serverImageOwned = resolvedServer.owned;

    await writeFile(
      path.join(externalProjectDir, "Dockerfile"),
      [
        `FROM ${lightweightBaseImage}`,
        "ENV BINNY_SOURCE_ADAPTER_ENTRY=/app/adapter/dist/index.js",
        "WORKDIR /app",
        "COPY --chown=node:node package.json /app/adapter/package.json",
        "COPY --chown=node:node dist /app/adapter/dist",
        "COPY --chown=node:node node_modules /app/adapter/node_modules",
        "USER node",
        "",
      ].join("\n"),
    );

    await runChecked(
      "docker",
      ["build", "--tag", externalAdapterImage, "."],
      externalProjectDir,
    );
    adapterImageBuilt = true;

    await writeFile(
      path.join(externalProjectDir, "compose.yaml"),
      [
        "services:",
        "  postgres:",
        "    image: postgres:17.11-alpine",
        "    environment:",
        "      POSTGRES_DB: binny",
        "      POSTGRES_USER: binny",
        "      POSTGRES_PASSWORD: binny",
        "    volumes:",
        "      - postgres-data:/var/lib/postgresql/data",
        "    healthcheck:",
        '      test: ["CMD-SHELL", "pg_isready -h 127.0.0.1 -U binny -d binny"]',
        "      interval: 2s",
        "      timeout: 3s",
        "      retries: 30",
        "    restart: unless-stopped",
        "",
        "  server:",
        `    image: ${serverImage}`,
        "    depends_on:",
        "      postgres:",
        "        condition: service_healthy",
        "    environment:",
        "      DATABASE_URL: postgres://binny:binny@postgres:5432/binny",
        "      BINNY_API_URL: http://127.0.0.1:3000",
        "      BINNY_RESOURCE_DIRECTORY: /var/lib/binny/resources",
        "      PORT: 3000",
        "    ports:",
        '      - "3000"',
        "    volumes:",
        "      - bins:/var/lib/binny/bins",
        "      - resource-data:/var/lib/binny/resources",
        "      - /var/run/docker.sock:/var/run/docker.sock",
        "    restart: unless-stopped",
        "",
        "  external-adapter:",
        `    image: ${externalAdapterImage}`,
        "    depends_on:",
        "      server:",
        "        condition: service_started",
        "    environment:",
        "      BINNY_API_URL: http://server:3000",
        "      BINNY_RUNTIME_CONTROL_URL: http://external-adapter:8080",
        "      BINNY_BIN_ID: external-demo-bin",
        "      BINNY_RUNTIME_PORT: 8080",
        "      BINNY_RUNTIME_ENVIRONMENT: lightweight",
        "    labels:",
        '      io.binny.managed-runtime: "true"',
        "    restart: unless-stopped",
        "",
        "  external-adapter-bad-control:",
        `    image: ${externalAdapterImage}`,
        "    profiles: [bad-control]",
        "    depends_on:",
        "      server:",
        "        condition: service_started",
        "    environment:",
        "      BINNY_API_URL: http://server:3000",
        "      BINNY_RUNTIME_CONTROL_URL: http://unreachable-control-host:8080",
        "      BINNY_BIN_ID: external-bad-control-bin",
        "      BINNY_RUNTIME_PORT: 8080",
        "      BINNY_RUNTIME_ENVIRONMENT: lightweight",
        "    labels:",
        '      io.binny.managed-runtime: "true"',
        '    restart: "no"',
        "",
        "volumes:",
        "  postgres-data:",
        "  bins:",
        "  resource-data:",
        "",
        "networks:",
        "  default:",
        "    ipam:",
        "      config:",
        `        - subnet: ${subnet}`,
        "",
      ].join("\n"),
    );

    const composeArgs = [
      "compose",
      "--project-name",
      projectName,
      "--file",
      path.join(externalProjectDir, "compose.yaml"),
    ];

    await runChecked(
      "docker",
      [...composeArgs, "up", "--detach"],
      externalProjectDir,
    );
    composeStarted = true;

    const portResult = await runChecked(
      "docker",
      [...composeArgs, "port", "server", "3000"],
      externalProjectDir,
    );
    const portMatch = /:(\d+)$/u.exec(portResult.stdout.trim());
    assert.ok(portMatch !== null, `Invalid server port: ${portResult.stdout}`);
    const apiUrl = `http://${publishedHostAddress()}:${portMatch[1]!}`;

    const cli = (args: readonly string[]): Promise<ProcessResult> =>
      run(cliBin, [...args, "--url", apiUrl], cliConsumerDir);

    type BinDetails = {
      readonly id: string;
      readonly sourceAdapterId: string;
      readonly config: Readonly<Record<string, unknown>>;
      readonly execution: {
        readonly status: string;
        readonly phase?: string;
        readonly runtimeId?: string;
      };
      readonly runtimeSleep: { readonly idleTimeoutSeconds: number | null };
    };

    type BinConfigSchemaDiscovery = {
      readonly sourceAdapterId: string;
      readonly sourceAdapterVersion: string;
      readonly configSchema: Readonly<Record<string, unknown>>;
    };

    const waitForBinRegistration = async (
      binId: string,
      timeoutMs = 90_000,
    ): Promise<BinDetails> => {
      const deadline = Date.now() + timeoutMs;
      let lastMessage = "No response from bin get";
      while (Date.now() < deadline) {
        const result = await cli(["bin", "get", binId]);
        if (result.code === 0) {
          return cliData<BinDetails>(result, "found");
        }
        lastMessage = result.stderr || result.stdout;
        await delay(250);
      }
      throw new Error(
        `Timed out waiting for bin ${binId} registration: ${lastMessage}`,
      );
    };

    const waitForBinStatus = async (
      binId: string,
      expectedStatus: string,
      expectedPhase?: string,
      timeoutMs = 90_000,
    ): Promise<BinDetails> => {
      const deadline = Date.now() + timeoutMs;
      let lastMessage = "No response from bin get";
      while (Date.now() < deadline) {
        const result = await cli(["bin", "get", binId]);
        if (result.code === 0) {
          const bin = cliData<BinDetails>(result, "found");
          lastMessage = JSON.stringify(bin.execution);
          if (
            bin.execution.status === expectedStatus &&
            (expectedPhase === undefined ||
              bin.execution.phase === expectedPhase)
          ) {
            return bin;
          }
        } else {
          lastMessage = result.stderr || result.stdout;
        }
        await delay(250);
      }
      throw new Error(
        `Timed out waiting for bin ${binId} status=${expectedStatus}${expectedPhase === undefined ? "" : ` phase=${expectedPhase}`}: ${lastMessage}`,
      );
    };

    const registeredBin = await waitForBinRegistration("external-demo-bin");
    assert.equal(registeredBin.sourceAdapterId, "external-demo-feed");
    assert.equal(registeredBin.execution.status, "incompatible");

    const configSchemaDiscovery = cliData<BinConfigSchemaDiscovery>(
      await cli(["bin", "config-schema", "external-demo-bin"]),
      "discovered",
    );
    assert.equal(configSchemaDiscovery.sourceAdapterId, "external-demo-feed");
    assert.equal(configSchemaDiscovery.sourceAdapterVersion, "0.1.0");

    // Verify invalid persistent configuration is rejected with locatable path.
    const invalidConfigResult = await cli([
      "bin",
      "update",
      "external-demo-bin",
      "--config",
      JSON.stringify({ feedTitle: "forbidden", topic: "sdk-acceptance" }),
    ]);
    const invalidConfigFailure = cliFailure(invalidConfigResult);
    assert.equal(invalidConfigFailure.code, "invalid_configuration");
    assert.deepEqual(invalidConfigFailure.path, ["config", "feedTitle"]);

    // Verify valid persistent configuration succeeds and brings the runtime online.
    const validConfig = cliData<BinDetails>(
      await cli([
        "bin",
        "update",
        "external-demo-bin",
        "--config",
        JSON.stringify({
          feedTitle: "External Demo Feed",
          topic: "sdk-acceptance",
        }),
      ]),
      "updated",
    );
    assert.deepEqual(validConfig.config, {
      feedTitle: "External Demo Feed",
      topic: "sdk-acceptance",
    });
    await waitForBinStatus("external-demo-bin", "online");

    type TriggerResult = { readonly runId: string; readonly status: string };
    type RunDetails = {
      readonly runId: string;
      readonly status: string;
      readonly result?: {
        readonly output?: unknown;
        readonly commits: readonly {
          readonly commitId: string;
          readonly items: readonly { readonly itemId: string }[];
        }[];
      };
    };

    const waitForRunCompletion = async (
      binId: string,
      runId: string,
      timeoutMs = 45_000,
    ): Promise<RunDetails> => {
      const deadline = Date.now() + timeoutMs;
      let latest: RunDetails | undefined;
      while (Date.now() < deadline) {
        latest = cliData<RunDetails>(
          await cli(["run", "get", binId, runId]),
          "found",
        );
        if (latest.status === "completed" || latest.status === "failed") {
          return latest;
        }
        await delay(200);
      }
      throw new Error(
        `Timed out waiting for run ${runId} to complete: ${JSON.stringify(latest)}`,
      );
    };

    // Execute check action.
    const checkTrigger = cliData<TriggerResult>(
      await cli([
        "run",
        "trigger",
        "external-demo-bin",
        "check",
        "--params",
        "{}",
      ]),
      "triggered",
    );
    const checkRun = await waitForRunCompletion(
      "external-demo-bin",
      checkTrigger.runId,
    );
    assert.equal(checkRun.status, "completed");
    assert.deepEqual(checkRun.result?.output, {
      available: true,
      topic: "sdk-acceptance",
    });

    // Execute collect action (archives item + media resource).
    const collectTrigger = cliData<TriggerResult>(
      await cli([
        "run",
        "trigger",
        "external-demo-bin",
        "collect",
        "--params",
        "{}",
      ]),
      "triggered",
    );
    const collectRun = await waitForRunCompletion(
      "external-demo-bin",
      collectTrigger.runId,
    );
    assert.equal(collectRun.status, "completed");
    const collectOutput = collectRun.result?.output as {
      readonly archivedTitle: string;
      readonly resourceId: string;
    };
    assert.equal(collectOutput.archivedTitle, "External Demo Feed Entry");
    assert.ok(collectOutput.resourceId.length > 0);
    const archivedItemId = collectRun.result?.commits[0]?.items[0]?.itemId;
    assert.ok(archivedItemId !== undefined);

    // Search archive with extension filter and verify summaryExtensions.
    const searchPage = cliData<{
      readonly results: readonly {
        readonly itemId: string;
        readonly title: string | null;
        readonly matches: readonly {
          readonly binId: string;
          readonly summaryExtensions?: Readonly<Record<string, unknown>>;
        }[];
      }[];
    }>(
      await cli([
        "archive",
        "search",
        "--query",
        JSON.stringify({
          bins: ["external-demo-bin"],
          text: { in: "both", groups: [["External"]] },
          extensions: {
            sourceAdapterId: "external-demo-feed",
            filters: { topic: { op: "eq", value: "sdk-acceptance" } },
          },
        }),
      ]),
      "found",
    );
    const searchHit = searchPage.results.find(
      ({ itemId }) => itemId === archivedItemId,
    );
    assert.ok(
      searchHit !== undefined,
      "Archive search must return collected item.",
    );
    assert.equal(searchHit.title, "External Demo Feed Entry");
    assert.deepEqual(searchHit.matches[0]?.summaryExtensions, {
      topic: "sdk-acceptance",
    });

    // Read archived item back and verify media resource reference.
    const archivedItem = cliData<{
      readonly views: readonly {
        readonly binId: string;
        readonly state: {
          readonly title: string | null;
          readonly extensions: Readonly<Record<string, unknown>>;
          readonly body?: { readonly html?: string; readonly text?: string };
          readonly resources: readonly { readonly resourceId: string }[];
        };
      }[];
    }>(
      await cli([
        "archive",
        "item",
        archivedItemId,
        "--bin",
        "external-demo-bin",
      ]),
      "found",
    );
    const view = archivedItem.views.find(
      ({ binId }) => binId === "external-demo-bin",
    );
    assert.ok(view !== undefined);
    assert.equal(view.state.title, "External Demo Feed Entry");
    assert.deepEqual(view.state.extensions, {
      topic: "sdk-acceptance",
      sourceKind: "external-demo",
    });
    assert.ok(
      view.state.body?.html?.includes(
        `binny://resource/${collectOutput.resourceId}`,
      ),
    );
    assert.deepEqual(view.state.resources, [
      { resourceId: collectOutput.resourceId },
    ]);

    // Enable immediate idle sleep and verify container transitions to exited/sleeping.
    const sleepConfig = cliData<BinDetails>(
      await cli([
        "bin",
        "update",
        "external-demo-bin",
        "--idle-timeout-seconds",
        "0",
      ]),
      "updated",
    );
    assert.equal(sleepConfig.runtimeSleep.idleTimeoutSeconds, 0);

    const sleepingBin = await waitForBinStatus(
      "external-demo-bin",
      "sleeping",
      "sleeping",
    );
    assert.equal(sleepingBin.execution.phase, "sleeping");

    const adapterContainerId = (
      await runChecked(
        "docker",
        [...composeArgs, "ps", "--all", "--quiet", "external-adapter"],
        externalProjectDir,
      )
    ).stdout.trim();
    assert.ok(adapterContainerId.length > 0);
    const inspectedState = JSON.parse(
      (
        await runChecked(
          "docker",
          ["inspect", "--format", "{{json .State}}", adapterContainerId],
          externalProjectDir,
        )
      ).stdout,
    ) as { readonly Status: string; readonly ExitCode: number };
    assert.equal(inspectedState.Status, "exited");
    assert.equal(inspectedState.ExitCode, 0);

    // Trigger action while sleeping and verify automatic on-demand wake + completion.
    // Extend idle timeout before waking so the container remains online for status verification.
    const extendedSleepConfig = cliData<BinDetails>(
      await cli([
        "bin",
        "update",
        "external-demo-bin",
        "--idle-timeout-seconds",
        "60",
      ]),
      "updated",
    );
    assert.equal(extendedSleepConfig.runtimeSleep.idleTimeoutSeconds, 60);
    const wakeCheckTrigger = cliData<TriggerResult>(
      await cli([
        "run",
        "trigger",
        "external-demo-bin",
        "check",
        "--params",
        "{}",
      ]),
      "triggered",
    );
    const wakeCheckRun = await waitForRunCompletion(
      "external-demo-bin",
      wakeCheckTrigger.runId,
      60_000,
    );
    assert.equal(wakeCheckRun.status, "completed");
    await waitForBinStatus("external-demo-bin", "online");

    // Verify misconfigured BINNY_RUNTIME_CONTROL_URL fails ownership with locatable URL diagnostic.
    await runChecked(
      "docker",
      [
        ...composeArgs,
        "--profile",
        "bad-control",
        "up",
        "--detach",
        "external-adapter-bad-control",
      ],
      externalProjectDir,
    );
    const badContainerId = (
      await runChecked(
        "docker",
        [
          ...composeArgs,
          "ps",
          "--all",
          "--quiet",
          "external-adapter-bad-control",
        ],
        externalProjectDir,
      )
    ).stdout.trim();
    assert.ok(badContainerId.length > 0);

    const exitDeadline = Date.now() + 30_000;
    let badExited = false;
    while (Date.now() < exitDeadline) {
      const state = JSON.parse(
        (
          await runChecked(
            "docker",
            ["inspect", "--format", "{{json .State}}", badContainerId],
            externalProjectDir,
          )
        ).stdout,
      ) as { readonly Status: string; readonly ExitCode: number };
      if (state.Status === "exited") {
        assert.notEqual(state.ExitCode, 0);
        badExited = true;
        break;
      }
      await delay(250);
    }
    assert.equal(
      badExited,
      true,
      "Expected misconfigured control URL container to exit on ownership failure.",
    );

    const badLogs = (
      await runChecked("docker", ["logs", badContainerId], externalProjectDir)
    ).stderr;
    assert.match(badLogs, /runtime_configuration_validation_unavailable/u);
    assert.match(
      badLogs,
      /http:\/\/unreachable-control-host:8080\/internal\/configuration\/validate/u,
    );

    const brokenBinLookup = await cli([
      "bin",
      "get",
      "external-bad-control-bin",
    ]);
    const brokenFailure = cliFailure(brokenBinLookup);
    assert.equal(brokenFailure.code, "bin_not_found");
  } finally {
    if (composeStarted) {
      await run(
        "docker",
        [
          "compose",
          "--project-name",
          projectName,
          "--file",
          path.join(externalProjectDir, "compose.yaml"),
          "--profile",
          "bad-control",
          "down",
          "--volumes",
          "--remove-orphans",
        ],
        externalProjectDir,
      ).catch(() => undefined);
    }
    if (adapterImageBuilt) {
      await run(
        "docker",
        ["image", "rm", "--force", externalAdapterImage],
        tempRoot,
      ).catch(() => undefined);
    }
    if (runtimeImageOwned) {
      await run(
        "docker",
        ["image", "rm", "--force", lightweightBaseImage],
        tempRoot,
      ).catch(() => undefined);
    }
    if (serverImageOwned) {
      await run(
        "docker",
        ["image", "rm", "--force", serverImage],
        tempRoot,
      ).catch(() => undefined);
    }
    await rm(tempRoot, { recursive: true, force: true });
  }
}
