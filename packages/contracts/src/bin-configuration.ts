// Shared contracts for archives, queries, runs, and source adapters, independent of HTTP and business implementations.
import * as z from "zod";

import {
  archiveSearchSummaryFieldPathSchema,
  sourceAdapterSearchRelationsMapSchema,
  validateSourceAdapterSummaryFields,
} from "./archive-extensions.ts";
import {
  postgresTextSchema,
  registerPostgresJsonSchemaProjection,
  toPostgresJsonSchema,
  validatePostgresJsonText,
  withPostgresJsonSchemaProjection,
} from "./postgres-text.ts";
import {
  runtimeActiveHumanSessionSchema,
  runtimeHumanSessionControlSchema,
  runtimeHumanSessionEventSchema,
} from "./runtime-human-session.ts";
import { sourceAdapterIdSchema } from "./source-adapter-id.ts";

export { sourceAdapterIdSchema };

export const binIdSchema = postgresTextSchema
  .min(1, "The bin ID must not be empty.")
  .max(128, "The bin ID must not exceed 128 characters.")
  .regex(
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u,
    "The bin ID can contain only letters, digits, periods, underscores, and hyphens.",
  );

export const identityIdSchema = postgresTextSchema
  .min(1, "The access identity ID must not be empty.")
  .max(256, "The access identity ID must not exceed 256 characters.");

function isPlainJsonObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

const jsonObjectBaseSchema = z.custom<Record<string, unknown>>(
  isPlainJsonObject,
  { message: "This field must be a JSON object." },
);

/** JSON object on the wire. The source adapter's declared JSON Schema validates the configuration. */
export const jsonObjectSchema = withPostgresJsonSchemaProjection(
  jsonObjectBaseSchema.superRefine((object, context) => {
    validatePostgresJsonText(object, context);
  }),
);

registerPostgresJsonSchemaProjection(
  jsonObjectBaseSchema,
  jsonObjectSchema,
  z.record(postgresTextSchema, z.unknown()),
);

/** A source adapter uses JSON Schema to declare its runtime configuration, action parameters, and output. */
export const jsonSchemaDocumentSchema = jsonObjectSchema;

export const sourceAdapterActionNameSchema = postgresTextSchema.regex(
  /^[a-z][a-z0-9-]*$/u,
  "The action name can contain only lowercase letters, digits, and hyphens.",
);

export const sourceAdapterActionSchema = withPostgresJsonSchemaProjection(
  z.object({
    description: postgresTextSchema.min(
      1,
      "The action description must not be empty.",
    ),
    params: jsonSchemaDocumentSchema,
    output: jsonSchemaDocumentSchema,
    report: jsonSchemaDocumentSchema.optional(),
  }),
);

export const sourceAdapterActionsRecordSchema = z.record(
  sourceAdapterActionNameSchema,
  sourceAdapterActionSchema,
);

/** Compact action discovery returned before a caller selects one action. */
export const sourceAdapterActionSummarySchema = z
  .object({
    description: postgresTextSchema.min(
      1,
      "Action description must not be empty.",
    ),
  })
  .strict();

/** `bin actions` lists action names and descriptions without loading schemas. */
export const sourceAdapterActionListSchema = withPostgresJsonSchemaProjection(
  z
    .object({
      actions: z.record(
        sourceAdapterActionNameSchema,
        sourceAdapterActionSummarySchema,
      ),
    })
    .strict(),
);

/** `bin actions <bin> <action>` returns the selected action's full declaration. */
export const sourceAdapterActionDiscoverySchema =
  withPostgresJsonSchemaProjection(
    z.object({ actions: sourceAdapterActionsRecordSchema }).strict(),
  );

/** An explicit discovery response for the dynamic configuration contract. */
export const binConfigSchemaDiscoverySchema = withPostgresJsonSchemaProjection(
  z
    .object({
      sourceAdapterId: sourceAdapterIdSchema,
      sourceAdapterVersion: postgresTextSchema.min(1),
      configSchema: jsonSchemaDocumentSchema,
    })
    .strict(),
);

const sourceAdapterManifestActionsSchema = sourceAdapterActionsRecordSchema.and(
  z.object({
    check: sourceAdapterActionSchema,
    collect: sourceAdapterActionSchema,
  }),
);

