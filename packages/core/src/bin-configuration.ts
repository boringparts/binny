import { isDeepStrictEqual } from "node:util";

import {
  binConfigurationSchema,
  binConfigurationSettingsSchema,
  binUpdateInputSchema,
  runtimeHeartbeatTimeoutMs,
  runtimeProtocolVersion,
  binDefinitionManifestStoredSchema,
  type BinConfiguration,
  type BinConfigurationOperations,
  type BinError,
  type BinOperation,
  type BinManifest,
  type JsonObject,
} from "@binny/contracts";
import {
  binConfigurations,
  manualRuns,
  runtimeConnections,
  type Database,
} from "@binny/db";
import * as formats from "ajv-formats";
import {
  Ajv2020,
  type ErrorObject,
  type Schema,
  type ValidateFunction,
} from "ajv/dist/2020.js";
import { and, eq, sql } from "drizzle-orm";

import { validateConfigurationAtRuntime } from "./runtime-configuration-validation.ts";
import {
  canBinDefinitionAutoSleep,
  readEffectiveIdleTimeoutSeconds,
  type RuntimeContainerCoordinator,
} from "./runtime-container.ts";

const binSelection = {
  id: binConfigurations.id,
  binDefinition: binConfigurations.binDefinition,
  identityId: binConfigurations.identityId,
  config: binConfigurations.config,
  configNativeValid: binConfigurations.configNativeValid,
  runtimeSleepIdleTimeoutSeconds:
    binConfigurations.runtimeSleepIdleTimeoutSeconds,
  status: binConfigurations.status,
  createdAt: binConfigurations.createdAt,
  updatedAt: binConfigurations.updatedAt,
};
const configValidationSelection = {
  id: binConfigurations.id,
  binDefinition: binConfigurations.binDefinition,
  config: binConfigurations.config,
  configNativeValid: binConfigurations.configNativeValid,
  runtimeId: runtimeConnections.runtimeId,
  runtimeBinDefinition: runtimeConnections.binDefinition,
  runtimeControlUrl: runtimeConnections.runtimeControlUrl,
  protocolVersion: runtimeConnections.protocolVersion,
  ownerGeneration: runtimeConnections.ownerGeneration,
  disconnected: runtimeConnections.disconnected,
  lastHeartbeatAt: runtimeConnections.lastHeartbeatAt,
};
const addFormats = formats.default.default;
const binDefinitionValidatorCacheLimit = 32;

type CompiledBinDefinitionValidators = {
  readonly configuration: ValidateFunction;
  readonly extensions: ValidateFunction;
  readonly actions: Readonly<Record<string, ValidateFunction>>;
  // Evict the entire compiler with each entry because Ajv holds a strong reference to the schema.
  readonly compiler: Ajv2020;
};

const binDefinitionValidatorCache = new Map<
  string,
  CompiledBinDefinitionValidators
>();

function dynamicSchemaPath(issue: ErrorObject): (string | number)[] {
  const path = issue.instancePath
    .split("/")
    .slice(1)
    .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"));
  if (
    issue.keyword === "required" &&
    "missingProperty" in issue.params &&
    typeof issue.params.missingProperty === "string"
  ) {
    path.push(issue.params.missingProperty);
  }
  if (
    issue.keyword === "additionalProperties" &&
    "additionalProperty" in issue.params &&
    typeof issue.params.additionalProperty === "string"
  ) {
    path.push(issue.params.additionalProperty);
  }
  return path;
}

function failure<T>(
  status: 400 | 404 | 409,
  code: BinError["code"],
  message: string,
  path?: (string | number)[],
): BinOperation<T> {
  return {
    ok: false,
    status,
    error: { code, message, ...(path === undefined ? {} : { path }) },
  };
}

function schemaIssuePath(
  prefix: readonly (string | number)[],
  issuePath: readonly PropertyKey[],
): (string | number)[] {
  return [
    ...prefix,
    ...issuePath.map((part) =>
      typeof part === "symbol" ? String(part) : part,
    ),
  ];
}

function createDynamicSchema(
  document: Record<string, unknown>,
  path: readonly (string | number)[],
  compiler: Ajv2020,
): {
  readonly validator: ValidateFunction | undefined;
  readonly error: BinError | undefined;
} {
  try {
    return {
      validator: compiler.compile(document as Schema),
      error: undefined,
    };
  } catch {
    return {
      validator: undefined,
      error: {
        code: "invalid_manifest",
        message:
          "The bin definition JSON Schema is invalid or uses an unsupported keyword.",
        path: [...path],
      },
    };
  }
}

