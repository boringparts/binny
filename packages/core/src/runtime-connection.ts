import { isDeepStrictEqual } from "node:util";

import {
  binDefinitionManifestStoredSchema,
  jsonObjectSchema,
  runtimeDisconnectInputSchema,
  runtimeEnvironmentSchema,
  runtimeEnvironmentStoredSchema,
  runtimeHeartbeatInputSchema,
  runtimeHeartbeatTimeoutMs,
  runtimeOwnershipClaimInputSchema,
  runtimeStateQuerySchema,
  runtimeStateUpdateInputSchema,
  runtimeSourceStateSnapshotSchema,
  runtimeProtocolVersion,
  type SourceStateSnapshot,
  type BinError,
  type BinOperation,
  type BinManifest,
  type JsonObject,
  type RuntimeConnectionOperations,
  type RuntimeEnvironment,
  type RuntimeExecution,
  type RuntimeHeartbeatResult,
  type RuntimeHeartbeatInput,
} from "@binny/contracts";
import {
  binConfigurations,
  manualRuns,
  runtimeConnections,
  runtimeContainers,
  type Database,
  type Transaction,
} from "@binny/db";
import { and, eq, sql } from "drizzle-orm";

import { validateBinDefinitionConfiguration } from "./bin-configuration.ts";
import { applyRuntimeHumanSessionHeartbeat } from "./human-session.ts";
import {
  confirmManualRunOwnerStopped,
  interruptExpiredManualRuns,
  interruptReplacedManualRuns,
} from "./manual-run-fencing.ts";
import { validateConfigurationAtRuntime } from "./runtime-configuration-validation.ts";
import {
  canBinDefinitionAutoSleep,
  parseContainerWakeError,
  readEffectiveIdleTimeoutSeconds,
  type RuntimeContainerCoordinator,
} from "./runtime-container.ts";

const runtimeSelection = {
  binId: binConfigurations.id,
  configuredBinDefinition: binConfigurations.binDefinition,
  config: binConfigurations.config,
  configNativeValid: binConfigurations.configNativeValid,
  runtimeSleepIdleTimeoutSeconds:
    binConfigurations.runtimeSleepIdleTimeoutSeconds,
  runtimeId: runtimeConnections.runtimeId,
  runtimeBinDefinition: runtimeConnections.binDefinition,
  environment: runtimeConnections.environment,
  lastHeartbeatAt: runtimeConnections.lastHeartbeatAt,
  disconnected: runtimeConnections.disconnected,
  ownerState: runtimeConnections.ownerState,
  ownerGeneration: runtimeConnections.ownerGeneration,
  protocolVersion: runtimeConnections.protocolVersion,
  runtimeControlUrl: runtimeConnections.runtimeControlUrl,
  sourceStateSnapshot: runtimeConnections.sourceStateSnapshot,
  containerLifecyclePhase: runtimeContainers.lifecyclePhase,
  containerLastWakeError: runtimeContainers.lastWakeError,
};

type RuntimeCompatibilityError = {
  readonly code:
    | "runtime_manifest_mismatch"
    | "runtime_configuration_incompatible"
    | "runtime_environment_incompatible";
  readonly message: string;
  readonly path: (string | number)[];
};

function failure<T>(status: 400 | 404 | 409, error: BinError): BinOperation<T> {
  return { ok: false, status, error };
}

function pathParts(path: readonly PropertyKey[]): (string | number)[] {
  return path.map((part) => (typeof part === "symbol" ? String(part) : part));
}

function differencePath(
  expected: unknown,
  actual: unknown,
  prefix: readonly (string | number)[] = [],
): readonly (string | number)[] | undefined {
  if (Object.is(expected, actual)) return undefined;
  if (
    expected === null ||
    actual === null ||
    typeof expected !== "object" ||
    typeof actual !== "object"
  ) {
    return prefix;
  }
  if (Array.isArray(expected) || Array.isArray(actual)) {
    if (!Array.isArray(expected) || !Array.isArray(actual)) return prefix;
    if (expected.length !== actual.length) return [...prefix, "length"];
    for (let index = 0; index < expected.length; index += 1) {
      const nested = differencePath(expected[index], actual[index], [
        ...prefix,
        index,
      ]);
      if (nested !== undefined) return nested;
    }
    return undefined;
  }

  const expectedRecord = expected as Record<string, unknown>;
  const actualRecord = actual as Record<string, unknown>;
  const keys = [
    ...new Set([...Object.keys(expectedRecord), ...Object.keys(actualRecord)]),
  ].sort();
  for (const key of keys) {
    if (!(key in expectedRecord) || !(key in actualRecord))
      return [...prefix, key];
    const nested = differencePath(expectedRecord[key], actualRecord[key], [
      ...prefix,
      key,
    ]);
    if (nested !== undefined) return nested;
  }
  return undefined;
}