const sourceAdapterManifestStoredFieldsSchema = z.object({
  id: sourceAdapterIdSchema,
  version: postgresTextSchema.min(
    1,
    "The source adapter version must not be empty.",
  ),
  description: postgresTextSchema.optional(),
  configSchema: jsonSchemaDocumentSchema,
  extensionsSchema: jsonSchemaDocumentSchema,
  searchSummaryFields: z
    .array(archiveSearchSummaryFieldPathSchema)
    .max(32)
    .readonly()
    .optional(),
  searchRelations: sourceAdapterSearchRelationsMapSchema.optional(),
  stateSchema: jsonSchemaDocumentSchema.optional(),
  stateSnapshotSchema: jsonSchemaDocumentSchema.optional(),
  actions: sourceAdapterManifestActionsSchema,
  environment: z.object({
    browser: z.object({
      required: z.boolean(),
      profileReuseAfterRestart: z.boolean(),
      profileReuseUnavailableReason: postgresTextSchema.optional(),
    }),
  }),
});

const sourceAdapterManifestInputFieldsSchema = z.object({
  id: sourceAdapterIdSchema,
  version: postgresTextSchema.min(
    1,
    "The source adapter version must not be empty.",
  ),
  description: postgresTextSchema.optional(),
  configSchema: jsonSchemaDocumentSchema,
  extensionsSchema: jsonSchemaDocumentSchema,
  searchSummaryFields: z
    .array(archiveSearchSummaryFieldPathSchema)
    .max(32)
    .readonly()
    .optional(),
  searchRelations: sourceAdapterSearchRelationsMapSchema.optional(),
  stateSchema: jsonSchemaDocumentSchema.optional(),
  stateSnapshotSchema: jsonSchemaDocumentSchema.optional(),
  actions: sourceAdapterManifestActionsSchema,
  environment: z.object({
    browser: z.object({
      required: z.boolean(),
      profileReuseAfterRestart: z.boolean(),
      profileReuseUnavailableReason: postgresTextSchema
        .min(1, "The reason must not be empty.")
        .optional(),
    }),
  }),
});

const sourceAdapterManifestCheckedSchema =
  sourceAdapterManifestInputFieldsSchema.superRefine(
    (sourceAdapter, context) => {
      if (
        sourceAdapter.environment.browser.required &&
        !sourceAdapter.environment.browser.profileReuseAfterRestart &&
        sourceAdapter.environment.browser.profileReuseUnavailableReason ===
          undefined
      ) {
        context.addIssue({
          code: "custom",
          path: ["environment", "browser", "profileReuseUnavailableReason"],
          message:
            "Provide a reason when the browser profile cannot be reused after shutdown.",
        });
      }
      if (sourceAdapter.searchSummaryFields !== undefined) {
        for (const issue of validateSourceAdapterSummaryFields(
          sourceAdapter.extensionsSchema,
          sourceAdapter.searchSummaryFields,
        )) {
          context.addIssue({
            code: "custom",
            path: ["searchSummaryFields", issue.index],
            message: issue.message,
          });
        }
      }
    },
  );

registerPostgresJsonSchemaProjection(
  sourceAdapterManifestInputFieldsSchema,
  sourceAdapterManifestCheckedSchema,
  sourceAdapterManifestInputFieldsSchema,
);

/** The persisted manifest parser accepts the blank or missing profile reuse reason allowed by earlier versions. */
export const sourceAdapterManifestStoredSchema =
  withPostgresJsonSchemaProjection(sourceAdapterManifestStoredFieldsSchema);

/** Validates new and updated manifests. If the required browser cannot reuse its profile, the manifest must give a reason. */
export const sourceAdapterManifestSchema = withPostgresJsonSchemaProjection(
  sourceAdapterManifestCheckedSchema,
);

export const runtimeSleepIdleTimeoutSecondsSchema = z
  .number()
  .int("Runtime sleep idle timeout must be an integer number of seconds.")
  .min(0, "Runtime sleep idle timeout cannot be negative.")
  .max(2_147_483, "Runtime sleep idle timeout cannot exceed 2147483 seconds.");

export const runtimeSleepPolicySchema = withPostgresJsonSchemaProjection(
  z
    .object({
      idleTimeoutSeconds: runtimeSleepIdleTimeoutSecondsSchema.nullable(),
    })
    .strict(),
);

export const runtimeSleepPhaseSchema = z.enum([
  "stopping",
  "sleeping",
  "waking",
]);

export const runtimeWakeErrorSchema = z
  .object({
    code: postgresTextSchema.min(1),
    message: postgresTextSchema.min(1),
    at: z.iso.datetime().optional(),
  })
  .strict();

