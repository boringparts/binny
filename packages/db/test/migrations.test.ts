import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cp, mkdtemp, readdir, rm } from "node:fs/promises";
import { connect as netConnect } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { sql } from "drizzle-orm";
import { migrate } from "drizzle-orm/node-postgres/migrator";

import {
  archiveCommits,
  binConfigurations,
  connectDatabase,
  manualRuns,
  migrateDatabase,
  runtimeConnections,
  type DatabaseConnection,
} from "../src/index.ts";

const packageRoot = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const migrationsRoot = path.join(packageRoot, "migrations");
const lastV050Migration = "20261121153718_native_vnc_human_sessions";
const containerName = `binny-migrations-${process.pid}-${Date.now()}`;
const postgresImage = "postgres:17.11-alpine";

let containerStarted = false;
let temporaryMigrationsDir: string | undefined;
let connection: DatabaseConnection | undefined;

function runDocker(args: readonly string[]) {
  return spawnSync("docker", args, { encoding: "utf8" });
}

function containerIpAddress(): string {
  const inspected = runDocker([
    "inspect",
    "-f",
    "{{range .NetworkSettings.Networks}}{{.IPAddress}}{{end}}",
    containerName,
  ]);
  assert.equal(
    inspected.status,
    0,
    `Could not inspect the PostgreSQL container:\n${inspected.stderr}`,
  );
  const address = inspected.stdout.trim();
  assert.notEqual(
    address,
    "",
    "The PostgreSQL container has no network address.",
  );
  return address;
}

function canConnect(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = netConnect({ host, port });
    socket.setTimeout(1_000);
    socket.once("connect", () => {
      socket.destroy();
      resolve(true);
    });
    socket.once("error", () => resolve(false));
    socket.once("timeout", () => {
      socket.destroy();
      resolve(false);
    });
  });
}

function waitForPostgres(): number {
  const deadline = Date.now() + 60_000;
  while (Date.now() < deadline) {
    const ready = runDocker([
      "exec",
      containerName,
      "pg_isready",
      "-h",
      "127.0.0.1",
      "-U",
      "binny",
      "-d",
      "binny",
    ]);
    if (ready.status === 0) {
      const published = runDocker(["port", containerName, "5432/tcp"]);
      assert.equal(
        published.status,
        0,
        `Could not read the published PostgreSQL port:\n${published.stderr}`,
      );
      const match = published.stdout.trim().match(/:(\d+)$/u);
      assert.ok(
        match !== null,
        `Unexpected docker port output: ${published.stdout}`,
      );
      return Number(match[1]);
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
  }
  assert.fail("PostgreSQL did not become ready within 60 seconds.");
  throw new Error("Unreachable");
}

async function copyV050Migrations(target: string): Promise<void> {
  const entries = await readdir(migrationsRoot, { withFileTypes: true });
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name > lastV050Migration) continue;
    await cp(
      path.join(migrationsRoot, entry.name),
      path.join(target, entry.name),
      { recursive: true },
    );
  }
}

function manifest(id: string, version: string) {
  return {
    id,
    version,
    description: `${id} definition`,
    configSchema: { type: "object", properties: {} },
    extensionsSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
    actions: {
      check: { description: "Check the definition." },
      collect: { description: "Collect with the definition." },
    },
    environment: {
      browser: { required: false, profileReuseAfterRestart: false },
    },
  };
}

const rssManifest = manifest("rss-atom", "2.0.0");
const linuxdoManifest = manifest("binny.source-adapter-linuxdo", "1.3.0");
const arxivManifest = manifest("arxiv", "1.0.0");