function compatibilityError(
  configuredBinDefinition: BinManifest,
  config: JsonObject,
  configNativeValid: boolean,
  runtimeBinDefinition: BinManifest,
  environment: RuntimeEnvironment,
): RuntimeCompatibilityError | undefined {
  const checkedRuntimeManifest =
    binDefinitionManifestStoredSchema.safeParse(runtimeBinDefinition);
  if (!checkedRuntimeManifest.success) {
    const issue = checkedRuntimeManifest.error.issues[0];
    return {
      code: "runtime_manifest_mismatch",
      message: "The runtime provided an invalid bin definition manifest.",
      path: ["binDefinition", ...pathParts(issue?.path ?? [])],
    };
  }

  const configValidation = validateBinDefinitionConfiguration(
    runtimeBinDefinition,
    config,
  );
  if (configValidation?.code === "invalid_manifest") {
    return {
      code: "runtime_manifest_mismatch",
      message:
        "Could not validate the configuration schema provided by the runtime.",
      path: configValidation.path ?? ["binDefinition", "configSchema"],
    };
  }
  if (configValidation !== undefined) {
    return {
      code: "runtime_configuration_incompatible",
      message:
        "The stored configuration does not match the runtime's current bin definition schema.",
      path: configValidation.path ?? ["config"],
    };
  }

  if (!configNativeValid) {
    return {
      code: "runtime_configuration_incompatible",
      message:
        "Initial native configuration has not passed persistent configuration validation on the core.",
      path: ["config"],
    };
  }

  if (
    configuredBinDefinition.environment.browser.required &&
    !environment.browser.available
  ) {
    return {
      code: "runtime_environment_incompatible",
      message:
        "The bin definition requires a browser, which is unavailable in this runtime.",
      path: ["binDefinition", "environment", "browser", "required"],
    };
  }
  if (
    configuredBinDefinition.environment.browser.profileReuseAfterRestart &&
    !environment.browser.profileReuseAfterRestart
  ) {
    return {
      code: "runtime_environment_incompatible",
      message:
        "The bin definition requires browser profile reuse after restart, which this runtime does not support.",
      path: [
        "binDefinition",
        "environment",
        "browser",
        "profileReuseAfterRestart",
      ],
    };
  }

  const manifestDifference = differencePath(
    configuredBinDefinition,
    runtimeBinDefinition,
  );
  if (manifestDifference !== undefined) {
    return {
      code: "runtime_manifest_mismatch",
      message:
        "The runtime's bin definition manifest does not match the configured version.",
      path: ["binDefinition", ...manifestDifference],
    };
  }
  return undefined;
}

function offline(
  reason:
    | "runtime_not_connected"
    | "heartbeat_expired"
    | "runtime_protocol_outdated",
  row?: RuntimeConnectionRow,
): RuntimeExecution {
  const lastWakeError = parseContainerWakeError(row?.containerLastWakeError);
  return {
    status: "offline",
    reason,
    sourceStateSnapshot: projectSourceStateSnapshot(row),
    ...(row?.runtimeId === null || row?.runtimeId === undefined
      ? {}
      : { runtimeId: row.runtimeId }),
    ...(row?.lastHeartbeatAt === null || row?.lastHeartbeatAt === undefined
      ? {}
      : { lastHeartbeatAt: row.lastHeartbeatAt.toISOString() }),
    ...(lastWakeError === undefined ? {} : { lastWakeError }),
  };
}

function sourceSnapshotIsCurrent(
  row: RuntimeConnectionRow | undefined,
  snapshotUpdatedAt: string,
): boolean {
  if (
    row === undefined ||
    row.disconnected === true ||
    row.protocolVersion !== runtimeProtocolVersion ||
    row.lastHeartbeatAt === null
  )
    return false;
  const now = Date.now();
  const heartbeatAgeMs = now - row.lastHeartbeatAt.getTime();
  const snapshotAgeMs = now - Date.parse(snapshotUpdatedAt);
  return (
    heartbeatAgeMs <= runtimeHeartbeatTimeoutMs &&
    snapshotAgeMs >= 0 &&
    snapshotAgeMs <= runtimeHeartbeatTimeoutMs
  );
}

function projectSourceStateSnapshot(
  row: RuntimeConnectionRow | undefined,
): SourceStateSnapshot {
  if (
    row?.sourceStateSnapshot === null ||
    row?.sourceStateSnapshot === undefined
  )
    return {
      freshness: "unknown",
      sourceAccess: { status: "unknown" },
    };

  const checked = runtimeSourceStateSnapshotSchema.safeParse(
    row.sourceStateSnapshot,
  );
  if (!checked.success) {
    const savedUpdatedAt =
      typeof row.sourceStateSnapshot === "object" &&
      row.sourceStateSnapshot !== null &&
      "updatedAt" in row.sourceStateSnapshot &&
      typeof row.sourceStateSnapshot.updatedAt === "string"
        ? row.sourceStateSnapshot.updatedAt
        : (row.lastHeartbeatAt?.toISOString() ?? new Date(0).toISOString());
    return {
      freshness: sourceSnapshotIsCurrent(row, savedUpdatedAt)
        ? "current"
        : "stale",
      updatedAt: savedUpdatedAt,
      sourceAccess: {
        status: "unavailable",
        reason: "persistent_state_unavailable",
      },
    };
  }

  const isCurrent = sourceSnapshotIsCurrent(row, checked.data.updatedAt);
  return {
    freshness: isCurrent ? "current" : "stale",
    ...checked.data,
  };
}

function defaultIdleTimeoutSecondsForBinDefinition(
  binDefinition: BinManifest,
): number | null {
  return canBinDefinitionAutoSleep(binDefinition) ? 300 : null;
}