export type RuntimeWakeError = z.infer<typeof runtimeWakeErrorSchema>;

export const browserPowerStatusSchema = z.enum([
  "unavailable",
  "stopped",
  "starting",
  "ready",
  "stopping",
  "unknown",
]);

const browserPowerFieldsSchema = z
  .object({
    status: browserPowerStatusSchema,
    error: z
      .object({
        code: z.enum([
          "browser_start_failed",
          "browser_stop_failed",
          "browser_interrupted",
        ]),
        message: postgresTextSchema.min(1),
      })
      .strict()
      .optional(),
  })
  .strict();

const browserPowerCheckedSchema = browserPowerFieldsSchema.superRefine(
  (power, context) => {
    if (power.status === "unknown" && power.error === undefined) {
      context.addIssue({
        code: "custom",
        path: ["error"],
        message: "Provide a reason when the browser state is unknown.",
      });
    } else if (power.status !== "unknown" && power.error !== undefined) {
      context.addIssue({
        code: "custom",
        path: ["error"],
        message:
          "A lifecycle error is allowed only when the browser state is unknown.",
      });
    }
  },
);

registerPostgresJsonSchemaProjection(
  browserPowerFieldsSchema,
  browserPowerCheckedSchema,
  browserPowerFieldsSchema,
);

export const browserPowerSchema = withPostgresJsonSchemaProjection(
  browserPowerCheckedSchema,
);

export type BrowserPower = z.infer<typeof browserPowerSchema>;

/** Persisted bin runtime configuration. It accepts existing manifests under the stored-data rules. */
export const binConfigurationSettingsSchema = withPostgresJsonSchemaProjection(
  z.object({
    id: binIdSchema,
    sourceAdapter: sourceAdapterManifestStoredSchema,
    identityId: identityIdSchema,
    config: jsonObjectSchema,
  }),
);

export const binUpdateInputSchema = withPostgresJsonSchemaProjection(
  z
    .object({
      identityId: identityIdSchema.optional(),
      config: jsonObjectSchema.optional(),
      runtimeSleep: runtimeSleepPolicySchema.optional(),
    })
    .strict()
    .refine((value) => Object.keys(value).length > 0, {
      message: "Provide at least one field to update.",
    }),
);

export const binStatusSchema = z.enum(["active", "disabled"]);

export const runtimeHeartbeatIntervalMs = 2_000;
export const runtimeHeartbeatTimeoutMs = 8_000;
export const runtimeProtocolVersion = 10;

const sourceAccessSnapshotGroupSchema = z
  .object({
    lastAdmittedAt: z.iso
      .datetime()
      .optional()
      .describe("Most recent active access permit for this source group."),
    cooldownUntil: z.iso
      .datetime()
      .optional()
      .describe(
        "Earliest admission time after the server's Retry-After cooldown.",
      ),
    latestLimitStatus: z
      .union([z.literal(429), z.literal(503)])
      .optional()
      .describe("Most recent HTTP status that set the current cooldown."),
  })
  .describe(
    "Most recent confirmed active access and server cooldown for the source group.",
  );

export const sourceAccessRuntimeSnapshotSchema = z.discriminatedUnion(
  "status",
  [
    z.object({
      status: z.literal("available"),
      groups: z
        .record(
          z.string().regex(/^[a-z][a-z0-9-]{0,63}$/u),
          sourceAccessSnapshotGroupSchema,
        )
        .describe(
          "Known access state by the adapter's stable source group IDs.",
        ),
    }),
    z.object({
      status: z.literal("unavailable"),
      reason: z
        .literal("persistent_state_unavailable")
        .describe(
          "The runtime could not read or persist source access state and blocked later active requests.",
        ),
    }),
  ],
);

/** Source state reported in runtime heartbeats. Core stores it and exposes a read projection. */
export const runtimeSourceStateSnapshotSchema = z
  .object({
    updatedAt: z.iso
      .datetime()
      .describe("UTC time when the runtime created this snapshot."),
    sourceAccess: sourceAccessRuntimeSnapshotSchema.describe(
      "Current state reported by the SDK's shared source access coordinator.",
    ),
    sync: jsonObjectSchema
      .optional()
      .describe(
        "Public incremental sync state declared by the adapter and reported in the same runtime snapshot.",
      ),
  })
  .strict();