async function insertV050Data(database: DatabaseConnection["database"]) {
  const configs = [
    ["rss", rssManifest, "rss-identity", { threshold: 5 }, "active"],
    [
      "linuxdo-main",
      linuxdoManifest,
      "linuxdo-user",
      { region: "cn", nested: { keep: true } },
      "active",
    ],
    ["arxiv", arxivManifest, "arxiv-identity", {}, "disabled"],
  ] as const;
  for (const [id, stored, identityId, config, status] of configs) {
    await database.execute(sql`
      INSERT INTO "bin_configurations"
        ("id", "source_adapter", "identity_id", "config", "status")
      VALUES (
        ${id},
        ${JSON.stringify(stored)}::jsonb,
        ${identityId},
        ${JSON.stringify(config)}::jsonb,
        ${status}
      )
    `);
  }

  const connections = [
    ["rss", "runtime-rss", rssManifest, { kind: "lightweight" }],
    ["linuxdo-main", "runtime-linuxdo", linuxdoManifest, { kind: "browser" }],
    ["arxiv", "runtime-arxiv", arxivManifest, { kind: "lightweight" }],
  ] as const;
  for (const [binId, runtimeId, stored, environment] of connections) {
    await database.execute(sql`
      INSERT INTO "runtime_connections"
        ("bin_id", "runtime_id", "source_adapter", "environment")
      VALUES (
        ${binId},
        ${runtimeId},
        ${JSON.stringify(stored)}::jsonb,
        ${JSON.stringify(environment)}::jsonb
      )
    `);
  }

  const items = [
    ["00000000-0000-4000-8000-000000000001", "rss", "entry-1"],
    ["00000000-0000-4000-8000-000000000002", "linuxdo", "topic-1"],
    ["00000000-0000-4000-8000-000000000003", "arxiv", "paper-1"],
  ] as const;
  for (const [itemId, namespace, sourceKey] of items) {
    await database.execute(sql`
      INSERT INTO "archive_item" ("item_id", "namespace", "source_key")
      VALUES (${itemId}, ${namespace}, ${sourceKey})
    `);
    const revisionId = itemId.replace(/^0/u, "1");
    await database.execute(sql`
      INSERT INTO "archive_revision"
        ("revision_id", "item_id", "state_hash", "state_data")
      VALUES (
        ${revisionId},
        ${itemId},
        ${"a".repeat(64)},
        ${JSON.stringify({ title: `${namespace} title` })}::jsonb
      )
    `);
  }

  const commits = [
    ["00000000-0000-4000-8000-000000000101", 1n, "rss", "2.0.0"],
    ["00000000-0000-4000-8000-000000000102", 2n, "linuxdo-main", null],
    ["00000000-0000-4000-8000-000000000103", 3n, "arxiv", "1.0.0"],
  ] as const;
  for (const [commitId, archiveSequence, binId, version] of commits) {
    await database.execute(sql`
      INSERT INTO "archive_commit"
        (
          "commit_id",
          "archive_seq",
          "bin_id",
          "source_adapter_version",
          "observed_at",
          "recorded_at"
        )
      VALUES (
        ${commitId},
        ${archiveSequence},
        ${binId},
        ${version},
        '2026-11-01T00:00:00Z',
        '2026-11-01T00:00:00Z'
      )
    `);
  }

  const runs = [
    [
      "00000000-0000-4000-8000-000000000201",
      "rss",
      "rss-identity",
      rssManifest,
      "rss-atom",
      "2.0.0",
    ],
    [
      "00000000-0000-4000-8000-000000000202",
      "linuxdo-main",
      "linuxdo-user",
      linuxdoManifest,
      "binny.source-adapter-linuxdo",
      "1.3.0",
    ],
    [
      "00000000-0000-4000-8000-000000000203",
      "arxiv",
      "arxiv-identity",
      arxivManifest,
      "arxiv",
      "1.0.0",
    ],
  ] as const;
  for (const [
    runId,
    binId,
    identityId,
    snapshot,
    definitionId,
    version,
  ] of runs) {
    await database.execute(sql`
      INSERT INTO "manual_runs"
        (
          "run_id",
          "bin_id",
          "identity_id",
          "source_adapter_snapshot",
          "source_adapter_id",
          "source_adapter_version",
          "action",
          "params",
          "config_snapshot",
          "reference_time",
          "status"
        )
      VALUES (
        ${runId},
        ${binId},
        ${identityId},
        ${JSON.stringify(snapshot)}::jsonb,
        ${definitionId},
        ${version},
        'sync',
        '{}'::jsonb,
        '{"threshold": 5}'::jsonb,
        '2026-11-01T00:00:00Z',
        'completed'
      )
    `);
  }
}

async function readUpgradedData(database: DatabaseConnection["database"]) {
  const configs = await database
    .select({
      id: binConfigurations.id,
      definition: binConfigurations.binDefinition,
      identityId: binConfigurations.identityId,
      config: binConfigurations.config,
      status: binConfigurations.status,
    })
    .from(binConfigurations)
    .orderBy(binConfigurations.id);

  const connections = await database
    .select({
      binId: runtimeConnections.binId,
      definition: runtimeConnections.binDefinition,
      environment: runtimeConnections.environment,
    })
    .from(runtimeConnections)
    .orderBy(runtimeConnections.binId);

  const commits = await database
    .select({
      binId: archiveCommits.binId,
      definitionVersion: archiveCommits.binDefinitionVersion,
    })
    .from(archiveCommits)
    .orderBy(archiveCommits.archiveSequence);

  const runs = await database
    .select({
      binId: manualRuns.binId,
      definitionId: manualRuns.binDefinitionId,
      definitionVersion: manualRuns.binDefinitionVersion,
      snapshot: manualRuns.binDefinitionSnapshot,
      identityId: manualRuns.identityId,
      configSnapshot: manualRuns.configSnapshot,
    })
    .from(manualRuns)
    .orderBy(manualRuns.binId);

  return { configs, connections, commits, runs };
}