function rowExecution(row: RuntimeConnectionRow): RuntimeExecution {
  if (
    row.runtimeId === null ||
    row.runtimeBinDefinition === null ||
    row.environment === null ||
    row.lastHeartbeatAt === null
  ) {
    return offline("runtime_not_connected", row);
  }

  if (row.protocolVersion !== runtimeProtocolVersion) {
    return offline("runtime_protocol_outdated", row);
  }

  const configuredBinDefinition = binDefinitionManifestStoredSchema.parse(
    row.configuredBinDefinition,
  );
  const runtimeBinDefinition = binDefinitionManifestStoredSchema.parse(
    row.runtimeBinDefinition,
  );
  const config = jsonObjectSchema.parse(row.config);
  const storedEnvironment = runtimeEnvironmentStoredSchema.parse(
    row.environment,
  );

  if (storedEnvironment.browser.power === undefined) {
    if (row.disconnected === true) return offline("runtime_not_connected", row);
    // Older protocol snapshots omit browser power state, which must be treated as unknown.
    return offline("runtime_protocol_outdated", row);
  }

  const environment = runtimeEnvironmentSchema.parse(storedEnvironment);
  const error = compatibilityError(
    configuredBinDefinition,
    config,
    row.configNativeValid,
    runtimeBinDefinition,
    environment,
  );
  if (error !== undefined) {
    return {
      status: "incompatible",
      runtimeId: row.runtimeId,
      lastHeartbeatAt: row.lastHeartbeatAt.toISOString(),
      sourceStateSnapshot: projectSourceStateSnapshot(row),
      error,
    };
  }

  const heartbeatFresh =
    !row.disconnected &&
    Date.now() - row.lastHeartbeatAt.getTime() <= runtimeHeartbeatTimeoutMs;

  if (
    row.containerLifecyclePhase === "stopping" ||
    row.containerLifecyclePhase === "sleeping" ||
    (row.containerLifecyclePhase === "waking" && !heartbeatFresh)
  ) {
    const lastWakeError = parseContainerWakeError(row.containerLastWakeError);
    return {
      status: "sleeping",
      phase: row.containerLifecyclePhase,
      runtimeId: row.runtimeId,
      lastHeartbeatAt: row.lastHeartbeatAt.toISOString(),
      ...(lastWakeError === undefined ? {} : { lastWakeError }),
      sourceStateSnapshot: projectSourceStateSnapshot(row),
    };
  }
  if (row.disconnected === true) return offline("runtime_not_connected", row);
  if (Date.now() - row.lastHeartbeatAt.getTime() > runtimeHeartbeatTimeoutMs)
    return offline("heartbeat_expired", row);

  return {
    status: "online",
    runtimeId: row.runtimeId,
    environment,
    lastHeartbeatAt: row.lastHeartbeatAt.toISOString(),
    sourceStateSnapshot: projectSourceStateSnapshot(row),
  };
}

async function selectRuntimeConnection(
  database: Database | Transaction,
  binId: string,
) {
  const [row] = await database
    .select(runtimeSelection)
    .from(binConfigurations)
    .leftJoin(
      runtimeConnections,
      eq(runtimeConnections.binId, binConfigurations.id),
    )
    .leftJoin(
      runtimeContainers,
      eq(runtimeContainers.binId, binConfigurations.id),
    )
    .where(eq(binConfigurations.id, binId));
  return row;
}

type RuntimeConnectionRow = NonNullable<
  Awaited<ReturnType<typeof selectRuntimeConnection>>
>;

export async function readRuntimeExecution(
  database: Database | Transaction,
  binId: string,
): Promise<BinOperation<RuntimeExecution>> {
  const row = await selectRuntimeConnection(database, binId);
  return row === undefined
    ? failure(404, {
        code: "bin_not_found",
        message: "The bin was not found.",
        path: ["binId"],
      })
    : { ok: true, value: rowExecution(row) };
}