/** The bin get response reports the source state and the freshness of its snapshot separately. */
export const sourceStateSnapshotSchema = z
  .discriminatedUnion("freshness", [
    z.object({
      freshness: z
        .literal("unknown")
        .describe("This bin has never reported a source state snapshot."),
      sourceAccess: z.object({ status: z.literal("unknown") }).strict(),
    }),
    z.object({
      freshness: z
        .literal("current")
        .describe("The runtime is online and the snapshot is current."),
      updatedAt: z.iso
        .datetime()
        .describe("UTC time when the runtime generated the latest snapshot."),
      sourceAccess: sourceAccessRuntimeSnapshotSchema,
      sync: jsonObjectSchema.optional(),
    }),
    z.object({
      freshness: z
        .literal("stale")
        .describe("The runtime is offline or its heartbeat has expired."),
      updatedAt: z.iso
        .datetime()
        .describe("UTC time when the runtime generated its last snapshot."),
      sourceAccess: sourceAccessRuntimeSnapshotSchema,
      sync: jsonObjectSchema.optional(),
    }),
  ])
  .describe(
    "Freshness and contents of the last source state snapshot as returned by bin get.",
  );
export const runtimeConfigurationValidationPath =
  "/internal/configuration/validate";
export const runtimeActionParametersValidationPath =
  "/internal/action-params/validate";
export const runtimeControlUrlSchema = z
  .url("The runtime control address must be an HTTP URL.")
  .refine((value) => {
    const protocol = new URL(value).protocol;
    return protocol === "http:" || protocol === "https:";
  }, "The runtime control address must use HTTP or HTTPS.");

export const runtimeConfigurationValidationInputSchema = z
  .object({
    sourceAdapterId: sourceAdapterIdSchema,
    sourceAdapterVersion: postgresTextSchema.min(1),
    config: jsonObjectSchema,
  })
  .strict();

export const runtimeConfigurationValidationResultSchema = z.discriminatedUnion(
  "valid",
  [
    z.object({ valid: z.literal(true) }).strict(),
    z
      .object({
        valid: z.literal(false),
        error: z
          .object({
            code: z.enum([
              "invalid_configuration",
              "source_adapter_version_mismatch",
            ]),
            message: postgresTextSchema,
            path: z.array(z.union([z.string(), z.number()])).optional(),
          })
          .strict(),
      })
      .strict(),
  ],
);

export const runtimeActionParametersValidationInputSchema = z
  .object({
    sourceAdapterId: sourceAdapterIdSchema,
    sourceAdapterVersion: postgresTextSchema.min(1),
    action: sourceAdapterActionNameSchema,
    params: jsonObjectSchema,
  })
  .strict();

export const runtimeActionParametersValidationResultSchema =
  z.discriminatedUnion("valid", [
    z.object({ valid: z.literal(true) }).strict(),
    z
      .object({
        valid: z.literal(false),
        error: z
          .object({
            code: z.enum([
              "action_not_found",
              "invalid_action_parameters",
              "source_adapter_version_mismatch",
            ]),
            message: postgresTextSchema,
            path: z.array(z.union([z.string(), z.number()])).optional(),
          })
          .strict(),
      })
      .strict(),
  ]);

export const runtimeEnvironmentKindSchema = z.enum(["lightweight", "browser"]);
export type RuntimeEnvironmentKind = z.infer<
  typeof runtimeEnvironmentKindSchema
>;

const runtimeEnvironmentBrowserFieldsSchema = z.object({
  available: z.boolean(),
  profileReuseAfterRestart: z.boolean(),
});

/** Persisted snapshots from older protocols can omit power. New heartbeat validation requires it. */
export const runtimeEnvironmentStoredSchema = z.object({
  kind: runtimeEnvironmentKindSchema,
  browser: runtimeEnvironmentBrowserFieldsSchema.extend({
    power: browserPowerSchema.optional(),
  }),
});

export const runtimeEnvironmentSchema = z.object({
  kind: runtimeEnvironmentKindSchema,
  browser: runtimeEnvironmentBrowserFieldsSchema.extend({
    power: browserPowerSchema,
  }),
});

const runtimeOwnerGenerationSchema = postgresTextSchema
  .regex(
    /^[1-9][0-9]*$/u,
    "The runtime ownership generation must be a positive decimal integer.",
  )
  .refine(
    (value) =>
      value.length < 19 ||
      (value.length === 19 && value <= "9223372036854775807"),
    "The runtime ownership generation exceeds the PostgreSQL bigint range.",
  );

