import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

type ProcessResult = {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
};

type ConsumerOptions = {
  readonly artifactRoot: string;
};

export type CliRunOptions = {
  readonly apiUrl?: string;
  readonly environmentApiUrl?: string | null;
  readonly stdin?: string;
  /** Run the installed binary from this directory; defaults to the consumer root. */
  readonly cwd?: string;
};

export type IsolatedCliConsumer = {
  /** Absolute path to the packed CLI candidate tarball inside the temporary root. */
  readonly cliTarballPath: string;
  readonly run: (
    args: readonly string[],
    options?: CliRunOptions,
  ) => Promise<ProcessResult>;
  readonly verifyOfflineSchema: () => Promise<void>;
  readonly verifyRemoteUrlSelection: (apiUrl: string) => Promise<void>;
  readonly close: () => Promise<void>;
};

function run(
  command: string,
  args: readonly string[],
  cwd: string,
  environment?: Readonly<Record<string, string>>,
  stdin?: string,
): Promise<ProcessResult> {
  return new Promise((resolveResult, reject) => {
    const child = spawn(command, [...args], {
      cwd,
      env: environment ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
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
    if (stdin === undefined) child.stdin.end();
    else child.stdin.end(stdin);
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
  environment?: Readonly<Record<string, string>>,
): Promise<ProcessResult> {
  const result = await run(command, args, cwd, environment);
  assert.equal(
    result.code,
    0,
    `${command} ${args.join(" ")} failed\n${result.stdout}${result.stderr}`,
  );
  return result;
}

async function packPackage(
  artifactRoot: string,
  packageDirectory: string,
  artifactDirectory: string,
): Promise<string> {
  const before = new Set(await readdir(artifactDirectory));
  await runChecked(
    "pnpm",
    ["pack", "--pack-destination", artifactDirectory],
    path.join(artifactRoot, packageDirectory),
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

async function packageVersion(packageDirectory: string): Promise<string> {
  const manifest = JSON.parse(
    await readFile(path.join(packageDirectory, "package.json"), "utf8"),
  ) as { readonly version?: unknown };
  if (typeof manifest.version !== "string") {
    throw new Error(`${packageDirectory}/package.json is missing a version.`);
  }
  return manifest.version;
}

function consumerEnvironment(
  nodeDirectory: string,
  apiUrl: string | null,
): Record<string, string> {
  const environment = Object.fromEntries(
    Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  );
  environment.PATH = [nodeDirectory, environment.PATH]
    .filter((entry) => entry !== undefined)
    .join(path.delimiter);
  if (apiUrl === null) delete environment.BINNY_API_URL;
  else environment.BINNY_API_URL = apiUrl;
  return environment;
}

async function rootNodeVersion(artifactRoot: string): Promise<string> {
  const root = JSON.parse(
    await readFile(path.join(artifactRoot, "package.json"), "utf8"),
  ) as {
    readonly devEngines?: {
      readonly runtime?: {
        readonly name?: string;
        readonly version?: string;
      };
    };
  };
  const runtime = root.devEngines?.runtime;
  assert.equal(runtime?.name, "node");
  const version = runtime.version;
  assert.ok(version, "The workspace must pin its Node.js runtime.");
  assert.match(version, /^26\.\d+\.\d+$/u);
  return version;
}

async function installConsumer(
  temporaryRoot: string,
  runtimeProject: string,
  nodeVersion: string,
  packageArtifacts: Readonly<Record<string, string>>,
) {
  const consumerDirectory = path.join(
    temporaryRoot,
    `consumer-node-${nodeVersion}`,
  );
  await mkdir(consumerDirectory);

  const nodeExecutable = await runChecked(
    "pnpm",
    ["exec", "node", "--print", "process.execPath"],
    runtimeProject,
  );
  const nodeDirectory = path.dirname(nodeExecutable.stdout.trim());
  const offlineEnvironment = consumerEnvironment(
    nodeDirectory,
    "http://127.0.0.1:1",
  );
  const actualVersion = await runChecked(
    "node",
    ["--version"],
    consumerDirectory,
    offlineEnvironment,
  );
  assert.equal(actualVersion.stdout.trim(), `v${nodeVersion}`);

  const dependencies = Object.fromEntries(
    Object.entries(packageArtifacts).map(([name, artifact]) => [
      name,
      `file:${path.relative(consumerDirectory, artifact)}`,
    ]),
  );
  await writeFile(
    path.join(consumerDirectory, "package.json"),
    JSON.stringify(
      {
        name: "binny-installed-cli-consumer",
        version: "0.0.0",
        private: true,
        type: "module",
        dependencies,
      },
      null,
      2,
    ) + "\n",
  );
  await runChecked(
    "npm",
    ["install", "--omit=dev", "--no-audit", "--no-fund"],
    consumerDirectory,
    offlineEnvironment,
  );
  return {
    consumerDirectory,
    binary: path.join(consumerDirectory, "node_modules", ".bin", "binny"),
    nodeDirectory,
    nodeVersion,
    offlineEnvironment,
  };
}

export async function createIsolatedCliConsumer({
  artifactRoot,
}: ConsumerOptions): Promise<IsolatedCliConsumer> {
  const temporaryRoot = await mkdtemp(
    path.join(tmpdir(), "binny-installed-cli-consumer-"),
  );
  const artifactDirectory = path.join(temporaryRoot, "artifacts");
  let closed = false;

  try {
    await mkdir(artifactDirectory);
    const packageDirectories = {
      "@boringparts/binny": path.join(artifactRoot, "apps/cli"),
      "@binny/api": path.join(artifactRoot, "packages/api"),
      "@binny/contracts": path.join(artifactRoot, "packages/contracts"),
    };
    const configuredCliTarball = process.env.BINNY_CLI_TARBALL_PATH;
    const packageArtifacts = {} as Record<
      keyof typeof packageDirectories,
      string
    >;
    for (const [name, directory] of Object.entries(packageDirectories)) {
      if (
        name === "@boringparts/binny" &&
        configuredCliTarball !== undefined &&
        configuredCliTarball.trim() !== ""
      ) {
        packageArtifacts[name] = path.resolve(configuredCliTarball.trim());
        continue;
      }
      packageArtifacts[name as keyof typeof packageDirectories] =
        await packPackage(
          artifactRoot,
          path.relative(artifactRoot, directory),
          artifactDirectory,
        );
    }
    const cliTarballPath = packageArtifacts["@boringparts/binny"];
    const node24 = await installConsumer(
      temporaryRoot,
      packageDirectories["@boringparts/binny"],
      "24.0.0",
      packageArtifacts,
    );
    // Install only the public CLI on Node 26 to check its runtime dependencies in isolation.
    const node26 = await installConsumer(
      temporaryRoot,
      artifactRoot,
      await rootNodeVersion(artifactRoot),
      { "@boringparts/binny": cliTarballPath },
    );
    const { binary, consumerDirectory, nodeDirectory } = node24;

    const verifyInstalledPackageManifest = async (
      targetConsumerDirectory: string,
      name: keyof typeof packageDirectories,
      directory: string,
    ): Promise<void> => {
      const installedManifestPath = path.join(
        targetConsumerDirectory,
        "node_modules",
        ...name.split("/"),
        "package.json",
      );
      const installedManifest = JSON.parse(
        await readFile(installedManifestPath, "utf8"),
      ) as {
        readonly name?: unknown;
        readonly version?: unknown;
        readonly homepage?: unknown;
        readonly bugs?: { readonly url?: unknown };
        readonly repository?: { readonly url?: unknown };
        readonly engines?: { readonly node?: string };
        readonly bin?: Readonly<Record<string, string>>;
        readonly dependencies?: Readonly<Record<string, string>>;
        readonly devDependencies?: Readonly<Record<string, string>>;
        readonly optionalDependencies?: Readonly<Record<string, string>>;
        readonly peerDependencies?: Readonly<Record<string, string>>;
      };
      const declaredDependencies = [
        ...Object.values(installedManifest.dependencies ?? {}),
        ...Object.values(installedManifest.devDependencies ?? {}),
        ...Object.values(installedManifest.optionalDependencies ?? {}),
        ...Object.values(installedManifest.peerDependencies ?? {}),
      ];
      for (const dependency of declaredDependencies) {
        assert.ok(
          !dependency.startsWith("workspace:") &&
            !dependency.startsWith("link:"),
          `Packed ${name} still declares the workspace dependency ${dependency}.`,
        );
      }
      assert.equal(installedManifest.name, name);
      assert.equal(installedManifest.version, await packageVersion(directory));
      if (name === "@boringparts/binny") {
        assert.equal(
          installedManifest.homepage,
          "https://github.com/boringparts/binny",
        );
        assert.equal(
          installedManifest.bugs?.url,
          "https://github.com/boringparts/binny/issues",
        );
        assert.equal(
          installedManifest.repository?.url,
          "git+https://github.com/boringparts/binny.git",
        );
        assert.deepEqual(installedManifest.bin, { binny: "./dist/cli.js" });
        assert.equal(installedManifest.engines?.node, ">=24.0.0");
        assert.deepEqual(
          Object.keys(installedManifest.dependencies ?? {}).sort(),
          ["@boringparts/cli-contract", "zod"],
        );
        const packageFiles = await readdir(path.dirname(installedManifestPath));
        assert.ok(
          !packageFiles.some((file) => /^readme(?:\.|$)/iu.test(file)),
          "The published Binny package must omit a README.",
        );
        const changelog = await readFile(
          path.join(path.dirname(installedManifestPath), "CHANGELOG.md"),
          "utf8",
        );
        assert.match(
          changelog,
          /^## 0\.6\.0$/mu,
          "The published Binny package must include the 0.6.0 changelog.",
        );
      }
    };

    for (const [name, directory] of Object.entries(packageDirectories)) {
      await verifyInstalledPackageManifest(
        consumerDirectory,
        name as keyof typeof packageDirectories,
        directory,
      );
    }
    await verifyInstalledPackageManifest(
      node26.consumerDirectory,
      "@boringparts/binny",
      packageDirectories["@boringparts/binny"],
    );
    const node26Scopes = await readdir(
      path.join(node26.consumerDirectory, "node_modules"),
    );
    assert.equal(
      node26Scopes.includes("@binny"),
      false,
      "Node 26 isolated consumer must not contain workspace @binny packages.",
    );

    await runChecked(
      "pnpm",
      [
        "--filter",
        "@binny/api",
        "run",
        "prepare:client-consumer",
        consumerDirectory,
      ],
      artifactRoot,
    );
    await writeFile(
      path.join(consumerDirectory, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            // Type-check the installed package exports with the workspace source condition disabled.
            customConditions: [],
            rootDir: ".",
            outDir: "dist-consumer",
            skipLibCheck: false,
            types: [],
          },
          include: ["client-types.ts"],
        },
        null,
        2,
      ) + "\n",
    );
    await runChecked(
      path.join(artifactRoot, "node_modules/.bin/tsc"),
      ["-p", "tsconfig.json", "--noEmit", "--pretty", "false"],
      consumerDirectory,
    );

    const cliVersion = await packageVersion(
      packageDirectories["@boringparts/binny"],
    );

    async function verifyConsumerOfflineSchema({
      binary,
      consumerDirectory,
      offlineEnvironment,
    }: Awaited<ReturnType<typeof installConsumer>>): Promise<void> {
      const version = await runChecked(
        binary,
        ["--version"],
        consumerDirectory,
        offlineEnvironment,
      );
      assert.match(
        version.stdout,
        new RegExp(`binny ${cliVersion.replaceAll(".", "\\.")}`, "u"),
      );
      const serviceInfoHelp = await runChecked(
        binary,
        ["service", "info", "--help"],
        consumerDirectory,
        offlineEnvironment,
      );
      assert.match(serviceInfoHelp.stdout, /--url/u);

      const rootHelp = await runChecked(
        binary,
        ["--help"],
        consumerDirectory,
        offlineEnvironment,
      );
      assert.match(rootHelp.stdout, /--schema/u);
      assert.match(rootHelp.stdout, /binny contract/u);

      const directory = await runChecked(
        binary,
        ["--schema"],
        consumerDirectory,
        offlineEnvironment,
      );
      const listed = JSON.parse(directory.stdout) as {
        readonly kind: string;
        readonly schemaVersion: string;
        readonly name: string;
        readonly children: readonly {
          readonly path: readonly string[];
          readonly kind: string;
          readonly nextArgv: readonly string[];
        }[];
      };
      assert.equal(listed.kind, "directory");
      assert.equal(listed.schemaVersion, "6");
      assert.equal(listed.name, "binny");
      assert.ok(
        listed.children.some(
          ({ path, kind }) => path.join(" ") === "archive" && kind === "group",
        ),
      );
      assert.ok(
        listed.children.some(
          ({ path, kind }) =>
            path.join(" ") === "contract" && kind === "command",
        ),
      );
      const archiveDirectory = await runChecked(
        binary,
        ["archive", "--schema"],
        consumerDirectory,
        offlineEnvironment,
      );
      const archiveChildren = JSON.parse(archiveDirectory.stdout) as {
        readonly children: readonly { readonly path: readonly string[] }[];
      };
      assert.ok(
        archiveChildren.children.some(
          ({ path }) => path.join(" ") === "archive search",
        ),
      );
      const serviceDirectory = await runChecked(
        binary,
        ["service", "--schema"],
        consumerDirectory,
        offlineEnvironment,
      );
      const serviceChildren = JSON.parse(serviceDirectory.stdout) as {
        readonly children: readonly { readonly path: readonly string[] }[];
      };
      assert.ok(
        serviceChildren.children.some(
          ({ path }) => path.join(" ") === "service query-contract",
        ),
      );

      const selected = await runChecked(
        binary,
        ["archive", "search", "--schema"],
        consumerDirectory,
        offlineEnvironment,
      );
      const summary = JSON.parse(selected.stdout) as {
        readonly kind: string;
        readonly path: readonly string[];
        readonly outputs: { readonly default: string };
      };
      assert.equal(summary.kind, "summary");
      assert.deepEqual(summary.path, ["archive", "search"]);
      assert.equal(summary.outputs.default, "structured");
      assert.doesNotMatch(selected.stdout, /inputSchema|outputSchema/u);

      const catalogFull = await runChecked(
        binary,
        ["contract"],
        consumerDirectory,
        offlineEnvironment,
      );
      const catalog = JSON.parse(catalogFull.stdout) as {
        readonly schemaVersion: string;
        readonly kind: string;
        readonly variant: string;
        readonly data: {
          readonly grammar: {
            readonly root: { readonly name: string };
            readonly nodes: readonly { readonly id: string }[];
          };
          readonly manifest: {
            readonly schemaVersion: string;
            readonly commands: Readonly<Record<string, unknown>>;
            readonly usageFailure: { readonly wire: unknown };
          };
        };
      };
      assert.equal(catalog.schemaVersion, "3");
      assert.equal(catalog.kind, "data");
      assert.equal(catalog.variant, "exported");
      assert.equal(catalog.data.grammar.root.name, "binny");
      assert.ok(
        catalog.data.grammar.nodes.some(({ id }) => id === "archiveSearch"),
      );
      assert.equal(catalog.data.manifest.schemaVersion, "6");
      assert.ok("archiveSearch" in catalog.data.manifest.commands);
      assert.ok("binConfigSchema" in catalog.data.manifest.commands);
      assert.notEqual(catalog.data.manifest.usageFailure.wire, undefined);
      assert.ok(catalogFull.stdout.length > directory.stdout.length * 10);

      const detail = await runChecked(
        binary,
        ["archive", "search", "--schema=input"],
        consumerDirectory,
        offlineEnvironment,
      );
      const input = JSON.parse(detail.stdout) as {
        readonly kind: string;
        readonly input: {
          readonly inputSchema: {
            readonly properties: Readonly<
              Record<string, { readonly type?: string }>
            >;
          };
        };
      };
      assert.equal(input.kind, "input");
      assert.equal(input.input.inputSchema.properties.query?.type, "string");

      const unknown = await run(
        binary,
        ["archive", "search", "--schema=records:structured"],
        consumerDirectory,
        offlineEnvironment,
      );
      assert.equal(unknown.code, 2, unknown.stdout + unknown.stderr);
      const failure = JSON.parse(unknown.stderr) as {
        readonly schemaVersion: string;
        readonly kind: string;
        readonly issues: readonly { readonly code: string }[];
      };
      assert.equal(failure.schemaVersion, "3");
      assert.equal(failure.kind, "usageFailure");
      assert.ok(
        failure.issues.some(({ code }) => code === "invalidSchemaQuery"),
      );
    }

    const invoke = async (
      args: readonly string[],
      options: CliRunOptions = {},
    ): Promise<ProcessResult> => {
      assert.equal(closed, false, "The CLI consumer is already closed.");
      const environmentApiUrl =
        options.environmentApiUrl === undefined
          ? "http://127.0.0.1:1"
          : options.environmentApiUrl;
      const invocation =
        options.apiUrl === undefined
          ? [...args]
          : [...args, "--url", options.apiUrl];
      return await run(
        binary,
        invocation,
        options.cwd ?? consumerDirectory,
        consumerEnvironment(nodeDirectory, environmentApiUrl),
        options.stdin,
      );
    };
    return {
      cliTarballPath,
      run: invoke,
      async verifyOfflineSchema() {
        for (const installation of [node24, node26]) {
          await verifyConsumerOfflineSchema(installation);
          process.stdout.write(
            `Packed CLI offline checks passed on Node.js ${installation.nodeVersion}.\n`,
          );
        }
      },
      async verifyRemoteUrlSelection(apiUrl) {
        const explicit = await invoke(["service", "info"], {
          apiUrl,
          environmentApiUrl: "http://127.0.0.1:1",
        });
        assert.equal(
          explicit.code,
          0,
          `An explicit --url must override the invalid environment URL.\n${explicit.stdout}${explicit.stderr}`,
        );
        assert.match(explicit.stdout, /archive\.query-contract/u);
        const serviceInfo = JSON.parse(explicit.stdout) as {
          readonly data: {
            readonly contracts: {
              readonly archiveQuery: { readonly path: string };
            };
            readonly queryContract?: unknown;
          };
        };
        assert.equal(
          serviceInfo.data.contracts.archiveQuery.path,
          "/meta/query",
        );
        assert.equal(Object.hasOwn(serviceInfo.data, "queryContract"), false);

        const metadataResponse = await fetch(apiUrl + "/meta");
        assert.equal(metadataResponse.status, 200);
        const metadata = (await metadataResponse.json()) as {
          readonly product: {
            readonly name: string;
            readonly version: string;
          };
          readonly contracts: {
            readonly archiveQuery: {
              readonly version: number;
              readonly path: string;
            };
          };
        };
        const queryContract = await invoke(
          [
            "service",
            "query-contract",
            "--operation",
            "search",
            "--part",
            "request",
          ],
          { apiUrl },
        );
        assert.equal(
          queryContract.code,
          0,
          `The installed CLI must read the service query contract.\n${queryContract.stdout}${queryContract.stderr}`,
        );
        const contract = JSON.parse(queryContract.stdout) as {
          readonly data: {
            readonly service: {
              readonly name: string;
              readonly version: string;
            };
            readonly queryContract: {
              readonly version: number;
              readonly path: string;
              readonly operations: Readonly<
                Record<
                  string,
                  {
                    readonly requestSchema?: Readonly<Record<string, unknown>>;
                    readonly responseSchema?: unknown;
                  }
                >
              >;
            };
          };
        };
        assert.deepEqual(contract.data.service, metadata.product);
        assert.equal(
          contract.data.queryContract.version,
          metadata.contracts.archiveQuery.version,
        );
        assert.equal(
          contract.data.queryContract.path,
          metadata.contracts.archiveQuery.path,
        );
        assert.deepEqual(Object.keys(contract.data.queryContract.operations), [
          "search",
        ]);
        const searchRequestSchema = JSON.stringify(
          contract.data.queryContract.operations.search?.requestSchema,
        );
        assert.match(searchRequestSchema, /"text"/u);
        assert.match(searchRequestSchema, /"bins"/u);
        assert.equal(
          Object.hasOwn(
            contract.data.queryContract.operations.search ?? {},
            "responseSchema",
          ),
          false,
        );
        const contractText = await invoke(
          [
            "service",
            "query-contract",
            "--operation",
            "search",
            "--part",
            "request",
            "--output",
            "text",
          ],
          { apiUrl },
        );
        assert.equal(contractText.code, 0, contractText.stderr);
        assert.match(contractText.stdout, /Service: Binny /u);
        assert.match(contractText.stdout, /Request schema:/u);

        const environment = await invoke(["service", "info"], {
          environmentApiUrl: apiUrl,
        });
        assert.equal(
          environment.code,
          0,
          `BINNY_API_URL alone must select the service.\n${environment.stdout}${environment.stderr}`,
        );
        assert.match(environment.stdout, /archive\.query-contract/u);

        const wrongExplicitUrl = await invoke(["service", "info"], {
          apiUrl: "http://127.0.0.1:1",
          environmentApiUrl: apiUrl,
        });
        assert.notEqual(
          wrongExplicitUrl.code,
          0,
          "An invalid explicit URL must fail even when BINNY_API_URL is reachable.",
        );

        const unreachableContract = await invoke(
          ["service", "query-contract"],
          {
            apiUrl: "http://127.0.0.1:1",
            environmentApiUrl: apiUrl,
          },
        );
        assert.equal(
          unreachableContract.code,
          1,
          `An unreachable service must produce a connection error.\n${unreachableContract.stdout}${unreachableContract.stderr}`,
        );
        assert.equal(unreachableContract.stdout, "");
        const unreachableFailure = JSON.parse(unreachableContract.stderr) as {
          readonly kind: string;
          readonly data: { readonly code: string };
        };
        assert.equal(unreachableFailure.kind, "failure");
        assert.equal(
          unreachableFailure.data.code,
          "service_metadata_unavailable",
        );
      },
      async close() {
        if (closed) return;
        closed = true;
        await rm(temporaryRoot, { recursive: true, force: true });
      },
    };
  } catch (error) {
    await rm(temporaryRoot, { recursive: true, force: true });
    throw error;
  }
}