function dynamicSchemaCacheKey(binDefinition: BinManifest): string {
  const actions = Object.entries(binDefinition.actions)
    .toSorted(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([name, action]) => [name, action.params, action.output]);
  return JSON.stringify({
    config: binDefinition.configSchema,
    extensions: binDefinition.extensionsSchema,
    actions,
  });
}

function compileBinDefinitionValidators(binDefinition: BinManifest): {
  readonly validators: CompiledBinDefinitionValidators | undefined;
  readonly error: BinError | undefined;
} {
  const cacheKey = dynamicSchemaCacheKey(binDefinition);
  const cached = binDefinitionValidatorCache.get(cacheKey);
  if (cached !== undefined) {
    binDefinitionValidatorCache.delete(cacheKey);
    binDefinitionValidatorCache.set(cacheKey, cached);
    return { validators: cached, error: undefined };
  }

  const compiler = new Ajv2020({ strictTypes: false });
  addFormats(compiler);
  const config = createDynamicSchema(
    binDefinition.configSchema,
    ["binDefinition", "configSchema"],
    compiler,
  );
  if (config.error !== undefined)
    return { validators: undefined, error: config.error };

  const extensions = createDynamicSchema(
    binDefinition.extensionsSchema,
    ["binDefinition", "extensionsSchema"],
    compiler,
  );
  if (extensions.error !== undefined)
    return { validators: undefined, error: extensions.error };

  const actions: Record<string, ValidateFunction> = {};
  for (const [name, action] of Object.entries(binDefinition.actions)) {
    const result = createDynamicSchema(
      action.params,
      ["binDefinition", "actions", name, "params"],
      compiler,
    );
    if (result.error !== undefined)
      return { validators: undefined, error: result.error };
    const output = createDynamicSchema(
      action.output,
      ["binDefinition", "actions", name, "output"],
      compiler,
    );
    if (output.error !== undefined)
      return { validators: undefined, error: output.error };
    actions[name] = result.validator!;
  }

  const validators = {
    configuration: config.validator!,
    extensions: extensions.validator!,
    actions,
    compiler,
  };
  binDefinitionValidatorCache.set(cacheKey, validators);
  if (binDefinitionValidatorCache.size > binDefinitionValidatorCacheLimit) {
    const oldestKey = binDefinitionValidatorCache.keys().next();
    if (!oldestKey.done) binDefinitionValidatorCache.delete(oldestKey.value);
  }
  return { validators, error: undefined };
}

/** Validate an archive extension object against the schema registered by its bin definition. */
export function validateBinDefinitionExtensions(
  binDefinition: BinManifest,
  extensions: JsonObject,
): BinError | undefined {
  const checked = binDefinitionManifestStoredSchema.safeParse(binDefinition);
  if (!checked.success) {
    const issue = checked.error.issues[0];
    return {
      code: "invalid_manifest",
      message:
        issue?.message ??
        "The bin definition declaration has an invalid format.",
      ...(issue === undefined
        ? {}
        : { path: schemaIssuePath(["binDefinition"], issue.path) }),
    };
  }

  const built = compileBinDefinitionValidators(checked.data);
  if (built.error !== undefined) return built.error;
  if (built.validators!.extensions(extensions)) return undefined;

  const issue = built.validators!.extensions.errors?.[0];
  return {
    code: "invalid_input",
    message: "Archive extensions do not match the bin definition schema.",
    ...(issue === undefined
      ? {}
      : { path: ["extensions", ...dynamicSchemaPath(issue)] }),
  };
}

export function validateBinDefinitionConfiguration(
  binDefinition: BinManifest,
  config: JsonObject,
): BinError | undefined {
  const checked = binDefinitionManifestStoredSchema.safeParse(binDefinition);
  if (!checked.success) {
    const issue = checked.error.issues[0];
    return {
      code: "invalid_manifest",
      message:
        issue?.message ??
        "The bin definition declaration has an invalid format.",
      ...(issue === undefined
        ? {}
        : { path: schemaIssuePath(["binDefinition"], issue.path) }),
    };
  }

  const built = compileBinDefinitionValidators(binDefinition);
  if (built.error !== undefined) return built.error;
  if (built.validators!.configuration(config)) return undefined;

  const issue = built.validators!.configuration.errors?.[0];
  return {
    code: "invalid_configuration",
    message: "The configuration does not match the bin definition's schema.",
    ...(issue === undefined
      ? {}
      : { path: ["config", ...dynamicSchemaPath(issue)] }),
  };
}