const runtimeHeartbeatFieldsSchema = z.object({
  runtimeId: postgresTextSchema.min(1),
  ownerGeneration: runtimeOwnerGenerationSchema,
  ownerLockAcquired: z.literal(true),
  activeRunId: z.string().uuid().nullable(),
  claimInFlight: z.boolean(),
  stoppedRunId: z.string().uuid().optional(),
  activeHumanSession: runtimeActiveHumanSessionSchema.nullable().optional(),
  humanSessionEvent: runtimeHumanSessionEventSchema.optional(),
  sourceAdapter: sourceAdapterManifestStoredSchema,
  environment: runtimeEnvironmentSchema,
  sourceStateSnapshot: runtimeSourceStateSnapshotSchema.optional(),
});

const runtimeHeartbeatCurrentSchema = runtimeHeartbeatFieldsSchema.extend({
  protocolVersion: z.literal(runtimeProtocolVersion),
  runtimeControlUrl: runtimeControlUrlSchema,
});

export const runtimeHeartbeatInputSchema = withPostgresJsonSchemaProjection(
  runtimeHeartbeatCurrentSchema,
);

export const runtimeDisconnectInputSchema = z.object({
  runtimeId: postgresTextSchema.min(1),
  ownerLockAcquired: z.literal(true),
  activeRunId: z.null(),
  claimInFlight: z.literal(false),
});

export const runtimeExecutionSchema = z.discriminatedUnion("status", [
  z.object({
    status: z.literal("online"),
    runtimeId: postgresTextSchema,
    environment: runtimeEnvironmentSchema,
    lastHeartbeatAt: z.iso.datetime(),
    sourceStateSnapshot: sourceStateSnapshotSchema,
  }),
  z.object({
    status: z.literal("sleeping"),
    phase: runtimeSleepPhaseSchema,
    runtimeId: postgresTextSchema.optional(),
    lastHeartbeatAt: z.iso.datetime().optional(),
    lastWakeError: runtimeWakeErrorSchema.optional(),
    sourceStateSnapshot: sourceStateSnapshotSchema,
  }),
  z.object({
    status: z.literal("offline"),
    reason: z.enum([
      "runtime_not_connected",
      "heartbeat_expired",
      "runtime_protocol_outdated",
    ]),
    runtimeId: postgresTextSchema.optional(),
    lastHeartbeatAt: z.iso.datetime().optional(),
    lastWakeError: runtimeWakeErrorSchema.optional(),
    sourceStateSnapshot: sourceStateSnapshotSchema,
  }),
  z.object({
    status: z.literal("incompatible"),
    runtimeId: postgresTextSchema,
    lastHeartbeatAt: z.iso.datetime(),
    error: z.object({
      code: z.enum([
        "runtime_manifest_mismatch",
        "runtime_configuration_incompatible",
        "runtime_environment_incompatible",
        "runtime_owner_mismatch",
      ]),
      message: postgresTextSchema,
      path: z.array(z.union([z.string(), z.number()])),
    }),
    sourceStateSnapshot: sourceStateSnapshotSchema,
  }),
]);

export const binConfigurationSchema = withPostgresJsonSchemaProjection(
  z.object({
    id: binIdSchema,
    sourceAdapter: sourceAdapterManifestStoredSchema,
    identityId: identityIdSchema,
    config: jsonObjectSchema,
    runtimeSleep: runtimeSleepPolicySchema,
    status: binStatusSchema,
    execution: runtimeExecutionSchema,
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  }),
);

const binExecutionStatusSchema = z.enum([
  "online",
  "sleeping",
  "offline",
  "incompatible",
]);

/** Stable, concise identity and runtime status for each entry in `bin list`. */
export const binListItemSchema = withPostgresJsonSchemaProjection(
  z
    .object({
      id: binIdSchema,
      sourceAdapterId: sourceAdapterIdSchema,
      status: binStatusSchema,
      execution: z.object({ status: binExecutionStatusSchema }).strict(),
    })
    .strict(),
);

/** Empty lists retain the same explicit collection shape as populated lists. */
export const binListSchema = withPostgresJsonSchemaProjection(
  z.object({ bins: z.array(binListItemSchema).readonly() }).strict(),
);