void describe("bin definition column migration", () => {
  before(async () => {
    const started = runDocker([
      "run",
      "--detach",
      "--rm",
      "--name",
      containerName,
      "-e",
      "POSTGRES_DB=binny",
      "-e",
      "POSTGRES_USER=binny",
      "-e",
      "POSTGRES_PASSWORD=binny",
      "-p",
      "127.0.0.1::5432",
      postgresImage,
    ]);
    containerStarted = true;
    assert.equal(
      started.status,
      0,
      `Could not start PostgreSQL for the migration test:\n${started.stderr}`,
    );
    const port = waitForPostgres();
    // Some nested Docker setups cannot route published loopback ports. Fall
    // back to the container bridge address while keeping the published mapping
    // as the primary connection path.
    const host = (await canConnect("127.0.0.1", port))
      ? "127.0.0.1"
      : containerIpAddress();
    const databasePort = host === "127.0.0.1" ? port : 5432;
    assert.ok(
      await canConnect(host, databasePort),
      `PostgreSQL is not reachable at ${host}:${String(databasePort)}.`,
    );
    connection = connectDatabase(
      `postgres://binny:binny@${host}:${String(databasePort)}/binny`,
    );
  });

  after(async () => {
    await connection?.close();
    if (containerStarted) {
      runDocker(["rm", "--force", containerName]);
    }
    if (temporaryMigrationsDir !== undefined) {
      await rm(temporaryMigrationsDir, { recursive: true, force: true });
    }
  });

  void it("upgrades a populated 0.5.0 database in place and stays idempotent", async () => {
    assert.ok(connection !== undefined);
    const database = connection.database;

    temporaryMigrationsDir = await mkdtemp(
      path.join(tmpdir(), "binny-v050-migrations-"),
    );
    await copyV050Migrations(temporaryMigrationsDir);
    await migrate(database, {
      migrationsFolder: temporaryMigrationsDir,
    });
    await insertV050Data(database);

    await migrateDatabase(database);
    const upgraded = await readUpgradedData(database);

    assert.deepEqual(
      upgraded.configs.map(({ id, definition, identityId, status }) => ({
        id,
        definitionId: (definition as { id: string }).id,
        identityId,
        status,
      })),
      [
        {
          id: "arxiv",
          definitionId: "arxiv",
          identityId: "arxiv-identity",
          status: "disabled",
        },
        {
          id: "linuxdo-main",
          definitionId: "linuxdo",
          identityId: "linuxdo-user",
          status: "active",
        },
        {
          id: "rss",
          definitionId: "rss",
          identityId: "rss-identity",
          status: "active",
        },
      ],
    );
    const linuxdoConfig = upgraded.configs.find(
      ({ id }) => id === "linuxdo-main",
    );
    assert.deepEqual(linuxdoConfig?.config, {
      region: "cn",
      nested: { keep: true },
    });
    const rssConfig = upgraded.configs.find(({ id }) => id === "rss");
    assert.ok(rssConfig !== undefined);
    const rssDefinition = rssConfig.definition as {
      version: string;
      actions: { check: { description: string } };
    };
    assert.equal(rssDefinition.version, "2.0.0");
    assert.equal(
      rssDefinition.actions.check.description,
      "Check the definition.",
    );

    assert.deepEqual(
      upgraded.connections.map(({ binId, definition, environment }) => ({
        binId,
        definitionId: (definition as { id: string }).id,
        environment,
      })),
      [
        {
          binId: "arxiv",
          definitionId: "arxiv",
          environment: { kind: "lightweight" },
        },
        {
          binId: "linuxdo-main",
          definitionId: "linuxdo",
          environment: { kind: "browser" },
        },
        {
          binId: "rss",
          definitionId: "rss",
          environment: { kind: "lightweight" },
        },
      ],
    );

    assert.deepEqual(
      upgraded.commits.map(({ binId, definitionVersion }) => ({
        binId,
        definitionVersion,
      })),
      [
        { binId: "rss", definitionVersion: "2.0.0" },
        { binId: "linuxdo-main", definitionVersion: null },
        { binId: "arxiv", definitionVersion: "1.0.0" },
      ],
    );

    assert.deepEqual(
      upgraded.runs.map(
        ({
          binId,
          definitionId,
          definitionVersion,
          snapshot,
          identityId,
          configSnapshot,
        }) => ({
          binId,
          definitionId,
          definitionVersion,
          snapshotId: (snapshot as { id: string }).id,
          identityId,
          configSnapshot,
        }),
      ),
      [
        {
          binId: "arxiv",
          definitionId: "arxiv",
          definitionVersion: "1.0.0",
          snapshotId: "arxiv",
          identityId: "arxiv-identity",
          configSnapshot: { threshold: 5 },
        },
        {
          binId: "linuxdo-main",
          definitionId: "linuxdo",
          definitionVersion: "1.3.0",
          snapshotId: "linuxdo",
          identityId: "linuxdo-user",
          configSnapshot: { threshold: 5 },
        },
        {
          binId: "rss",
          definitionId: "rss",
          definitionVersion: "2.0.0",
          snapshotId: "rss",
          identityId: "rss-identity",
          configSnapshot: { threshold: 5 },
        },
      ],
    );

    await migrateDatabase(database);
    assert.deepEqual(await readUpgradedData(database), upgraded);
  });
});