function validateRuntimeSleepIdlePolicy(
  binDefinition: BinManifest,
  idleTimeoutSeconds: number | null,
  errorPath: (string | number)[],
): BinError | undefined {
  if (idleTimeoutSeconds === null || canBinDefinitionAutoSleep(binDefinition))
    return undefined;

  const reason =
    binDefinition.environment.browser.profileReuseUnavailableReason;
  return {
    code: "invalid_configuration",
    message:
      reason === undefined
        ? "The bin definition cannot reuse its browser profile after shutdown."
        : `The bin definition cannot reuse its browser profile after shutdown: ${reason}`,
    path: errorPath,
  };
}

export type BinActionValidation =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly code:
        | "invalid_manifest"
        | "action_not_found"
        | "invalid_action_parameters";
      readonly message: string;
      readonly path?: readonly (string | number)[];
    };

/** Validates the requested action and parameters against the registered manifest when creating a run. */
export function validateBinActionDefinitionParameters(
  binDefinition: BinManifest,
  actionName: string,
  params: JsonObject,
): BinActionValidation {
  const checked = binDefinitionManifestStoredSchema.safeParse(binDefinition);
  if (!checked.success) {
    const issue = checked.error.issues[0];
    return {
      ok: false,
      code: "invalid_manifest",
      message:
        issue?.message ??
        "The bin definition declaration has an invalid format.",
      ...(issue === undefined
        ? {}
        : { path: schemaIssuePath(["binDefinition"], issue.path) }),
    };
  }

  if (!Object.hasOwn(checked.data.actions, actionName)) {
    return {
      ok: false,
      code: "action_not_found",
      message: "The bin definition does not declare this action.",
      path: ["action"],
    };
  }

  const built = compileBinDefinitionValidators(checked.data);
  if (built.error !== undefined) {
    return {
      ok: false,
      code: "invalid_manifest",
      message: built.error.message,
      ...(built.error.path === undefined ? {} : { path: built.error.path }),
    };
  }

  const validator = built.validators!.actions[actionName];
  if (validator === undefined || validator(params)) return { ok: true };
  const issue = validator.errors?.[0];
  return {
    ok: false,
    code: "invalid_action_parameters",
    message: "The action parameters do not match the bin definition's schema.",
    ...(issue === undefined
      ? {}
      : { path: ["params", ...dynamicSchemaPath(issue)] }),
  };
}

async function selectBin(database: Database, id: string) {
  const [row] = await database
    .select(binSelection)
    .from(binConfigurations)
    .where(eq(binConfigurations.id, id));
  return row;
}

async function selectConfigurationValidationSnapshot(
  database: Database,
  id: string,
) {
  const [row] = await database
    .select(configValidationSelection)
    .from(binConfigurations)
    .leftJoin(
      runtimeConnections,
      eq(runtimeConnections.binId, binConfigurations.id),
    )
    .where(eq(binConfigurations.id, id));
  return row;
}

type BinRow = NonNullable<Awaited<ReturnType<typeof selectBin>>>;

function rowToConfiguration(row: BinRow): BinConfiguration {
  const idleTimeoutSeconds = readEffectiveIdleTimeoutSeconds(row);
  return binConfigurationSchema.parse({
    id: row.id,
    binDefinition: row.binDefinition,
    identityId: row.identityId,
    config: row.config,
    runtimeSleep: { idleTimeoutSeconds },
    status: row.status,
    execution: {
      status: "offline",
      reason: "runtime_not_connected",
      sourceStateSnapshot: {
        freshness: "unknown",
        sourceAccess: { status: "unknown" },
      },
    },
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  });
}

function notFound<T>(_id: string): BinOperation<T> {
  return failure(404, "bin_not_found", "The bin was not found.", ["binId"]);
}