const binExecutionSummarySchema = z.discriminatedUnion("status", [
  z
    .object({
      status: z.literal("online"),
      runtimeId: postgresTextSchema,
      lastHeartbeatAt: z.iso.datetime(),
      environment: runtimeEnvironmentSchema,
    })
    .strict(),
  z
    .object({
      status: z.literal("sleeping"),
      phase: runtimeSleepPhaseSchema,
      runtimeId: postgresTextSchema.optional(),
      lastHeartbeatAt: z.iso.datetime().optional(),
      lastWakeError: runtimeWakeErrorSchema.optional(),
    })
    .strict(),
  z
    .object({
      status: z.literal("offline"),
      reason: z.enum([
        "runtime_not_connected",
        "heartbeat_expired",
        "runtime_protocol_outdated",
      ]),
      runtimeId: postgresTextSchema.optional(),
      lastHeartbeatAt: z.iso.datetime().optional(),
      lastWakeError: runtimeWakeErrorSchema.optional(),
    })
    .strict(),
  z
    .object({
      status: z.literal("incompatible"),
      runtimeId: postgresTextSchema,
      lastHeartbeatAt: z.iso.datetime(),
      error: z.object({
        code: z.enum([
          "runtime_manifest_mismatch",
          "runtime_configuration_incompatible",
          "runtime_environment_incompatible",
          "runtime_owner_mismatch",
        ]),
      }),
    })
    .strict(),
]);

const binSourceStateFreshnessSchema = z.discriminatedUnion("freshness", [
  z.object({ freshness: z.literal("unknown") }).strict(),
  z
    .object({
      freshness: z.literal("current"),
      updatedAt: z.iso.datetime(),
    })
    .strict(),
  z
    .object({
      freshness: z.literal("stale"),
      updatedAt: z.iso.datetime(),
    })
    .strict(),
]);

/**
 * Detailed bin configuration without adapter schemas or source-state payloads.
 * Snapshot freshness describes the evidence age and does not assert collection
 * coverage.
 */
export const binDetailsSchema = withPostgresJsonSchemaProjection(
  z
    .object({
      id: binIdSchema,
      sourceAdapterId: sourceAdapterIdSchema,
      identityId: identityIdSchema,
      config: jsonObjectSchema,
      runtimeSleep: runtimeSleepPolicySchema,
      status: binStatusSchema,
      execution: binExecutionSummarySchema,
      sourceStateSnapshot: binSourceStateFreshnessSchema,
      createdAt: z.iso.datetime(),
      updatedAt: z.iso.datetime(),
    })
    .strict(),
);

export const binErrorSchema = z.object({
  error: z.object({
    code: z.enum([
      "invalid_input",
      "invalid_manifest",
      "invalid_configuration",
      "bin_already_exists",
      "bin_not_found",
      "runtime_manifest_mismatch",
      "runtime_configuration_incompatible",
      "runtime_environment_incompatible",
      "runtime_owner_mismatch",
      "runtime_owner_active",
      "runtime_configuration_validation_unavailable",
      "configuration_changed",
    ]),
    message: postgresTextSchema,
    path: z.array(z.union([z.string(), z.number()])).optional(),
  }),
});

export type JsonObject = z.infer<typeof jsonObjectSchema>;
export type JsonSchema = z.infer<typeof jsonSchemaDocumentSchema>;
export type SourceAdapterManifest = z.infer<typeof sourceAdapterManifestSchema>;
export type BinUpdateInput = z.infer<typeof binUpdateInputSchema>;
export type BinConfiguration = z.infer<typeof binConfigurationSchema>;
export type BinListItem = z.infer<typeof binListItemSchema>;
export type BinDetails = z.infer<typeof binDetailsSchema>;
export type RuntimeEnvironment = z.infer<typeof runtimeEnvironmentSchema>;
export type RuntimeEnvironmentStored = z.infer<
  typeof runtimeEnvironmentStoredSchema
>;
export type RuntimeHeartbeatInput = z.infer<typeof runtimeHeartbeatInputSchema>;
export type RuntimeConfigurationValidationInput = z.infer<
  typeof runtimeConfigurationValidationInputSchema
>;
export type RuntimeConfigurationValidationResult = z.infer<
  typeof runtimeConfigurationValidationResultSchema
>;
export type RuntimeActionParametersValidationInput = z.infer<
  typeof runtimeActionParametersValidationInputSchema
>;
export type RuntimeActionParametersValidationResult = z.infer<
  typeof runtimeActionParametersValidationResultSchema