export function createRuntimeConnectionStore(
  database: Database,
  options?: {
    readonly containerCoordinator?: RuntimeContainerCoordinator;
    readonly humanSessionConnectTimeoutMs?: number;
  },
): RuntimeConnectionOperations {
  const containerCoordinator = options?.containerCoordinator;
  const humanSessionConnectTimeoutMs = options?.humanSessionConnectTimeoutMs;
  return {
    async getExecution(binId) {
      return await readRuntimeExecution(database, binId);
    },

    async heartbeat(binId, input: RuntimeHeartbeatInput) {
      const checked = runtimeHeartbeatInputSchema.safeParse(input);
      if (!checked.success) {
        const issue = checked.error.issues[0];
        return failure(400, {
          code: "invalid_input",
          message:
            issue?.message ?? "The runtime heartbeat has an invalid format.",
          ...(issue === undefined ? {} : { path: pathParts(issue.path) }),
        });
      }

      const incoming = checked.data;
      const before = await selectRuntimeConnection(database, binId);
      let registration:
        | {
            readonly kind: "create";
            readonly config: JsonObject;
            readonly nativeValid: boolean;
          }
        | {
            readonly kind: "manifest-update";
            readonly binDefinition: BinManifest;
            readonly config: JsonObject;
            readonly configNativeValid: boolean;
            readonly runtimeId: string | null;
            readonly ownerGeneration: bigint | null;
            readonly protocolVersion: number | null;
            readonly runtimeControlUrl: string | null;
            readonly runtimeBinDefinition: unknown;
          }
        | undefined;

      if (before === undefined) {
        if (incoming.protocolVersion !== runtimeProtocolVersion) {
          return failure(409, {
            code: "runtime_configuration_validation_unavailable",
            message:
              "Initial registration requires a runtime protocol that supports native configuration validation.",
            path: ["protocolVersion"],
          });
        }
        const binDefinition = binDefinitionManifestStoredSchema.parse(
          incoming.binDefinition,
        );
        const validation = await validateConfigurationAtRuntime(
          incoming.runtimeControlUrl,
          binDefinition,
          jsonObjectSchema.parse({}),
        );
        if (!validation.ok && validation.kind === "unavailable") {
          return failure(409, validation.error);
        }
        registration = {
          kind: "create",
          config: jsonObjectSchema.parse({}),
          nativeValid: validation.ok,
        };
      } else if (
        !isDeepStrictEqual(
          before.configuredBinDefinition,
          incoming.binDefinition,
        )
      ) {
        if (incoming.protocolVersion !== runtimeProtocolVersion) {
          return failure(409, {
            code: "runtime_configuration_validation_unavailable",
            message:
              "Runtimes using older protocols cannot update the registered bin definition manifest.",
            path: ["protocolVersion"],
          });
        }
        const binDefinition = binDefinitionManifestStoredSchema.parse(
          incoming.binDefinition,
        );
        const config = jsonObjectSchema.parse(before.config);
        const validation = await validateConfigurationAtRuntime(
          incoming.runtimeControlUrl,
          binDefinition,
          config,
        );
        if (!validation.ok && validation.kind === "unavailable") {
          return failure(409, validation.error);
        }
        registration = {
          kind: "manifest-update",
          binDefinition,
          config,
          configNativeValid: validation.ok,
          runtimeId: before.runtimeId,
          ownerGeneration: before.ownerGeneration,
          protocolVersion: before.protocolVersion,
          runtimeControlUrl: before.runtimeControlUrl,
          runtimeBinDefinition: before.runtimeBinDefinition,
        };
      }

      type HeartbeatTxResult =
        | {
            readonly ok: true;
            readonly value: RuntimeHeartbeatResult;
            readonly notification?: {
              readonly ownerState: "confirmed" | "unconfirmed";
              readonly executionStatus: RuntimeExecution["status"];
              readonly idleTimeoutSeconds: number | null;
              readonly humanSessionTerminated: boolean;
            };
          }
        | {
            readonly ok: false;
            readonly status: 400 | 404 | 409;
            readonly error: BinError;
            readonly notification?: {
              readonly ownerState: "confirmed" | "unconfirmed";
              readonly executionStatus: RuntimeExecution["status"];
              readonly idleTimeoutSeconds: number | null;
              readonly humanSessionTerminated: boolean;
            };
          };

      const txResult = await database.transaction<HeartbeatTxResult>(
        async (transaction) => {
          let [bin] = await transaction
            .select({
              id: binConfigurations.id,
              binDefinition: binConfigurations.binDefinition,
              config: binConfigurations.config,
              lastIssuedOwnerGeneration:
                binConfigurations.lastIssuedOwnerGeneration,
            })
            .from(binConfigurations)
            .where(eq(binConfigurations.id, binId))
            .for("update");
          if (bin === undefined) {
            if (registration?.kind !== "create") {
              return failure(409, {
                code: "configuration_changed",
                message:
                  "Bin changed during heartbeat preparation; heartbeat was not applied.",
                path: ["binId"],
              });
            }
            const defaultIdleTimeout =
              defaultIdleTimeoutSecondsForBinDefinition(
                binDefinitionManifestStoredSchema.parse(incoming.binDefinition),
              );
            const [created] = await transaction
              .insert(binConfigurations)
              .values({
                id: binId,
                binDefinition: incoming.binDefinition,
                identityId: binId,
                config: registration.config,
                configNativeValid: registration.nativeValid,
                runtimeSleepIdleTimeoutSeconds: defaultIdleTimeout,
                status: "active",
                lastIssuedOwnerGeneration: "0",
              })
              .onConflictDoNothing({ target: binConfigurations.id })
              .returning({
                id: binConfigurations.id,
                binDefinition: binConfigurations.binDefinition,
                config: binConfigurations.config,
                lastIssuedOwnerGeneration:
                  binConfigurations.lastIssuedOwnerGeneration,
              });
            [bin] =
              created === undefined
                ? await transaction
                    .select({
                      id: binConfigurations.id,
                      binDefinition: binConfigurations.binDefinition,
                      config: binConfigurations.config,
                      lastIssuedOwnerGeneration:
                        binConfigurations.lastIssuedOwnerGeneration,
                    })
                    .from(binConfigurations)
                    .where(eq(binConfigurations.id, binId))
                    .for("update")
                : [created];
            if (bin === undefined)
              throw new Error("The bin was not found after self-registration.");
            if (
              !isDeepStrictEqual(bin.binDefinition, incoming.binDefinition) ||
              !isDeepStrictEqual(bin.config, registration.config)
            ) {
              return failure(409, {
                code: "configuration_changed",
                message:
                  "Another runtime has already registered this bin identity.",
                path: ["binId"],
              });
            }
          } else if (registration?.kind === "create") {
            if (
              !isDeepStrictEqual(bin.binDefinition, incoming.binDefinition) ||
              !isDeepStrictEqual(bin.config, registration.config)
            ) {
              return failure(409, {
                code: "configuration_changed",
                message:
                  "Another operation changed the bin during initial native validation.",
                path: ["binId"],
              });
            }
          } else if (registration?.kind === "manifest-update") {
            if (
              !isDeepStrictEqual(
                bin.binDefinition,
                registration.binDefinition,
              ) &&
              !isDeepStrictEqual(
                bin.binDefinition,
                before?.configuredBinDefinition,
              )
            ) {
              return failure(409, {
                code: "configuration_changed",
                message:
                  "Bin definition declaration changed during native validation; heartbeat was not applied.",
                path: ["binDefinition"],
              });
            }
            if (
              !isDeepStrictEqual(bin.config, registration.config) ||
              !isDeepStrictEqual(
                bin.binDefinition,
                before?.configuredBinDefinition,
              )
            ) {
              return failure(409, {
                code: "configuration_changed",
                message:
                  "Configuration or bin definition declaration changed during native validation; heartbeat was not applied.",
                path: ["config"],
              });
            }
          }

          const [current] = await transaction
            .select({
              runtimeId: runtimeConnections.runtimeId,
              ownerState: runtimeConnections.ownerState,
              ownerGeneration: runtimeConnections.ownerGeneration,
              environment: runtimeConnections.environment,
              binDefinition: runtimeConnections.binDefinition,
              runtimeControlUrl: runtimeConnections.runtimeControlUrl,
              protocolVersion: runtimeConnections.protocolVersion,
            })
            .from(runtimeConnections)
            .where(eq(runtimeConnections.binId, binId));
          const incomingGeneration = BigInt(checked.data.ownerGeneration);
          const currentGeneration = current?.ownerGeneration;
          // Compare recorded generations with the bin row locked so a newer owner fences even an unregistered runtime's delayed first heartbeat.
          if (
            current !== undefined &&
            currentGeneration !== undefined &&
            incomingGeneration < currentGeneration
          ) {
            return failure(409, {
              code: "runtime_owner_mismatch",
              message:
                "This runtime's ownership generation is stale. The current owner retains ownership.",
              path: ["ownerGeneration"],
            });
          }
          if (
            current !== undefined &&
            currentGeneration !== undefined &&
            incomingGeneration === currentGeneration &&
            current.runtimeId !== checked.data.runtimeId
          ) {
            return failure(409, {
              code: "runtime_owner_mismatch",
              message:
                "Only the original runtime may retain the same ownership generation.",
              path: ["ownerGeneration"],
            });
          }
          if (
            current !== undefined &&
            currentGeneration !== undefined &&
            incomingGeneration > currentGeneration &&
            current.runtimeId === checked.data.runtimeId
          ) {
            return failure(409, {
              code: "runtime_owner_mismatch",
              message:
                "An existing runtime identity cannot switch to a new ownership generation.",
              path: ["ownerGeneration"],
            });
          }

          const expiredRunIds = await interruptExpiredManualRuns(
            transaction,
            binId,
          );
          let ownerState: "confirmed" | "unconfirmed" =
            current?.ownerState === "unconfirmed" || expiredRunIds.length > 0
              ? "unconfirmed"
              : "confirmed";

          if (
            current !== undefined &&
            current.runtimeId !== checked.data.runtimeId
          ) {
            if (
              checked.data.activeRunId !== null ||
              checked.data.claimInFlight ||
              checked.data.stoppedRunId !== undefined
            ) {
              return failure(409, {
                code: "runtime_owner_mismatch",
                message:
                  "The new runtime has not confirmed that the old worker exited.",
                path: ["activeRunId"],
              });
            }
            await interruptReplacedManualRuns(
              transaction,
              binId,
              current.runtimeId,
            );
            ownerState = "confirmed";
          } else if (checked.data.stoppedRunId !== undefined) {
            const stopped = await confirmManualRunOwnerStopped(
              transaction,
              binId,
              checked.data.runtimeId,
              checked.data.stoppedRunId,
            );
            if (stopped) ownerState = "confirmed";
          }

          if (registration?.kind === "manifest-update") {
            const runtimeUnchanged =
              current?.runtimeId === registration.runtimeId &&
              current?.ownerGeneration === registration.ownerGeneration &&
              current?.protocolVersion === registration.protocolVersion &&
              current?.runtimeControlUrl === registration.runtimeControlUrl &&
              isDeepStrictEqual(
                current?.binDefinition,
                registration.runtimeBinDefinition,
              );
            if (!runtimeUnchanged) {
              return failure(409, {
                code: "configuration_changed",
                message:
                  "Runtime owner changed during native validation; heartbeat was not applied.",
                path: ["runtimeId"],
              });
            }
            if (
              ownerState !== "confirmed" ||
              checked.data.activeRunId !== null ||
              checked.data.claimInFlight
            ) {
              return failure(409, {
                code: "runtime_owner_mismatch",
                message:
                  "Confirm that the old action stopped before updating the bin definition manifest.",
                path: ["activeRunId"],
              });
            }
            await transaction
              .update(binConfigurations)
              .set({
                binDefinition: registration.binDefinition,
                configNativeValid: registration.configNativeValid,
                ...(canBinDefinitionAutoSleep(registration.binDefinition)
                  ? {}
                  : { runtimeSleepIdleTimeoutSeconds: null }),
                updatedAt: sql`now()`,
              })
              .where(eq(binConfigurations.id, binId));
          }

          await transaction
            .insert(runtimeConnections)
            .values({
              binId,
              runtimeId: checked.data.runtimeId,
              binDefinition: checked.data.binDefinition,
              environment: checked.data.environment,
              sourceStateSnapshot: checked.data.sourceStateSnapshot ?? null,
              protocolVersion: checked.data.protocolVersion,
              runtimeControlUrl: checked.data.runtimeControlUrl,
              disconnected: false,
              ownerState,
              ownerGeneration: incomingGeneration,
            })
            .onConflictDoUpdate({
              target: runtimeConnections.binId,
              set: {
                runtimeId: checked.data.runtimeId,
                binDefinition: checked.data.binDefinition,
                environment: checked.data.environment,
                ...(checked.data.sourceStateSnapshot === undefined
                  ? {}
                  : { sourceStateSnapshot: checked.data.sourceStateSnapshot }),
                protocolVersion: checked.data.protocolVersion,
                runtimeControlUrl: checked.data.runtimeControlUrl,
                // Keep timestamps on the PostgreSQL server clock.
                lastHeartbeatAt: sql`clock_timestamp()`,
                disconnected: false,
                ownerState,
                ownerGeneration: incomingGeneration,
              },
            });

          if (
            incomingGeneration > BigInt(bin.lastIssuedOwnerGeneration ?? "0")
          ) {
            await transaction
              .update(binConfigurations)
              .set({
                lastIssuedOwnerGeneration: incomingGeneration.toString(),
              })
              .where(eq(binConfigurations.id, binId));
          }

          const row = await selectRuntimeConnection(transaction, binId);
          if (row === undefined)
            throw new Error(
              "The bin configuration disappeared after recording the heartbeat.",
            );
          const execution = rowExecution(row);
          const humanSessionOutcome = await applyRuntimeHumanSessionHeartbeat(
            transaction,
            {
              binId,
              runtimeId: checked.data.runtimeId,
              ownerGeneration: checked.data.ownerGeneration,
              ownerConfirmed:
                ownerState === "confirmed" && execution.status === "online",
              runtimeEnvironment: checked.data.environment,
              ...(humanSessionConnectTimeoutMs === undefined
                ? {}
                : { connectTimeoutMs: humanSessionConnectTimeoutMs }),
              ...(checked.data.activeHumanSession === undefined
                ? {}
                : { activeHumanSession: checked.data.activeHumanSession }),
              ...(checked.data.humanSessionEvent === undefined
                ? {}
                : { event: checked.data.humanSessionEvent }),
            },
          );
          const configuredBinDefinition =
            binDefinitionManifestStoredSchema.parse(
              row.configuredBinDefinition,
            );
          const idleTimeoutSeconds = readEffectiveIdleTimeoutSeconds({
            runtimeSleepIdleTimeoutSeconds: row.runtimeSleepIdleTimeoutSeconds,
            binDefinition: configuredBinDefinition,
          });
          return execution.status === "incompatible"
            ? {
                ok: false as const,
                status: 409 as const,
                error: execution.error,
                notification: {
                  ownerState,
                  executionStatus: execution.status,
                  idleTimeoutSeconds,
                  humanSessionTerminated: humanSessionOutcome.terminated,
                },
              }
            : {
                ok: true as const,
                value: {
                  ...execution,
                  ...(humanSessionOutcome.control === undefined
                    ? {}
                    : { humanSession: humanSessionOutcome.control }),
                } satisfies RuntimeHeartbeatResult,
                notification: {
                  ownerState,
                  executionStatus: execution.status,
                  idleTimeoutSeconds,
                  humanSessionTerminated: humanSessionOutcome.terminated,
                },
              };
        },
      );
      if ("notification" in txResult) {
        if (
          (checked.data.stoppedRunId !== undefined &&
            txResult.notification.ownerState === "confirmed") ||
          txResult.notification.humanSessionTerminated
        ) {
          await containerCoordinator?.markWorkCompleted(binId);
        }
        await containerCoordinator?.onRuntimeHeartbeat({
          binId,
          runtimeId: checked.data.runtimeId,
          ownerState: txResult.notification.ownerState,
          executionStatus: txResult.notification.executionStatus,
          environment: checked.data.environment,
          idleTimeoutSeconds: txResult.notification.idleTimeoutSeconds,
        });
      }
      return txResult.ok
        ? { ok: true, value: txResult.value }
        : { ok: false, status: txResult.status, error: txResult.error };
    },

    async disconnect(binId, input) {
      const checked = runtimeDisconnectInputSchema.safeParse(input);
      if (!checked.success) {
        const issue = checked.error.issues[0];
        return failure(400, {
          code: "invalid_input",
          message:
            issue?.message ?? "The runtime disconnect message is invalid.",
          ...(issue === undefined ? {} : { path: pathParts(issue.path) }),
        });
      }
      const result = await database.transaction(async (transaction) => {
        const [bin] = await transaction
          .select({ id: binConfigurations.id })
          .from(binConfigurations)
          .where(eq(binConfigurations.id, binId))
          .for("update");
        if (bin === undefined) {
          return failure<RuntimeExecution>(404, {
            code: "bin_not_found",
            message: "The bin was not found.",
            path: ["binId"],
          });
        }
        await transaction
          .update(runtimeConnections)
          .set({ disconnected: true })
          .where(
            and(
              eq(runtimeConnections.binId, binId),
              eq(runtimeConnections.runtimeId, checked.data.runtimeId),
            ),
          );
        const current = await selectRuntimeConnection(transaction, binId);
        if (current === undefined)
          throw new Error(
            "The bin configuration disappeared after the runtime disconnected.",
          );
        // A disconnect from an old runtime must preserve the new runtime's online state for the same bin.
        return { ok: true as const, value: rowExecution(current) };
      });
      if (result.ok) {
        await containerCoordinator?.onRuntimeDisconnected(
          binId,
          checked.data.runtimeId,
        );
        const refreshed = await readRuntimeExecution(database, binId);
        if (refreshed.ok) return refreshed;
      }
      return result;
    },

    async claimOwnership(binId, input) {
      const checked = runtimeOwnershipClaimInputSchema.safeParse(input);
      if (!checked.success) {
        const issue = checked.error.issues[0];
        return failure(400, {
          code: "invalid_input",
          message: issue?.message ?? "The runtime ownership claim is invalid.",
          ...(issue === undefined ? {} : { path: pathParts(issue.path) }),
        });
      }

      return await database.transaction(async (transaction) => {
        let [bin] = await transaction
          .select({
            id: binConfigurations.id,
            binDefinition: binConfigurations.binDefinition,
            config: binConfigurations.config,
            lastIssuedOwnerGeneration:
              binConfigurations.lastIssuedOwnerGeneration,
          })
          .from(binConfigurations)
          .where(eq(binConfigurations.id, binId))
          .for("update");

        if (bin === undefined) {
          const binDefinition = binDefinitionManifestStoredSchema.parse(
            checked.data.binDefinition,
          );
          const validation = await validateConfigurationAtRuntime(
            checked.data.runtimeControlUrl,
            binDefinition,
            jsonObjectSchema.parse({}),
          );
          if (!validation.ok && validation.kind === "unavailable") {
            return failure(409, validation.error);
          }
          const defaultIdleTimeout =
            defaultIdleTimeoutSecondsForBinDefinition(binDefinition);
          const [created] = await transaction
            .insert(binConfigurations)
            .values({
              id: binId,
              binDefinition: checked.data.binDefinition,
              identityId: binId,
              config: jsonObjectSchema.parse({}),
              configNativeValid: validation.ok,
              runtimeSleepIdleTimeoutSeconds: defaultIdleTimeout,
              status: "active",
              lastIssuedOwnerGeneration: "0",
            })
            .onConflictDoNothing({ target: binConfigurations.id })
            .returning({
              id: binConfigurations.id,
              binDefinition: binConfigurations.binDefinition,
              config: binConfigurations.config,
              lastIssuedOwnerGeneration:
                binConfigurations.lastIssuedOwnerGeneration,
            });
          [bin] =
            created === undefined
              ? await transaction
                  .select({
                    id: binConfigurations.id,
                    binDefinition: binConfigurations.binDefinition,
                    config: binConfigurations.config,
                    lastIssuedOwnerGeneration:
                      binConfigurations.lastIssuedOwnerGeneration,
                  })
                  .from(binConfigurations)
                  .where(eq(binConfigurations.id, binId))
                  .for("update")
              : [created];
          if (bin === undefined)
            throw new Error("The bin was not found after self-registration.");
        }

        const [existing] = await transaction
          .select({
            runtimeId: runtimeConnections.runtimeId,
            ownerGeneration: runtimeConnections.ownerGeneration,
            runtimeControlUrl: runtimeConnections.runtimeControlUrl,
            disconnected: runtimeConnections.disconnected,
            lastHeartbeatAt: runtimeConnections.lastHeartbeatAt,
          })
          .from(runtimeConnections)
          .where(eq(runtimeConnections.binId, binId));

        const now = Date.now();
        const isActive =
          existing !== undefined &&
          !existing.disconnected &&
          now - existing.lastHeartbeatAt.getTime() <= runtimeHeartbeatTimeoutMs;

        if (
          existing !== undefined &&
          existing.runtimeId !== checked.data.runtimeId &&
          isActive
        ) {
          if (existing.runtimeControlUrl !== checked.data.runtimeControlUrl) {
            return failure(409, {
              code: "runtime_owner_active",
              message: "An active runtime already owns this bin.",
            });
          }
        }

        let nextGeneration: bigint;
        if (
          existing !== undefined &&
          existing.runtimeId === checked.data.runtimeId &&
          existing.ownerGeneration > 0n
        ) {
          nextGeneration = existing.ownerGeneration;
        } else {
          const existingGen = existing?.ownerGeneration ?? 0n;
          const lastIssued = BigInt(bin.lastIssuedOwnerGeneration ?? "0");
          const maxGen = existingGen > lastIssued ? existingGen : lastIssued;
          nextGeneration = maxGen + 1n;
          await transaction
            .update(binConfigurations)
            .set({
              lastIssuedOwnerGeneration: nextGeneration.toString(),
              updatedAt: sql`now()`,
            })
            .where(eq(binConfigurations.id, binId));
        }

        return {
          ok: true,
          value: {
            ownerGeneration: nextGeneration.toString(),
          },
        };
      });
    },

    async getState(binId, query) {
      const checked = runtimeStateQuerySchema.safeParse(query);
      if (!checked.success) {
        const issue = checked.error.issues[0];
        return failure(400, {
          code: "invalid_input",
          message:
            issue?.message ?? "The runtime state query parameters are invalid.",
          ...(issue === undefined ? {} : { path: pathParts(issue.path) }),
        });
      }

      const [bin] = await database
        .select({
          id: binConfigurations.id,
          persistentState: binConfigurations.persistentState,
          sourceAccessState: binConfigurations.sourceAccessState,
          lastIssuedOwnerGeneration:
            binConfigurations.lastIssuedOwnerGeneration,
        })
        .from(binConfigurations)
        .where(eq(binConfigurations.id, binId));

      if (bin === undefined) {
        return failure(404, {
          code: "bin_not_found",
          message: "The bin was not found.",
          path: ["binId"],
        });
      }

      const [existing] = await database
        .select({
          runtimeId: runtimeConnections.runtimeId,
          ownerGeneration: runtimeConnections.ownerGeneration,
          disconnected: runtimeConnections.disconnected,
        })
        .from(runtimeConnections)
        .where(eq(runtimeConnections.binId, binId));

      const requestedGeneration = BigInt(checked.data.ownerGeneration);
      const matchesActiveConnection =
        existing !== undefined &&
        !existing.disconnected &&
        existing.runtimeId === checked.data.runtimeId &&
        existing.ownerGeneration === requestedGeneration;
      const isNewlyClaimedOwner =
        checked.data.ownerGeneration === bin.lastIssuedOwnerGeneration &&
        (existing === undefined ||
          requestedGeneration > existing.ownerGeneration);

      if (!matchesActiveConnection && !isNewlyClaimedOwner) {
        return failure(409, {
          code: "runtime_owner_mismatch",
          message: "The runtime ID or ownership generation does not match.",
        });
      }

      let persistentState =
        (bin.persistentState as JsonObject | null) ?? undefined;

      const previousSyncRuns = await database
        .select({
          identityId: manualRuns.identityId,
          configSnapshot: manualRuns.configSnapshot,
          report: manualRuns.report,
          output: manualRuns.output,
        })
        .from(manualRuns)
        .where(and(eq(manualRuns.binId, binId), eq(manualRuns.action, "sync")));

      const initializedScopes: Array<{
        binId: string;
        identityId: string;
        origin: string;
        scope: { kind: string; id: number };
      }> = [];
      const initializedStringScopes = new Set<string>();

      for (const row of previousSyncRuns) {
        const checkOutputs = [row.output, row.report];
        for (const out of checkOutputs) {
          if (typeof out === "object" && out !== null) {
            const outRecord = out as Record<string, unknown>;
            if (Array.isArray(outRecord.initializedScopes)) {
              for (const scopeId of outRecord.initializedScopes) {
                if (typeof scopeId === "string" && scopeId.length > 0) {
                  initializedStringScopes.add(scopeId);
                }
              }
            }
            if (Array.isArray(outRecord.advancedScopes)) {
              for (const scopeId of outRecord.advancedScopes) {
                if (typeof scopeId === "string" && scopeId.length > 0) {
                  initializedStringScopes.add(scopeId);
                }
              }
            }
          }
        }

        let origin: string | undefined;
        const rawOrigin =
          typeof row.configSnapshot === "object" && row.configSnapshot !== null
            ? "origin" in row.configSnapshot &&
              typeof row.configSnapshot.origin === "string"
              ? row.configSnapshot.origin
              : "siteUrl" in row.configSnapshot &&
                  typeof row.configSnapshot.siteUrl === "string"
                ? row.configSnapshot.siteUrl
                : undefined
            : undefined;
        if (rawOrigin !== undefined) {
          try {
            origin = new URL(rawOrigin).origin;
          } catch {
            origin = undefined;
          }
        }
        if (origin === undefined) continue;

        const checkItems = [
          ...(typeof row.report === "object" &&
          row.report !== null &&
          "scopes" in row.report &&
          Array.isArray(row.report.scopes)
            ? row.report.scopes
            : []),
          ...(typeof row.output === "object" &&
          row.output !== null &&
          "scopes" in row.output &&
          Array.isArray(row.output.scopes)
            ? row.output.scopes
            : []),
        ];

        for (const item of checkItems) {
          if (
            typeof item === "object" &&
            item !== null &&
            "scope" in item &&
            typeof item.scope === "object" &&
            item.scope !== null &&
            "kind" in item.scope &&
            typeof item.scope.kind === "string" &&
            "id" in item.scope &&
            typeof item.scope.id === "number"
          ) {
            const status = "status" in item ? item.status : undefined;
            const mode = "mode" in item ? item.mode : undefined;
            if (
              status === "initialized" ||
              status === "advanced" ||
              status === "completed" ||
              status === "partial" ||
              mode === "continued" ||
              mode === "truncated" ||
              mode === "no-forward-range"
            ) {
              const scopeRef = {
                kind: item.scope.kind,
                id: item.scope.id,
              };
              const alreadyFound = initializedScopes.some(
                (existing) =>
                  existing.identityId === row.identityId &&
                  existing.origin === origin &&
                  existing.scope.kind === scopeRef.kind &&
                  existing.scope.id === scopeRef.id,
              );
              if (!alreadyFound) {
                initializedScopes.push({
                  binId,
                  identityId: row.identityId,
                  origin,
                  scope: scopeRef,
                });
              }
            }
          }
        }
      }

      if (initializedScopes.length > 0 || initializedStringScopes.size > 0) {
        if (bin.persistentState === null || bin.persistentState === undefined) {
          persistentState = {
            status: "unavailable",
            reason: "persistent_state_missing",
          };
        } else if (
          typeof bin.persistentState === "object" &&
          bin.persistentState !== null
        ) {
          const stateRecord = bin.persistentState as Record<string, unknown>;
          if (
            "scopes" in stateRecord &&
            Array.isArray(stateRecord.scopes) &&
            initializedScopes.length > 0
          ) {
            const stateScopes = stateRecord.scopes as unknown[];
            const missingAny = initializedScopes.some((init) => {
              return !stateScopes.some((entry) => {
                if (typeof entry !== "object" || entry === null) return false;
                const rec = entry as Record<string, unknown>;
                if (
                  rec.binId !== init.binId ||
                  rec.identityId !== init.identityId ||
                  rec.origin !== init.origin
                ) {
                  return false;
                }
                if (typeof rec.scope !== "object" || rec.scope === null)
                  return false;
                const s = rec.scope as Record<string, unknown>;
                return s.kind === init.scope.kind && s.id === init.scope.id;
              });
            });
            if (missingAny) {
              persistentState = {
                status: "unavailable",
                reason: "persistent_state_missing",
              };
            }
          }

          if (
            initializedStringScopes.size > 0 &&
            persistentState?.status !== "unavailable" &&
            "scopes" in stateRecord &&
            typeof stateRecord.scopes === "object" &&
            stateRecord.scopes !== null &&
            !Array.isArray(stateRecord.scopes)
          ) {
            const scopesObj = stateRecord.scopes as Record<string, unknown>;
            let missingAny = false;
            for (const scopeId of initializedStringScopes) {
              const stripped = scopeId.replace(/^feed:/u, "");
              if (!(scopeId in scopesObj) && !(stripped in scopesObj)) {
                missingAny = true;
                break;
              }
            }
            if (missingAny) {
              persistentState = {
                status: "unavailable",
                reason: "persistent_state_missing",
              };
            }
          }
        }
      }

      return {
        ok: true,
        value: {
          persistentState,
          sourceAccess: bin.sourceAccessState ?? undefined,
        },
      };
    },

    async putState(binId, input) {
      const checked = runtimeStateUpdateInputSchema.safeParse(input);
      if (!checked.success) {
        const issue = checked.error.issues[0];
        return failure(400, {
          code: "invalid_input",
          message:
            issue?.message ??
            "The runtime state update parameters are invalid.",
          ...(issue === undefined ? {} : { path: pathParts(issue.path) }),
        });
      }

      return await database.transaction(async (transaction) => {
        const [bin] = await transaction
          .select({
            id: binConfigurations.id,
            lastIssuedOwnerGeneration:
              binConfigurations.lastIssuedOwnerGeneration,
          })
          .from(binConfigurations)
          .where(eq(binConfigurations.id, binId))
          .for("update");

        if (bin === undefined) {
          return failure(404, {
            code: "bin_not_found",
            message: "The bin was not found.",
            path: ["binId"],
          });
        }

        const [existing] = await transaction
          .select({
            runtimeId: runtimeConnections.runtimeId,
            ownerGeneration: runtimeConnections.ownerGeneration,
            disconnected: runtimeConnections.disconnected,
          })
          .from(runtimeConnections)
          .where(eq(runtimeConnections.binId, binId))
          .for("update");

        const requestedGeneration = BigInt(checked.data.ownerGeneration);
        const matchesActiveConnection =
          existing !== undefined &&
          !existing.disconnected &&
          existing.runtimeId === checked.data.runtimeId &&
          existing.ownerGeneration === requestedGeneration;
        const isNewlyClaimedOwner =
          checked.data.ownerGeneration === bin.lastIssuedOwnerGeneration &&
          (existing === undefined ||
            requestedGeneration > existing.ownerGeneration);

        if (!matchesActiveConnection && !isNewlyClaimedOwner) {
          return failure(409, {
            code: "runtime_owner_mismatch",
            message: "The runtime ID or ownership generation does not match.",
          });
        }

        const updates: Record<string, unknown> = {
          updatedAt: sql`now()`,
        };
        if (checked.data.persistentState !== undefined) {
          updates.persistentState = checked.data.persistentState;
        }
        if (checked.data.sourceAccess !== undefined) {
          updates.sourceAccessState = checked.data.sourceAccess;
        }
        await transaction
          .update(binConfigurations)
          .set(updates)
          .where(eq(binConfigurations.id, binId));

        return { ok: true, value: { ok: true as const } };
      });
    },
  };
}