export function createBinConfigurationStore(
  database: Database,
  options?: { readonly containerCoordinator?: RuntimeContainerCoordinator },
): BinConfigurationOperations {
  const containerCoordinator = options?.containerCoordinator;
  return {
    async listBins() {
      const rows = await database
        .select(binSelection)
        .from(binConfigurations)
        .orderBy(binConfigurations.createdAt, binConfigurations.id);
      return rows.map(rowToConfiguration);
    },

    async getBin(id) {
      const row = await selectBin(database, id);
      return row === undefined
        ? notFound(id)
        : { ok: true, value: rowToConfiguration(row) };
    },

    async updateBin(id, input) {
      const checked = binUpdateInputSchema.safeParse(input);
      if (!checked.success) {
        const issue = checked.error.issues[0];
        return failure(
          400,
          "invalid_input",
          "The bin update is invalid.",
          issue === undefined ? undefined : issue.path.map(String),
        );
      }

      const requestedIdleTimeout =
        checked.data.runtimeSleep?.idleTimeoutSeconds;
      const idlePolicyPath = ["runtimeSleep", "idleTimeoutSeconds"];

      const applyUpdate = async (): Promise<BinOperation<BinConfiguration>> => {
        const validationSnapshot =
          checked.data.config === undefined
            ? undefined
            : await selectConfigurationValidationSnapshot(database, id);
        if (
          validationSnapshot === undefined &&
          checked.data.config !== undefined
        )
          return notFound(id);

        if (validationSnapshot !== undefined) {
          const available =
            validationSnapshot.runtimeId !== null &&
            validationSnapshot.runtimeControlUrl !== null &&
            validationSnapshot.protocolVersion === runtimeProtocolVersion &&
            validationSnapshot.lastHeartbeatAt !== null &&
            !validationSnapshot.disconnected &&
            Date.now() - validationSnapshot.lastHeartbeatAt.getTime() <=
              runtimeHeartbeatTimeoutMs &&
            isDeepStrictEqual(
              validationSnapshot.binDefinition,
              validationSnapshot.runtimeBinDefinition,
            );
          if (!available) {
            return failure(
              409,
              "runtime_configuration_validation_unavailable",
              "The configuration cannot be validated because the runtime is offline, uses an outdated protocol, or has an out-of-date manifest.",
              ["config"],
            );
          }
          const binDefinition = binDefinitionManifestStoredSchema.parse(
            validationSnapshot.binDefinition,
          );
          const validation = await validateConfigurationAtRuntime(
            validationSnapshot.runtimeControlUrl!,
            binDefinition,
            checked.data.config!,
          );
          if (!validation.ok) {
            return {
              ok: false,
              status: validation.kind === "invalid" ? 400 : 409,
              error: validation.error,
            } as const;
          }
        }

        return await database.transaction(async (transaction) => {
          const [previous] = await transaction
            .select(binSelection)
            .from(binConfigurations)
            .where(eq(binConfigurations.id, id))
            .for("update");
          if (previous === undefined) return notFound(id);

          const existing = binConfigurationSettingsSchema.parse({
            id: previous.id,
            binDefinition: previous.binDefinition,
            identityId: previous.identityId,
            config: previous.config,
          });
          const binDefinition = existing.binDefinition;
          const config = checked.data.config ?? existing.config;
          const idleTimeoutSeconds =
            requestedIdleTimeout === undefined
              ? readEffectiveIdleTimeoutSeconds(previous)
              : requestedIdleTimeout;
          const invalid = validateBinDefinitionConfiguration(
            binDefinition,
            config,
          );
          if (invalid !== undefined && checked.data.config === undefined)
            return { ok: false as const, status: 400 as const, error: invalid };

          if (validationSnapshot !== undefined) {
            const [currentRuntime] = await transaction
              .select(configValidationSelection)
              .from(binConfigurations)
              .leftJoin(
                runtimeConnections,
                eq(runtimeConnections.binId, binConfigurations.id),
              )
              .where(eq(binConfigurations.id, id));
            if (
              currentRuntime === undefined ||
              !isDeepStrictEqual(
                currentRuntime.config,
                validationSnapshot.config,
              ) ||
              !isDeepStrictEqual(
                currentRuntime.binDefinition,
                validationSnapshot.binDefinition,
              ) ||
              currentRuntime.runtimeId !== validationSnapshot.runtimeId ||
              currentRuntime.ownerGeneration !==
                validationSnapshot.ownerGeneration ||
              currentRuntime.protocolVersion !==
                validationSnapshot.protocolVersion ||
              currentRuntime.runtimeControlUrl !==
                validationSnapshot.runtimeControlUrl ||
              !isDeepStrictEqual(
                currentRuntime.runtimeBinDefinition,
                validationSnapshot.runtimeBinDefinition,
              ) ||
              currentRuntime.disconnected ||
              currentRuntime.lastHeartbeatAt === null ||
              Date.now() - currentRuntime.lastHeartbeatAt.getTime() >
                runtimeHeartbeatTimeoutMs
            ) {
              return failure(
                409,
                "configuration_changed",
                "Configuration or runtime declaration changed during native validation; update was not saved.",
                ["config"],
              );
            }
          }
          const invalidIdlePolicy = validateRuntimeSleepIdlePolicy(
            binDefinition,
            idleTimeoutSeconds,
            idlePolicyPath,
          );
          if (invalidIdlePolicy !== undefined)
            return {
              ok: false as const,
              status: 400 as const,
              error: invalidIdlePolicy,
            };

          // Use PostgreSQL now() to retain transaction time on UPDATE because Drizzle has no helper for it.
          const [updated] = await transaction
            .update(binConfigurations)
            .set({
              identityId: checked.data.identityId ?? existing.identityId,
              config,
              ...(checked.data.config === undefined
                ? {}
                : { configNativeValid: true }),
              runtimeSleepIdleTimeoutSeconds: idleTimeoutSeconds,
              updatedAt: sql`now()`,
            })
            .where(eq(binConfigurations.id, id))
            .returning(binSelection);
          if (updated === undefined)
            throw new Error("The bin update returned no record.");
          return { ok: true as const, value: rowToConfiguration(updated) };
        });
      };

      if (
        checked.data.config !== undefined &&
        containerCoordinator !== undefined
      ) {
        const existingBin = await selectBin(database, id);
        if (existingBin === undefined) return notFound(id);
        const wake = await containerCoordinator.ensureAwakeAndRun(
          id,
          applyUpdate,
        );
        if (!wake.ok) {
          return failure(
            409,
            "runtime_configuration_validation_unavailable",
            wake.message,
            ["config"],
          );
        }
        return wake.value;
      }

      const result = await applyUpdate();
      if (result.ok && requestedIdleTimeout !== undefined) {
        await containerCoordinator?.onIdlePolicyUpdated(
          id,
          result.value.runtimeSleep.idleTimeoutSeconds,
        );
      }
      return result;
    },

    async setBinStatus(id, status) {
      const result = await database.transaction<BinOperation<BinConfiguration>>(
        async (transaction) => {
          // Use PostgreSQL now() to retain transaction time because Drizzle only has a default helper for INSERT.
          const [bin] = await transaction
            .update(binConfigurations)
            .set({ status, updatedAt: sql`now()` })
            .where(eq(binConfigurations.id, id))
            .returning(binSelection);
          if (bin === undefined) return notFound(id);
          if (status === "disabled") {
            // Active runs keep using their snapshots. Disabling the bin marks queued runs as failed.
            await transaction
              .update(manualRuns)
              .set({
                status: "failed",
                failure: {
                  code: "bin_disabled",
                  message:
                    "The bin was disabled before the queued run started.",
                  impact: "The queued run has ended.",
                  requiresHuman: false,
                },
                finishedAt: sql`clock_timestamp()`,
              })
              .where(
                and(eq(manualRuns.binId, id), eq(manualRuns.status, "queued")),
              );
          }
          return { ok: true, value: rowToConfiguration(bin) };
        },
      );
      if (result.ok && status === "disabled") {
        await containerCoordinator?.markWorkCompleted(id);
      }
      return result;
    },

    async removeBin(id) {
      const result = await database.transaction(async (transaction) => {
        const [bin] = await transaction
          .select({ id: binConfigurations.id })
          .from(binConfigurations)
          .where(eq(binConfigurations.id, id))
          .for("update");
        if (bin === undefined) return notFound<{ readonly id: string }>(id);

        await transaction
          .update(manualRuns)
          .set({
            status: "failed",
            failure: {
              code: "bin_removed",
              message:
                "The bin configuration was removed before the queued run started.",
              impact: "The queued run has ended.",
              requiresHuman: false,
            },
            finishedAt: sql`clock_timestamp()`,
          })
          .where(
            and(eq(manualRuns.binId, id), eq(manualRuns.status, "queued")),
          );
        const [removed] = await transaction
          .delete(binConfigurations)
          .where(eq(binConfigurations.id, id))
          .returning({ id: binConfigurations.id });
        return removed === undefined
          ? notFound<{ readonly id: string }>(id)
          : { ok: true as const, value: removed };
      });
      if (result.ok) containerCoordinator?.onBinRemoved(id);
      return result;
    },
  };
}