>;
export type RuntimeDisconnectInput = z.infer<
  typeof runtimeDisconnectInputSchema
>;
export const runtimeOwnershipClaimInputSchema = z.object({
  runtimeId: postgresTextSchema.min(1, "The runtime ID must not be empty."),
  runtimeControlUrl: runtimeControlUrlSchema,
  sourceAdapter: sourceAdapterManifestSchema,
});
export type RuntimeOwnershipClaimInput = z.infer<
  typeof runtimeOwnershipClaimInputSchema
>;

export const runtimeOwnershipClaimResultSchema = z.object({
  ownerGeneration: postgresTextSchema.min(
    1,
    "The runtime ownership generation must not be empty.",
  ),
});
export type RuntimeOwnershipClaimResult = z.infer<
  typeof runtimeOwnershipClaimResultSchema
>;

export const runtimeStateQuerySchema = z.object({
  runtimeId: postgresTextSchema.min(1, "The runtime ID must not be empty."),
  ownerGeneration: postgresTextSchema.min(
    1,
    "The runtime ownership generation must not be empty.",
  ),
});
export type RuntimeStateQuery = z.infer<typeof runtimeStateQuerySchema>;

export const runtimeStateResultSchema = z.object({
  persistentState: jsonObjectSchema.optional(),
  sourceAccess: z.unknown().optional(),
});
export type RuntimeStateResult = z.infer<typeof runtimeStateResultSchema>;

export const runtimeStateUpdateInputSchema = z.object({
  runtimeId: postgresTextSchema.min(1, "The runtime ID must not be empty."),
  ownerGeneration: postgresTextSchema.min(
    1,
    "The runtime ownership generation must not be empty.",
  ),
  persistentState: jsonObjectSchema.optional(),
  sourceAccess: z.unknown().optional(),
});
export type RuntimeStateUpdateInput = z.infer<
  typeof runtimeStateUpdateInputSchema
>;

export const runtimeStateUpdateResultSchema = z.object({
  ok: z.literal(true),
});
export type RuntimeStateUpdateResult = z.infer<
  typeof runtimeStateUpdateResultSchema
>;

export type RuntimeExecution = z.infer<typeof runtimeExecutionSchema>;
export type SourceStateSnapshot = z.infer<typeof sourceStateSnapshotSchema>;
export type RuntimeSourceStateSnapshot = z.infer<
  typeof runtimeSourceStateSnapshotSchema
>;
export type BinError = z.infer<typeof binErrorSchema>["error"];
export type BinOperation<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly status: 400 | 404 | 409;
      readonly error: BinError;
    };
export type BinConfigurationOperations = {
  listBins(): Promise<readonly BinConfiguration[]>;
  getBin(id: string): Promise<BinOperation<BinConfiguration>>;
  updateBin(
    id: string,
    input: BinUpdateInput,
  ): Promise<BinOperation<BinConfiguration>>;
  setBinStatus(
    id: string,
    status: "active" | "disabled",
  ): Promise<BinOperation<BinConfiguration>>;
  removeBin(id: string): Promise<BinOperation<{ readonly id: string }>>;
};

export type RuntimeConnectionOperations = {
  getExecution(id: string): Promise<BinOperation<RuntimeExecution>>;
  heartbeat(
    binId: string,
    input: RuntimeHeartbeatInput,
  ): Promise<BinOperation<RuntimeHeartbeatResult>>;
  disconnect(
    binId: string,
    input: RuntimeDisconnectInput,
  ): Promise<BinOperation<RuntimeExecution>>;
  claimOwnership(
    binId: string,
    input: RuntimeOwnershipClaimInput,
  ): Promise<BinOperation<RuntimeOwnershipClaimResult>>;
  getState(
    binId: string,
    query: RuntimeStateQuery,
  ): Promise<BinOperation<RuntimeStateResult>>;
  putState(
    binId: string,
    input: RuntimeStateUpdateInput,
  ): Promise<BinOperation<RuntimeStateUpdateResult>>;
};

export const runtimeHeartbeatResultSchema = runtimeExecutionSchema.and(
  z.object({
    humanSession: runtimeHumanSessionControlSchema.optional(),
  }),
);

export type RuntimeHeartbeatResult = z.infer<
  typeof runtimeHeartbeatResultSchema
>;

/** Generates input JSON Schema using the same native Zod 4 interface as runtime validation. */
export function toInputJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return toPostgresJsonSchema(schema, "input");
}
