import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { readFile, rename, rm } from "node:fs/promises";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { setTimeout as delay } from "node:timers/promises";

import { createApiClient } from "@binny/api/client";
import { validationFailure } from "@binny/api/validation";
import {
  archiveBatchReadInputDiagnostic,
  archiveBatchReadInputSchema,
  archiveBatchReadResponseSchema,
  archiveCommitSchema,
  archiveErrorSchema,
  archiveIdentifierSchema,
  archiveItemReadSchema,
  archiveItemDeletionResultSchema,
  archiveRelationPageSchema,
  archiveResourceMetadataSchema,
  archiveRevisionDiffSchema,
  archiveRevisionReadSchema,
  archiveSearchInputIssue,
  archiveSearchInputDiagnostic,
  archiveSearchInputSchema,
  archiveSearchPageSchema,
  archiveSnapshotSequenceSchema,
  archiveQueryContractPath,
  archiveQueryContractVersion,
  publicApiProtocolVersion,
  serviceCapabilities,
  serviceMetadataSchema,
  archiveTimelinePageSchema,
  binConfigSchemaDiscoverySchema,
  binExtensionFieldsDiscoverySchema,
  binDetailsSchema,
  binListSchema,
  binActionDiscoverySchema,
  binActionListSchema,
  binErrorSchema,
  binIdSchema,
  runtimeSleepIdleTimeoutSecondsSchema,
  binActionNameSchema,
  identityIdSchema,
  humanOpenReadyRecordSchema,
  humanOpenWaitingRecordSchema,
  humanSessionErrorSchema,
  humanSessionFailureSchema,
  humanSessionSchema,
  humanSessionStateSchema,
  jsonObjectSchema,
  manualRunErrorSchema,
  manualRunListPageSchema,
  manualRunListQuerySchema,
  manualRunSchema,
  type ManualRun,
  type SourceTime,
  postgresTextSchema,
  scheduleCreateInputSchema,
  scheduleDeleteResultSchema,
  scheduleErrorSchema,
  scheduleListPageSchema,
  scheduleListQuerySchema,
  scheduleOverlapPolicySchema,
  scheduleSchema,
  type Schedule,
  scheduleUpdateInputSchema,
  withPostgresJsonSchemaProjection,
} from "@binny/contracts";
import {
  CliWriteError,
  defineCli,
  executeCli,
  helpCapability,
  parseCliInvocation,
  schemaCapability,
  text,
  versionCapability,
  type DataFact,
  type FieldDefinitions,
  type WriteCliOutput,
} from "@boringparts/cli-contract";
import { isNodeBrokenPipe } from "@boringparts/cli-contract/node";
import * as z from "zod";

import type { CliCommandIdentity } from "./cli-command-identity.ts";
import {
  fetchMetadataDocument,
  metadataFailureReasonSchema,
  type MetadataRetryOptions,
  type ServiceCompatibilityFailure,
} from "./metadata-http.ts";

export type CliRuntime = {
  readonly argv: readonly string[];
  readonly write: WriteCliOutput;
  readonly identity: CliCommandIdentity;
  readonly apiUrl?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly metadataRetry?: MetadataRetryOptions;
  readonly readStdin?: () => Promise<string>;
};

type CliDependencies = {
  readonly createClient: (
    fetchOverride?: typeof globalThis.fetch,
  ) => ReturnType<typeof createApiClient>;
  readonly apiUrl: string;
  readonly getServiceMetadata: () => Promise<ServiceMetadataDocument>;
  readonly fetchImplementation?: typeof globalThis.fetch;
  readonly metadataRetry?: MetadataRetryOptions;
  readonly readStdin?: () => Promise<string>;
};

type ServiceMetadataDocument =
  | {
      readonly ok: true;
      readonly metadata: z.infer<typeof serviceMetadataSchema>;
    }
  | { readonly ok: false; readonly error: ServiceCompatibilityFailure };

async function saveResourceBody(
  response: Response,
  outputPath: string,
): Promise<void> {
  const body = response.body;
  if (body === null) throw new Error("The resource response has no body.");
  const resolvedPath = path.resolve(outputPath);
  const temporaryPath = path.join(
    path.dirname(resolvedPath),
    `.${path.basename(resolvedPath)}.binny-${randomUUID()}.tmp`,
  );
  try {
    await pipeline(
      body,
      createWriteStream(temporaryPath, { flags: "wx", mode: 0o600 }),
    );
    await rename(temporaryPath, resolvedPath);
  } catch (error) {
    await rm(temporaryPath, { force: true });
    throw error;
  }
}

const jsonTextSchema = z.string().transform((source, context) => {
  try {
    return JSON.parse(source) as unknown;
  } catch {
    context.addIssue({
      code: "custom",
      message: "Provide valid JSON.",
    });
    return z.NEVER;
  }
});

const jsonObjectTextSchema = withPostgresJsonSchemaProjection(
  jsonTextSchema.pipe(jsonObjectSchema),
);
const queryOption = "--query";
const queryFileOption = "--query-file";
const queryStdinOption = "--query-stdin";
const referencesOption = "--references";
const idleTimeoutOption = "--idle-timeout-seconds";
const cliArchiveSearchInputSchema = z
  .object({
    query: postgresTextSchema.optional(),
    queryFile: z.string().min(1).optional(),
    queryStdin: z.boolean().optional(),
  })
  .strict();
const runtimeSleepIdleTimeoutOptionSchema = z.string();

function parseIdleTimeoutOption(
  value: string,
):
  | { readonly value: number | null }
  | { readonly error: z.infer<typeof errorOutputSchema> } {
  if (value === "disabled") return { value: null };
  if (!/^(?:0|[1-9]\d*)$/u.test(value)) {
    return {
      error: {
        code: "invalid_input",
        message:
          "Idle timeout must be an integer number of seconds between 0 and 2147483, or disabled.",
        path: ["runtimeSleep", "idleTimeoutSeconds"],
      },
    };
  }
  const parsed = runtimeSleepIdleTimeoutSecondsSchema.safeParse(Number(value));
  return parsed.success
    ? { value: parsed.data }
    : {
        error: {
          code: "invalid_input",
          message:
            parsed.error.issues[0]?.message ??
            "Runtime sleep idle timeout is invalid.",
          path: ["runtimeSleep", "idleTimeoutSeconds"],
        },
      };
}
const apiUrlOptionField = {
  kind: "valueOption",
  longOption: "--url",
  placeholder: "url",
  description:
    "Service URL. Overrides BINNY_API_URL. The default is http://localhost:3000.",
} as const;
const apiUrlValueSchema = z.string().url().optional();

function onlineFields<const Fields extends FieldDefinitions>(
  fields: Fields,
): Fields & { readonly apiUrl: typeof apiUrlOptionField } {
  return { ...fields, apiUrl: apiUrlOptionField };
}

function onlineInput<
  Shape extends z.core.$ZodShape,
  Config extends z.core.$ZodObjectConfig,
>(
  schema: z.ZodObject<Shape, Config> & {
    readonly shape: { readonly apiUrl?: never };
  },
) {
  return withPostgresJsonSchemaProjection(
    schema.extend({ apiUrl: apiUrlValueSchema }),
  );
}

function omitApiUrl<Input extends { readonly apiUrl?: string | undefined }>(
  input: Input,
): Omit<Input, "apiUrl"> {
  const { apiUrl: _apiUrl, ...businessInput } = input;
  return businessInput;
}

function withHttpApiCheck<
  Input extends { readonly apiUrl?: string | undefined },
  Outcome extends {
    readonly failure: {
      readonly apiError: (payload: CliApiError) => FailureResult;
    };
  },
  Result,
  FailureResult,
>(
  handler: (context: {
    readonly input: Omit<Input, "apiUrl">;
    readonly dependencies: CliDependencies;
    readonly outcome: Outcome;
  }) => Promise<Result | FailureResult> | Result | FailureResult,
): (context: {
  readonly input: Input;
  readonly dependencies: CliDependencies;
  readonly outcome: Outcome;
}) => Promise<Result | FailureResult> {
  return async ({ input, dependencies, outcome }) => {
    const compatibilityFailure =
      await httpApiCompatibilityFailure(dependencies);
    if (compatibilityFailure !== undefined) {
      return outcome.failure.apiError(compatibilityFailure);
    }
    return await handler({
      input: omitApiUrl(input),
      dependencies,
      outcome,
    });
  };
}

const cliBinDetailsSchema = withPostgresJsonSchemaProjection(binDetailsSchema);
const cliBinListSchema = withPostgresJsonSchemaProjection(binListSchema);
const cliBinConfigSchemaDiscoverySchema = withPostgresJsonSchemaProjection(
  binConfigSchemaDiscoverySchema,
);

const cliBinActionDiscoverySchema = withPostgresJsonSchemaProjection(
  z.union([binActionListSchema, binActionDiscoverySchema]),
);
type CliActionSummary = z.infer<typeof binActionListSchema>["actions"][string];
type CliActionDeclaration = z.infer<
  typeof binActionDiscoverySchema
>["actions"][string];

function isCliActionDeclaration(
  action: CliActionSummary | CliActionDeclaration,
): action is CliActionDeclaration {
  return "params" in action;
}
const cliScheduleCreateInputSchema = withPostgresJsonSchemaProjection(
  z
    .object({
      binId: binIdSchema,
      expression: postgresTextSchema.min(1).max(256),
      timeZone: postgresTextSchema.min(1).max(128),
      action: binActionNameSchema,
      params: jsonObjectTextSchema.optional(),
      overlapPolicy: scheduleOverlapPolicySchema.default("queue"),
      disabled: z.boolean().optional(),
    })
    .strict(),
);
const cliScheduleUpdateInputSchema = withPostgresJsonSchemaProjection(
  z
    .object({
      binId: binIdSchema,
      scheduleId: z.string().uuid(),
      expression: postgresTextSchema.min(1).max(256).optional(),
      timeZone: postgresTextSchema.min(1).max(128).optional(),
      action: binActionNameSchema.optional(),
      params: jsonObjectTextSchema.optional(),
      overlapPolicy: scheduleOverlapPolicySchema.optional(),
    })
    .strict(),
);
const errorOutputSchema = z.union([
  // Keep the strict archive error first: earlier non-strict variants would
  // strip optional diagnostic evidence while accepting the same fields.
  archiveErrorSchema.shape.error,
  binErrorSchema.shape.error,
  manualRunErrorSchema.shape.error,
  humanSessionErrorSchema.shape.error,
  scheduleErrorSchema.shape.error,
  z
    .object({
      code: z.enum([
        "service_metadata_unavailable",
        "service_query_contract_unavailable",
        "incompatible_http_api_protocol",
        "incompatible_archive_query_contract",
        "service_capability_unavailable",
        "human_session_closed",
        "human_session_failed",
      ]),
      message: z.string(),
      reason: metadataFailureReasonSchema.optional(),
      httpStatus: z.int().min(100).max(599).optional(),
      attempts: z.int().positive().optional(),
    })
    .strict(),
  humanSessionFailureSchema,
]);
type CliApiError = z.infer<typeof errorOutputSchema>;

function httpApiProtocolFailure(
  httpApiVersion: number,
): ServiceCompatibilityFailure | undefined {
  if (httpApiVersion === publicApiProtocolVersion) return undefined;
  return {
    code: "incompatible_http_api_protocol",
    message:
      "Service uses HTTP API protocol " +
      String(httpApiVersion) +
      "; this CLI supports protocol " +
      String(publicApiProtocolVersion) +
      ".",
  };
}

async function httpApiCompatibilityFailure(
  dependencies: CliDependencies,
): Promise<ServiceCompatibilityFailure | undefined> {
  const result = await dependencies.getServiceMetadata();
  if (!result.ok) return result.error;
  return httpApiProtocolFailure(result.metadata.protocols.httpApi);
}

async function queryCompatibilityFailure(
  dependencies: CliDependencies,
  capability: string,
): Promise<ServiceCompatibilityFailure | undefined> {
  const protocolFailure = await httpApiCompatibilityFailure(dependencies);
  if (protocolFailure !== undefined) return protocolFailure;

  const result = await dependencies.getServiceMetadata();
  if (!result.ok) {
    return result.error;
  }

  if (
    result.metadata.contracts.archiveQuery.version !==
      archiveQueryContractVersion ||
    result.metadata.contracts.archiveQuery.path !== archiveQueryContractPath
  ) {
    return {
      code: "incompatible_archive_query_contract",
      message:
        "Service archive query contract version " +
        String(result.metadata.contracts.archiveQuery.version) +
        " (path " +
        result.metadata.contracts.archiveQuery.path +
        ") is incompatible with this CLI (supports version " +
        String(archiveQueryContractVersion) +
        ", path " +
        archiveQueryContractPath +
        ").",
    };
  }
  if (!result.metadata.capabilities.includes(capability)) {
    return {
      code: "service_capability_unavailable",
      message:
        "The service does not advertise the required capability: " +
        capability +
        ".",
    };
  }
  return undefined;
}

const serviceQueryOperationNames = ["search", "batch-read"] as const;
const serviceQueryPartNames = ["request", "response"] as const;
type ServiceQueryOperationName = (typeof serviceQueryOperationNames)[number];
type ServiceQueryPartName = (typeof serviceQueryPartNames)[number];

// The service contract uses camelCase operation keys; CLI selectors are kebab-case.
const serviceQueryOperationSourceKeys = {
  search: "search",
  "batch-read": "batchRead",
} as const satisfies Record<ServiceQueryOperationName, string>;

const serviceQueryJsonSchema = z.record(z.string(), z.unknown());
// Only the discovery envelope is validated; each query schema stays owned by the service.
const serviceQueryContractOperationSchema = z.looseObject({
  method: z.string().min(1),
  path: z.string().min(1),
  description: z.string().optional(),
  requestSchema: serviceQueryJsonSchema.optional(),
  responseSchema: serviceQueryJsonSchema.optional(),
});
const serviceQueryContractDocumentSchema = z.looseObject({
  version: z.int().positive(),
  operations: z.record(z.string(), serviceQueryContractOperationSchema),
});
type ServiceQueryContractDocument = z.infer<
  typeof serviceQueryContractDocumentSchema
>;

const serviceQueryContractInputSchema = z.object({
  operation: z.enum(serviceQueryOperationNames).optional(),
  part: z.enum(serviceQueryPartNames).optional(),
});

/**
 * CLI response shape. Schema values are copied from the service unchanged so
 * their internal references remain resolvable; unselected operations and parts
 * are omitted rather than truncated.
 */
const serviceQueryOperationOutputSchema = z
  .object({
    method: z.string(),
    path: z.string(),
    description: z.string().optional(),
    requestSchema: serviceQueryJsonSchema.optional(),
    responseSchema: serviceQueryJsonSchema.optional(),
  })
  .strict();
type ServiceQueryOperationOutput = z.infer<
  typeof serviceQueryOperationOutputSchema
>;
const serviceQueryContractOutputSchema = z
  .object({
    service: z
      .object({
        name: z.string(),
        version: z.string(),
      })
      .strict(),
    queryContract: z
      .object({
        version: z.int().positive(),
        path: z.string(),
        operations: z.record(z.string(), serviceQueryOperationOutputSchema),
      })
      .strict(),
  })
  .strict();
type ServiceQueryContractOutput = z.infer<
  typeof serviceQueryContractOutputSchema
>;

type ServiceQueryContractReadResult =
  | {
      readonly ok: true;
      readonly metadata: z.infer<typeof serviceMetadataSchema>;
      readonly document: ServiceQueryContractDocument;
    }
  | { readonly ok: false; readonly error: ServiceCompatibilityFailure };

/**
 * Reads the connected service's current query declarations. The CLI's local
 * archive query version is deliberately not used as a fallback: a differing
 * service version is still discoverable, but service metadata and the
 * `/meta/query` document must agree with each other.
 */
async function readServiceQueryContract(
  dependencies: CliDependencies,
): Promise<ServiceQueryContractReadResult> {
  const metadataResult = await dependencies.getServiceMetadata();
  if (!metadataResult.ok) return { ok: false, error: metadataResult.error };
  const metadata = metadataResult.metadata;

  const protocolFailure = httpApiProtocolFailure(metadata.protocols.httpApi);
  if (protocolFailure !== undefined)
    return { ok: false, error: protocolFailure };

  if (metadata.contracts.archiveQuery.path !== archiveQueryContractPath) {
    return {
      ok: false,
      error: {
        code: "incompatible_archive_query_contract",
        message:
          "The service advertises archive query contract path " +
          metadata.contracts.archiveQuery.path +
          "; this CLI reads " +
          archiveQueryContractPath +
          ".",
      },
    };
  }
  if (
    !metadata.capabilities.includes(serviceCapabilities.archiveQueryContract)
  ) {
    return {
      ok: false,
      error: {
        code: "service_capability_unavailable",
        message:
          "The service does not advertise the archive query contract capability: " +
          serviceCapabilities.archiveQueryContract +
          ".",
      },
    };
  }

  const fetched = await fetchMetadataDocument({
    ...(dependencies.fetchImplementation === undefined
      ? {}
      : { fetchImplementation: dependencies.fetchImplementation }),
    requestWithFetch: (attemptFetch) =>
      dependencies.createClient(attemptFetch).meta.query.$get(),
    spec: {
      failureCode: "service_query_contract_unavailable",
      targetLabel: "service archive query contract",
      endpointPath: archiveQueryContractPath,
      schema: serviceQueryContractDocumentSchema,
      trailingHint: "no local declarations were used",
    },
    ...(dependencies.metadataRetry === undefined
      ? {}
      : { retry: dependencies.metadataRetry }),
  });
  if (!fetched.ok) {
    return { ok: false, error: fetched.error };
  }
  if (fetched.document.version !== metadata.contracts.archiveQuery.version) {
    return {
      ok: false,
      error: {
        code: "incompatible_archive_query_contract",
        message:
          "The service archive query contract reports version " +
          String(fetched.document.version) +
          " but service metadata advertises version " +
          String(metadata.contracts.archiveQuery.version) +
          ".",
      },
    };
  }
  return { ok: true, metadata, document: fetched.document };
}

function selectedServiceQueryOperations(
  document: ServiceQueryContractDocument,
  operation: ServiceQueryOperationName | undefined,
): readonly ServiceQueryOperationName[] {
  if (operation !== undefined) return [operation];
  return serviceQueryOperationNames.filter(
    (name) =>
      document.operations[serviceQueryOperationSourceKeys[name]] !== undefined,
  );
}

function selectedServiceQueryOperation(
  read: Extract<ServiceQueryContractReadResult, { readonly ok: true }>,
  name: ServiceQueryOperationName,
  part: ServiceQueryPartName | undefined,
): ServiceQueryOperationOutput | ServiceCompatibilityFailure {
  const source =
    read.document.operations[serviceQueryOperationSourceKeys[name]];
  if (source === undefined) {
    return {
      code: "service_capability_unavailable",
      message:
        "The service archive query contract does not declare the " +
        name +
        " operation.",
    };
  }
  const operation: {
    method: string;
    path: string;
    description?: string;
    requestSchema?: Readonly<Record<string, unknown>>;
    responseSchema?: Readonly<Record<string, unknown>>;
  } = {
    method: source.method,
    path: source.path,
    ...(source.description === undefined
      ? {}
      : { description: source.description }),
  };
  if (part === undefined || part === "request") {
    if (source.requestSchema === undefined) {
      return {
        code: "service_query_contract_unavailable",
        message:
          "The service archive query contract does not declare a request schema for the " +
          name +
          " operation.",
      };
    }
    operation.requestSchema = source.requestSchema;
  }
  if (part === undefined || part === "response") {
    if (source.responseSchema === undefined) {
      return {
        code: "service_query_contract_unavailable",
        message:
          "The service archive query contract does not declare a response schema for the " +
          name +
          " operation.",
      };
    }
    operation.responseSchema = source.responseSchema;
  }
  return serviceQueryOperationOutputSchema.parse(operation);
}

function serviceQueryContractData(
  read: Extract<ServiceQueryContractReadResult, { readonly ok: true }>,
  operation: ServiceQueryOperationName | undefined,
  part: ServiceQueryPartName | undefined,
): ServiceQueryContractOutput | ServiceCompatibilityFailure {
  const operations: Record<string, ServiceQueryOperationOutput> = {};
  for (const name of selectedServiceQueryOperations(read.document, operation)) {
    const selected = selectedServiceQueryOperation(read, name, part);
    if ("code" in selected) return selected;
    operations[name] = selected;
  }
  if (Object.keys(operations).length === 0) {
    return {
      code: "service_capability_unavailable",
      message:
        "The service archive query contract declares none of the supported operations: " +
        serviceQueryOperationNames.join(", ") +
        ".",
    };
  }
  return {
    service: {
      name: read.metadata.product.name,
      version: read.metadata.product.version,
    },
    queryContract: {
      version: read.document.version,
      path: read.metadata.contracts.archiveQuery.path,
      operations,
    },
  };
}

const cliContracts = new Map<string, ReturnType<typeof buildCliContract>>();

/** Returns the compiled contract for an installed command name and version. */
export function createCliContract(identity: CliCommandIdentity) {
  const key = JSON.stringify([identity.commandName, identity.version]);
  const cached = cliContracts.get(key);
  if (cached !== undefined) return cached;
  const contract = buildCliContract(identity);
  cliContracts.set(key, contract);
  return contract;
}

function buildCliContract(identity: CliCommandIdentity) {
  const define = defineCli<CliDependencies>();
  const outputText = (heading: string, payload: unknown) =>
    text.lines([heading, ...JSON.stringify(payload, null, 2).split("\n")]);
  const sourceTimeText = (sourceTime: SourceTime | null) =>
    sourceTime === null
      ? "null"
      : `${sourceTime.value} (precision=${sourceTime.precision}${
          sourceTime.timeZone === undefined
            ? ""
            : `; timeZone=${sourceTime.timeZone}`
        })`;
  const distributionItemCountText = (count: string) =>
    `${count} ${count === "1" ? "item" : "items"}`;
  const distributionOrderText = (order: "key" | "count") =>
    order === "count"
      ? "numeric itemCount desc (group key asc)"
      : "group key asc";
  const timeWindowSummaryText = (
    timeWindow: NonNullable<
      z.infer<typeof archiveSearchPageSchema>["timeWindow"]
    >,
  ) =>
    `Time window: ${timeWindow.field} [${timeWindow.from}, ${timeWindow.until})${
      "timeZone" in timeWindow ? ` (${timeWindow.timeZone})` : ""
    }; inclusive from, exclusive until; review=${timeWindow.review}`;
  const candidateOrderText = (
    page: z.infer<typeof archiveSearchPageSchema>,
  ) => {
    const field =
      page.candidateOrder?.field ?? page.timeWindow?.field ?? "observedAt";
    return field === "observedAt" && page.timeWindow === undefined
      ? "Candidate order: observedAt desc (itemId asc)"
      : `Candidate order: ${field} desc (nulls last, itemId asc)`;
  };
  const formatSummaryExtensionValue = (
    value: string | number | boolean | readonly (string | number | boolean)[],
  ) =>
    typeof value === "string" || Array.isArray(value)
      ? JSON.stringify(value)
      : String(value);
  const archiveSearchPageText = (
    page: z.infer<typeof archiveSearchPageSchema>,
  ) => {
    const relatedRevisionEntries =
      page.relatedRevisions === undefined
        ? []
        : Object.entries(page.relatedRevisions).toSorted(([left], [right]) =>
            left.localeCompare(right),
          );
    return text.lines([
      `Snapshot: ${page.snapshot.asOf}`,
      ...(page.timeWindow === undefined
        ? []
        : [timeWindowSummaryText(page.timeWindow)]),
      ...(page.candidatesIncluded
        ? [
            candidateOrderText(page),
            `Matches on this page: ${page.results.length}`,
            ...(page.results.length === 0
              ? ["No archived items matched."]
              : page.results.flatMap((result) => {
                  const hasSummaryDetails = result.matches.some(
                    (match) =>
                      match.summaryExtensions !== undefined &&
                      Object.keys(match.summaryExtensions).length > 0,
                  );
                  const hasDistinctViewTitles =
                    result.matches.length > 1 &&
                    result.matches.some(
                      (match) =>
                        match.title !== result.title ||
                        result.matches.some(
                          (other) => other.title !== match.title,
                        ),
                    );
                  return [
                    `- ${result.title ?? result.sourceKey.key}`,
                    `  Source: ${result.sourceKey.namespace}:${result.sourceKey.key}`,
                    `  Observed: ${result.observedAt}`,
                    `  Source published: ${sourceTimeText(result.sourcePublishedAt)}`,
                    `  Source modified: ${sourceTimeText(result.sourceModifiedAt)}`,
                    ...(result.timeStatus === undefined
                      ? []
                      : [`  Time review: ${result.timeStatus}`]),
                    `  Views: ${result.matches.map(({ binId }) => binId).join(", ")}`,
                    ...result.matches.flatMap((match) => {
                      if (!hasSummaryDetails && !hasDistinctViewTitles) {
                        return [];
                      }
                      const parts: string[] = [];
                      if (match.title !== null) {
                        parts.push(`title=${JSON.stringify(match.title)}`);
                      }
                      if (match.summaryExtensions !== undefined) {
                        for (const [fieldPath, fieldValue] of Object.entries(
                          match.summaryExtensions,
                        )) {
                          parts.push(
                            `${fieldPath}=${formatSummaryExtensionValue(fieldValue)}`,
                          );
                        }
                      }
                      return parts.length === 0
                        ? []
                        : [`  View ${match.binId}: ${parts.join(", ")}`];
                    }),
                    ...result.matches.flatMap(
                      ({ binId, revisionId, previousRevisionId }) =>
                        previousRevisionId === null
                          ? []
                          : [
                              `  Previous revision (${binId}): ${previousRevisionId} (current ${revisionId})`,
                            ],
                    ),
                    ...result.matches.flatMap(({ binId, timeMatch }) =>
                      timeMatch === undefined
                        ? []
                        : [
                            `  Time match ${binId}: ${timeMatch.status}${
                              timeMatch.status === "undetermined"
                                ? ` (${timeMatch.reason})`
                                : ""
                            }`,
                          ],
                    ),
                    ...result.matches.flatMap(({ binId, related }) =>
                      related === undefined
                        ? []
                        : Object.entries(related).map(([role, relation]) => {
                            if (relation.status === "readable") {
                              return `  Related ${role} (${binId}): readable -> revision ${relation.reference.revisionId}`;
                            }
                            if (relation.status === "unreadable") {
                              const identityDetail =
                                relation.sourceKey !== undefined
                                  ? ` (${relation.sourceKey.namespace}:${relation.sourceKey.key})`
                                  : relation.sourceRef !== undefined
                                    ? ` (${relation.sourceRef})`
                                    : "";
                              return `  Related ${role} (${binId}): unreadable (${relation.reason})${identityDetail}`;
                            }
                            return `  Related ${role} (${binId}): none`;
                          }),
                    ),
                  ];
                })),
          ]
        : ["Candidate results were not requested."]),
      ...(page.timeSummary === undefined
        ? []
        : [
            `Certain items: ${page.timeSummary.certainItems}`,
            `Undetermined items: ${page.timeSummary.undeterminedItems}`,
          ]),
      ...(page.candidatesIncluded
        ? page.hasMore
          ? ["More results: true", `Next cursor: ${page.nextCursor}`]
          : ["End of results."]
        : []),
      ...(relatedRevisionEntries.length === 0
        ? []
        : [
            "Related revisions:",
            ...relatedRevisionEntries.flatMap(([revisionId, entry]) => {
              const { revision, resources } = entry;
              const body = revision.state.body;
              return [
                `- Revision: ${revisionId}`,
                `  Item: ${revision.itemId}`,
                `  Source: ${revision.sourceKey.namespace}:${revision.sourceKey.key}`,
                `  Title: ${revision.state.title ?? "(none)"}`,
                ...(body === undefined
                  ? ["  Body: no body representation was stored."]
                  : Object.entries(body).flatMap(([format, content]) => [
                      `  Body ${format}:`,
                      ...String(content)
                        .split("\n")
                        .map((line) => `    ${line}`),
                    ])),
                ...(resources.length === 0
                  ? ["  Resources: none"]
                  : [
                      "  Resources:",
                      ...resources.map(
                        ({ resourceId, status }) =>
                          `    ${resourceId}: ${status}`,
                      ),
                    ]),
              ];
            }),
          ]),
      ...(page.distribution === undefined
        ? []
        : [
            `Distribution by ${page.distribution.by}: ${page.distribution.totalItems} distinct matching ${page.distribution.totalItems === "1" ? "item" : "items"}.`,
            `Distribution order: ${distributionOrderText(page.distribution.order)}`,
            "Each group counts distinct items; one item can appear in multiple groups.",
            ...page.distribution.groups.map((group) => {
              if (group.kind === "bin") {
                return `- Bin ${group.binId}: ${distributionItemCountText(group.itemCount)}`;
              }
              if (group.kind === "date") {
                return `- Date ${group.value}: ${distributionItemCountText(group.itemCount)}`;
              }
              if (group.kind === "undetermined") {
                return `- Undetermined (${group.reason}): ${distributionItemCountText(group.itemCount)}`;
              }
              if (group.kind === "extension") {
                return `- Extension ${JSON.stringify(group.value)}: ${distributionItemCountText(group.itemCount)}`;
              }
              return `- Missing extension value: ${distributionItemCountText(group.itemCount)}`;
            }),
            ...(page.distribution.hasMore
              ? [
                  "More distribution groups: true",
                  `Distribution next cursor: ${page.distribution.nextCursor}`,
                ]
              : ["End of distribution."]),
          ]),
    ]);
  };
  const archiveBatchReadText = (
    response: z.infer<typeof archiveBatchReadResponseSchema>,
  ) =>
    text.lines([
      `Selected references: ${String(response.results.length)}`,
      ...response.results.flatMap((result) => {
        if (result.status === "unreadable") {
          return [
            `Reference ${String(result.index)}: unreadable (${result.reason})`,
            `  Item: ${result.reference.itemId}`,
            `  Bin: ${result.reference.binId}`,
            `  Revision: ${result.reference.revisionId}`,
            `  Archive sequence: ${result.reference.archiveSeq}`,
          ];
        }

        const { reference, revision, resources } = result;
        const body = revision.state.body;
        return [
          `Reference ${String(result.index)}: readable`,
          `  Item: ${revision.itemId}`,
          `  Bin: ${reference.binId}`,
          `  Revision: ${revision.revisionId}`,
          `  Archive sequence: ${reference.archiveSeq}`,
          `  Source: ${revision.sourceKey.namespace}:${revision.sourceKey.key}`,
          `  Title: ${revision.state.title ?? "(none)"}`,
          `  Published: ${JSON.stringify(revision.state.sourcePublishedAt)}`,
          `  Modified: ${JSON.stringify(revision.state.sourceModifiedAt)}`,
          ...(revision.state.sourceRef === undefined
            ? []
            : [`  Source reference: ${revision.state.sourceRef}`]),
          ...(body === undefined
            ? ["  Body: no body representation was stored."]
            : Object.entries(body).flatMap(([format, content]) => [
                `  Body ${format}:`,
                ...String(content)
                  .split("\n")
                  .map((line) => `    ${line}`),
              ])),
          `  Capture: ${revision.state.capture.completeness}`,
          ...revision.state.capture.missing.map(
            ({ path, reason }) => `  Missing ${path}: ${reason}`,
          ),
          "  Resources:",
          ...(resources.length === 0
            ? ["    (none)"]
            : resources.map(
                ({ resourceId, status }) => `    ${resourceId}: ${status}`,
              )),
          "  Extensions:",
          ...JSON.stringify(revision.state.extensions, null, 2)
            .split("\n")
            .map((line) => `    ${line}`),
        ];
      }),
    ]);
  const jsonSection = (heading: string, payload: unknown) => [
    `${heading}:`,
    ...JSON.stringify(payload, null, 2)
      .split("\n")
      .map((line) => `  ${line}`),
  ];
  const nonEmptyReportString = (
    report: ManualRun["report"],
    key: string,
  ): string | undefined => {
    if (report === undefined) return undefined;
    const value = report[key];
    return typeof value === "string" && value.length > 0 ? value : undefined;
  };
  const runDetailText = (run: ManualRun) => {
    const error = run.result?.error;
    const stage = error?.stage ?? nonEmptyReportString(run.report, "stage");
    const target = error?.target ?? nonEmptyReportString(run.report, "target");
    const abortCause =
      error?.abortCause ?? nonEmptyReportString(run.report, "abortCause");
    return text.lines([
      "Run",
      `ID: ${run.runId}`,
      `Bin: ${run.binId}`,
      `Action: ${run.action}`,
      `Status: ${run.status}`,
      `Bin definition: ${run.binDefinitionId}@${run.binDefinitionVersion}`,
      `Trigger: ${run.trigger.kind}`,
      ...(run.trigger.kind === "schedule"
        ? [
            `Schedule: ${run.trigger.scheduleId}`,
            `Scheduled for: ${run.trigger.scheduledFor}`,
          ]
        : []),
      ...(run.queueReason === undefined
        ? []
        : [`Queue reason: ${run.queueReason}`]),
      ...(run.lastWakeError === undefined
        ? []
        : [
            `Last wake error: ${run.lastWakeError.code}: ${run.lastWakeError.message}${
              run.lastWakeError.at === undefined
                ? ""
                : ` (${run.lastWakeError.at})`
            }`,
          ]),
      `Created at: ${run.createdAt}`,
      `Reference time: ${run.referenceTime}`,
      ...(run.startedAt === undefined ? [] : [`Started at: ${run.startedAt}`]),
      ...(run.finishedAt === undefined
        ? []
        : [`Finished at: ${run.finishedAt}`]),
      ...(run.cancellationRequestedAt === undefined
        ? []
        : [`Cancellation requested at: ${run.cancellationRequestedAt}`]),
      ...(run.stopConfirmedAt === undefined
        ? []
        : [`Stop confirmed at: ${run.stopConfirmedAt}`]),
      ...(stage === undefined ? [] : [`Stage: ${stage}`]),
      ...(target === undefined ? [] : [`Target: ${target}`]),
      ...(abortCause === undefined ? [] : [`Abort cause: ${abortCause}`]),
      ...(error === undefined
        ? []
        : [`Requires human: ${String(error.requiresHuman)}`]),
      ...(error?.sessionState === undefined
        ? []
        : [`Session state: ${error.sessionState}`]),
      ...(run.humanSession === undefined
        ? []
        : [
            `Human session: ${run.humanSession.status}${
              run.humanSession.sessionId === undefined
                ? ""
                : ` (${run.humanSession.sessionId})`
            }`,
          ]),
      ...(run.report === undefined ? [] : jsonSection("Report", run.report)),
      ...(run.result === undefined ? [] : jsonSection("Result", run.result)),
    ]);
  };
  const scheduleDetailText = (schedule: Schedule) =>
    text.lines([
      "Schedule",
      `ID: ${schedule.scheduleId}`,
      `Bin: ${schedule.binId}`,
      `Action: ${schedule.action}`,
      `Expression: ${schedule.expression}`,
      `Time zone: ${schedule.timeZone}`,
      `Overlap policy: ${schedule.overlapPolicy}`,
      `Enabled: ${schedule.enabled}`,
      `Next due at: ${schedule.nextDueAt}`,
      ...(schedule.lastRunId === undefined
        ? []
        : [`Last run: ${schedule.lastRunId}`]),
      ...(schedule.lastSkip === undefined
        ? []
        : jsonSection("Last skip", schedule.lastSkip)),
      ...(schedule.lastError === undefined
        ? []
        : jsonSection("Last error", schedule.lastError)),
      `Created at: ${schedule.createdAt}`,
      `Updated at: ${schedule.updatedAt}`,
      ...jsonSection("Parameters", schedule.params),
    ]);
  const serviceMetadataText = (
    metadata: z.infer<typeof serviceMetadataSchema>,
  ) =>
    text.lines([
      `Product: ${metadata.product.name} ${metadata.product.version}`,
      `HTTP API protocol: ${metadata.protocols.httpApi}`,
      `Capabilities: ${metadata.capabilities.join(", ")}`,
      "Contracts:",
      `  Archive query v${metadata.contracts.archiveQuery.version}: ${metadata.contracts.archiveQuery.path}`,
    ]);
  const serviceQueryContractText = (discovery: ServiceQueryContractOutput) => {
    const lines: [string, ...string[]] = [
      `Service: ${discovery.service.name} ${discovery.service.version}`,
      `Query contract: v${String(discovery.queryContract.version)} at ${discovery.queryContract.path}`,
    ];
    for (const [name, operation] of Object.entries(
      discovery.queryContract.operations,
    )) {
      lines.push(
        "",
        `Operation: ${name} (${operation.method} ${operation.path})`,
        ...(operation.description === undefined
          ? []
          : [`Description: ${operation.description}`]),
        ...(operation.requestSchema === undefined
          ? []
          : jsonSection("Request schema", operation.requestSchema)),
        ...(operation.responseSchema === undefined
          ? []
          : jsonSection("Response schema", operation.responseSchema)),
      );
    }
    return text.lines(lines);
  };
  const formatLastRunCompact = (
    lastRun: z.infer<typeof cliBinDetailsSchema>["lastRun"],
  ) =>
    lastRun === null
      ? "none"
      : `${lastRun.action}:${lastRun.status}${
          lastRun.stopReasonCode !== undefined && lastRun.status !== "completed"
            ? `(${lastRun.stopReasonCode})`
            : ""
        }@${lastRun.createdAt}`;
  const binListText = ({ bins }: z.infer<typeof cliBinListSchema>) =>
    bins.length === 0
      ? text.line("No bins configured.")
      : text.lines([
          "ID\tDEFINITION\tSTATUS\tRUNTIME\tLAST_RUN",
          ...bins.map(
            ({ id, binDefinitionId, status, execution, lastRun }) =>
              `${id}\t${binDefinitionId}\t${status}\t${execution.status}\t${formatLastRunCompact(lastRun)}`,
          ),
        ]);
  const runtimeConnectionLabel = (
    execution: z.infer<typeof cliBinDetailsSchema>["execution"],
  ): string => {
    if (execution.status === "online") return "online";
    if (execution.status === "sleeping") {
      return execution.phase === "sleeping"
        ? "sleeping (idle_policy)"
        : `sleeping (${execution.phase})`;
    }
    if (execution.status === "offline") return `offline (${execution.reason})`;
    return `incompatible (${execution.error.code})`;
  };
  const runtimeSleepPolicyLabel = (
    runtimeSleep: z.infer<typeof cliBinDetailsSchema>["runtimeSleep"],
  ): string => {
    if (runtimeSleep.idleTimeoutSeconds === null) return "disabled (resident)";
    if (runtimeSleep.idleTimeoutSeconds === 0) {
      return "0s (sleep immediately after work)";
    }
    return `${runtimeSleep.idleTimeoutSeconds}s idle`;
  };
  const browserWorkStateLabel = (
    execution: z.infer<typeof cliBinDetailsSchema>["execution"],
  ): string => {
    if (execution.status !== "online") {
      return `unknown (runtime ${execution.status})`;
    }
    if (execution.environment.kind === "lightweight") {
      return "unavailable (lightweight runtime)";
    }
    const { power } = execution.environment.browser;
    return power.error === undefined
      ? power.status
      : `${power.status} (${power.error.code}: ${power.error.message})`;
  };
  const sourceStateLabel = (
    bin: z.infer<typeof cliBinDetailsSchema>,
  ): string => {
    if (
      bin.execution.status === "sleeping" &&
      bin.sourceStateSnapshot.freshness === "stale"
    ) {
      return `paused while runtime container is sleeping (last snapshot before sleep: ${bin.sourceStateSnapshot.updatedAt})`;
    }
    return `${bin.sourceStateSnapshot.freshness}${
      "updatedAt" in bin.sourceStateSnapshot
        ? ` (updated ${bin.sourceStateSnapshot.updatedAt})`
        : ""
    }`;
  };
  const lastRunLabel = (
    lastRun: z.infer<typeof cliBinDetailsSchema>["lastRun"],
  ): string =>
    lastRun === null
      ? "none"
      : `${lastRun.action} ${lastRun.status}${
          lastRun.stopReasonCode === undefined
            ? ""
            : ` (${lastRun.stopReasonCode})`
        } [run=${lastRun.runId}, trigger=${lastRun.triggerType}, created=${lastRun.createdAt}${
          lastRun.finishedAt === undefined
            ? ""
            : `, finished=${lastRun.finishedAt}`
        }]`;
  const binDetailsText = (bin: z.infer<typeof cliBinDetailsSchema>) =>
    text.lines([
      `Bin: ${bin.id}`,
      `Bin definition: ${bin.binDefinitionId}`,
      `Status: ${bin.status}`,
      `Runtime connection: ${runtimeConnectionLabel(bin.execution)}`,
      ...("lastWakeError" in bin.execution &&
      bin.execution.lastWakeError !== undefined
        ? [
            `Last wake error: ${bin.execution.lastWakeError.code}: ${bin.execution.lastWakeError.message}${
              bin.execution.lastWakeError.at === undefined
                ? ""
                : ` (${bin.execution.lastWakeError.at})`
            }`,
          ]
        : []),
      `Runtime sleep: ${runtimeSleepPolicyLabel(bin.runtimeSleep)}`,
      `Browser: ${browserWorkStateLabel(bin.execution)}`,
      `Source state: ${sourceStateLabel(bin)}`,
      `Last run: ${lastRunLabel(bin.lastRun)}`,
      `Identity: ${bin.identityId}`,
      "Configuration:",
      ...JSON.stringify(bin.config, null, 2).split("\n"),
    ]);
  const actionDiscoveryText = (
    discovery: z.infer<typeof cliBinActionDiscoverySchema>,
  ) => {
    const entries = Object.entries(discovery.actions);
    if (entries.length === 0) return text.line("No actions declared.");
    const lines = entries.flatMap(([name, declaration]) => {
      if (!isCliActionDeclaration(declaration))
        return [`- ${name}: ${declaration.description}`];
      return [
        `Action: ${name}`,
        `Description: ${declaration.description}`,
        "Parameters:",
        ...JSON.stringify(declaration.params, null, 2).split("\n"),
        "Output:",
        ...JSON.stringify(declaration.output, null, 2).split("\n"),
        ...(declaration.report === undefined
          ? []
          : [
              "Report:",
              ...JSON.stringify(declaration.report, null, 2).split("\n"),
            ]),
      ];
    });
    return text.lines([lines[0]!, ...lines.slice(1)]);
  };
  const extensionFieldsText = (
    discovery: z.infer<typeof binExtensionFieldsDiscoverySchema>,
  ) => {
    const fields = Object.entries(discovery.fields);
    const searchRelations = Object.entries(discovery.searchRelations);
    return text.lines([
      `Bin definition: ${discovery.binDefinitionId}@${discovery.binDefinitionVersion}`,
      ...(fields.length === 0
        ? ["No extension fields declared."]
        : [
            "Extension fields:",
            ...fields.flatMap(([name, field]) => [
              `- ${name}: ${field.type}${field.nullable ? " (nullable)" : ""}${field.required ? " (required)" : ""}`,
              ...(field.description === undefined
                ? []
                : [`  Meaning: ${field.description}`]),
              `  Operations: ${field.operations.join(", ") || "none"}`,
              ...(field.itemType === undefined
                ? []
                : [`  Item type: ${field.itemType}`]),
              ...(field.allowedValues === undefined
                ? []
                : [`  Allowed values: ${JSON.stringify(field.allowedValues)}`]),
              ...(field.allowedItemValues === undefined
                ? []
                : [
                    `  Allowed item values: ${JSON.stringify(field.allowedItemValues)}`,
                  ]),
            ]),
          ]),
      ...(discovery.summaryFields.length === 0
        ? ["Summary fields: none"]
        : [
            `Summary fields: ${discovery.summaryFields.map(({ path }) => path).join(", ")}`,
          ]),
      ...(searchRelations.length === 0
        ? ["Search relations: none"]
        : [
            "Search relations:",
            ...searchRelations.map(
              ([role, declaration]) =>
                `- ${role}: ${declaration.direction} ${declaration.relationName}${
                  declaration.description === undefined
                    ? ""
                    : ` (${declaration.description})`
                }`,
            ),
          ]),
      "Missing and null extension values do not match filters.",
    ]);
  };

  const errorPathText = (parts: readonly (string | number)[]) =>
    parts.reduce<string>(
      (result, part) =>
        typeof part === "number"
          ? `${result}[${part}]`
          : result.length === 0
            ? part
            : `${result}.${part}`,
      "",
    );
  const candidateValuesText = (values: readonly unknown[]) =>
    values.map((value) => JSON.stringify(value)).join(", ");
  const extensionDiscoveryText = (
    discovery: NonNullable<
      NonNullable<
        z.infer<typeof archiveErrorSchema>["error"]["diagnostic"]
      >["discovery"]
    >,
  ) => [
    `Bin definition: ${discovery.binDefinitionId}${
      discovery.binDefinitionVersion === undefined
        ? ""
        : `@${discovery.binDefinitionVersion}`
    }`,
    ...(discovery.binId === undefined ? [] : [`Bin: ${discovery.binId}`]),
  ];
  const apiErrorText = (error: CliApiError, option?: string) => {
    const location =
      option !== undefined
        ? [`Option: ${option}`]
        : "path" in error && error.path !== undefined
          ? [`Path: ${errorPathText(error.path)}`]
          : [];
    const diagnostic = "diagnostic" in error ? error.diagnostic : undefined;
    return text.lines([
      "Request failed: " + error.message,
      ...("reason" in error && error.reason !== undefined
        ? [`Reason: ${error.reason}`]
        : []),
      ...("httpStatus" in error && error.httpStatus !== undefined
        ? [`HTTP status: ${String(error.httpStatus)}`]
        : []),
      ...("attempts" in error && error.attempts !== undefined
        ? [`Attempts: ${String(error.attempts)}`]
        : []),
      ...location,
      ...(diagnostic?.allowedValues === undefined
        ? []
        : [`Allowed values: ${candidateValuesText(diagnostic.allowedValues)}`]),
      ...(diagnostic?.allowedItemValues === undefined
        ? []
        : [
            `Allowed item values: ${candidateValuesText(diagnostic.allowedItemValues)}`,
          ]),
      ...(diagnostic?.allowedOperations === undefined
        ? []
        : [
            `Allowed operations: ${
              diagnostic.allowedOperations.length === 0
                ? "none"
                : candidateValuesText(diagnostic.allowedOperations)
            }`,
          ]),
      ...(diagnostic?.protocolOperations === undefined
        ? []
        : [
            `Protocol operations: ${candidateValuesText(diagnostic.protocolOperations)}`,
          ]),
      ...(diagnostic?.maxReferences === undefined
        ? []
        : [`Max references: ${String(diagnostic.maxReferences)}`]),
      ...(diagnostic?.requestedReferences === undefined
        ? []
        : [`Requested references: ${String(diagnostic.requestedReferences)}`]),
      ...(diagnostic?.maxResponseBytes === undefined
        ? []
        : [`Max response bytes: ${String(diagnostic.maxResponseBytes)}`]),
      ...(diagnostic?.oversizedRevisionId === undefined
        ? []
        : [`Oversized revision: ${diagnostic.oversizedRevisionId}`]),
      ...(diagnostic?.references === undefined
        ? []
        : [
            "References:",
            ...diagnostic.references.map(
              (reference) =>
                `  - itemId=${reference.itemId} binId=${reference.binId} revisionId=${reference.revisionId} archiveSeq=${reference.archiveSeq}`,
            ),
          ]),
      ...(diagnostic?.discovery === undefined
        ? []
        : extensionDiscoveryText(diagnostic.discovery)),
    ]);
  };
  const failureSchemas = {
    apiError: {
      description: "Request failed",
      exitCode: 1,
      schema: errorOutputSchema,
    },
  } as const;
  const failureText = {
    apiError: (error: CliApiError) => apiErrorText(error),
  } as const;

  const emptyInputSchema = z.object({});
  const archiveSearchCliInputSchema = cliArchiveSearchInputSchema;
  const archiveBatchReadCliInputSchema = z.object({
    references: postgresTextSchema.min(1),
  });
  const binIdInputSchema = z.object({ id: binIdSchema });
  const binActionsInputSchema = z.object({
    id: binIdSchema,
    action: binActionNameSchema.optional(),
  });
  const binUpdateInputSchema = withPostgresJsonSchemaProjection(
    z.object({
      id: binIdSchema,
      identityId: identityIdSchema.optional(),
      config: jsonObjectTextSchema.optional(),
      idleTimeoutSeconds: runtimeSleepIdleTimeoutOptionSchema.optional(),
    }),
  );
  const runTriggerInputSchema = withPostgresJsonSchemaProjection(
    z.object({
      binId: binIdSchema,
      action: binActionNameSchema,
      params: jsonObjectTextSchema.optional(),
    }),
  );
  const runGetInputSchema = z.object({
    binId: binIdSchema,
    runId: z.string().uuid(),
  });
  const humanSessionInputSchema = z.object({
    binId: binIdSchema,
    sessionId: z.string().uuid(),
  });
  const scheduleIdInputSchema = z.object({
    binId: binIdSchema,
    scheduleId: z.string().uuid(),
  });
  const archiveItemInputSchema = z.object({
    itemId: archiveIdentifierSchema,
    binId: binIdSchema.optional(),
    asOf: archiveSnapshotSequenceSchema.optional(),
  });
  const archiveDeleteInputSchema = z.object({
    itemId: archiveIdentifierSchema,
  });
  const archiveTimelineInputSchema = z.object({
    itemId: archiveIdentifierSchema,
    binId: binIdSchema.optional(),
    asOf: archiveSnapshotSequenceSchema.optional(),
    limit: z
      .string()
      .regex(/^(?:[1-9]|[1-9][0-9]|100)$/u)
      .optional(),
    cursor: z.string().min(1).max(4096).optional(),
  });
  const archiveRelationsInputSchema = z.object({
    itemId: archiveIdentifierSchema,
    binId: binIdSchema,
    direction: z.enum(["outgoing", "incoming"]),
    asOf: archiveSnapshotSequenceSchema.optional(),
    limit: z
      .string()
      .regex(/^(?:[1-9]|[1-9][0-9]|100)$/u)
      .optional(),
    cursor: z.string().min(1).max(4096).optional(),
  });
  const archiveRevisionInputSchema = z.object({
    revisionId: archiveIdentifierSchema,
  });
  const archiveRevisionDiffInputSchema = z.object({
    firstRevisionId: archiveIdentifierSchema,
    secondRevisionId: archiveIdentifierSchema,
  });
  const archiveCommitInputSchema = z.object({
    commitId: archiveIdentifierSchema,
  });
  const archiveResourceInputSchema = z.object({
    resourceId: archiveIdentifierSchema,
    saveTo: z.string().min(1),
  });
  const binConfigSchemaText = (
    declaration: z.infer<typeof cliBinConfigSchemaDiscoverySchema>,
  ) =>
    text.lines([
      `Bin definition: ${declaration.binDefinitionId}@${declaration.binDefinitionVersion}`,
      "Configuration schema:",
      ...JSON.stringify(declaration.configSchema, null, 2).split("\n"),
    ]);

  const runListText = (page: z.infer<typeof manualRunListPageSchema>) =>
    text.lines([
      "Runs",
      ...page.runs.flatMap((run) => {
        const line = `${run.createdAt}  ${run.binId}  ${run.action}  ${run.triggerType}  ${run.status}  ${run.stopReasonCode ?? "-"}  ${run.runId}`;
        if (run.queueReason === undefined && run.lastWakeError === undefined) {
          return [line];
        }
        const details = [
          ...(run.queueReason === undefined
            ? []
            : [`queueReason=${run.queueReason}`]),
          ...(run.lastWakeError === undefined
            ? []
            : [
                `lastWakeError=${run.lastWakeError.code} (${run.lastWakeError.message})`,
              ]),
        ];
        return [`${line}  ${details.join("  ")}`];
      }),
      ...(page.nextCursor === undefined
        ? []
        : [`Next cursor: ${page.nextCursor}`]),
    ]);
  const humanOpenInputSchema = z.object({ binId: binIdSchema });
  const humanOpenWaitingText = (
    record: z.infer<typeof humanOpenWaitingRecordSchema>,
  ) => {
    const header =
      record.queueReason === undefined
        ? `Human session waiting: status=${record.status}`
        : `Human session waiting: status=${record.status}, reason=${record.queueReason}`;
    if (record.lastWakeError === undefined) return text.line(header);
    const wakeError = `Last wake error: ${record.lastWakeError.code}: ${record.lastWakeError.message}${
      record.lastWakeError.at === undefined
        ? ""
        : ` (${record.lastWakeError.at})`
    }`;
    return text.fragment(`${header}\n${wakeError}\n`);
  };
  const humanOpenReadyText = (
    record: z.infer<typeof humanOpenReadyRecordSchema>,
  ) =>
    text.fragment(
      [
        "Human session",
        `ID: ${record.sessionId}`,
        `Bin: ${record.binId}`,
        `Status: ${record.status}`,
        `Host: ${record.host}`,
        `Port: ${String(record.port)}`,
        `Password: ${record.password}`,
        `Requested at: ${record.requestedAt}`,
        `Ready at: ${record.readyAt}`,
      ].join("\n") + "\n",
    );
  const humanSessionStateText = (
    heading: string,
    session: z.infer<typeof humanSessionStateSchema>,
  ) =>
    text.lines([
      heading,
      `ID: ${session.sessionId}`,
      `Bin: ${session.binId}`,
      `Status: ${session.status}`,
      ...(session.queueReason === undefined
        ? []
        : [`Queue reason: ${session.queueReason}`]),
      ...(session.lastWakeError === undefined
        ? []
        : [
            `Last wake error: ${session.lastWakeError.code}: ${session.lastWakeError.message}${
              session.lastWakeError.at === undefined
                ? ""
                : ` (${session.lastWakeError.at})`
            }`,
          ]),
      `Requested at: ${session.requestedAt}`,
      `Updated at: ${session.updatedAt}`,
      ...(session.readyAt === undefined
        ? []
        : [`Ready at: ${session.readyAt}`]),
      ...(session.closedAt === undefined
        ? []
        : [`Closed at: ${session.closedAt}`]),
      ...(session.failure === undefined
        ? []
        : [`Failure: ${session.failure.code}: ${session.failure.message}`]),
    ]);
  const extractHostFromApiUrl = (apiUrl: string): string => {
    const { hostname } = new URL(apiUrl);
    return hostname.startsWith("[") && hostname.endsWith("]")
      ? hostname.slice(1, -1)
      : hostname;
  };

  const scheduleListText = (page: z.infer<typeof scheduleListPageSchema>) =>
    text.lines([
      "Schedules",
      ...page.schedules.map(
        (schedule) =>
          `${schedule.enabled ? "enabled" : "disabled"}  ${schedule.binId}  ${schedule.action}  ${schedule.nextDueAt}  ${schedule.scheduleId}`,
      ),
      ...(page.nextCursor === undefined
        ? []
        : [`Next cursor: ${page.nextCursor}`]),
    ]);

  const contract = define({
    root: "cli",
    help: helpCapability({
      shortAlias: "-h",
      headings: {
        usage: "Usage",
        commands: "Commands",
        arguments: "Arguments",
        options: "Options",
        schema: "Schema",
        examples: "Examples",
      },
      wording: {
        commandPlaceholder: "command",
        outputModePlaceholder: "mode",
        choices: "{usage} (choices: {choices})",
        default: "{usage} (default: {value})",
        choicesAndDefault: "{usage} (choices: {choices}, default: {value})",
        list: "{left}, {right}",
        countAtLeast: "Provide at least {min} of: {fields}",
        countExactly:
          "Choose exactly {count} from these input sources: {fields}",
      },
    }),
    version: versionCapability({
      value: text.line(identity.commandName + " " + identity.version),
      shortAlias: "-V",
    }),
    schema: schemaCapability({
      description: text.line("Query the installed CLI contract offline."),
    }),
    usageFailureExitCode: 2,
    commands: {
      cli: {
        kind: "rootGroup",
        name: identity.commandName,
        description: "Manage Binny and query its archive.",
        helpSupplement: text.lines([
          "Use binny --schema to browse the offline command catalog, or --schema=<target> to read input, output, failure, and wire schemas; binny contract exports the complete contract.",
        ]),
      },
      bin: {
        kind: "commandGroup",
        parent: "cli",
        name: "bin",
        description: "Inspect and manage configured bins and declared actions.",
      },
      archive: {
        kind: "commandGroup",
        parent: "cli",
        name: "archive",
        description:
          "Search, batch read, and manage archived items, relationships, and observation history.",
      },
      service: {
        kind: "commandGroup",
        parent: "cli",
        name: "service",
        description:
          "Discover the service version, capabilities, and public query contract.",
        helpSupplement: text.lines([
          "Examples:",
          `  ${identity.commandName} service info`,
          `  ${identity.commandName} service query-contract --operation search`,
          `  ${identity.commandName} service query-contract --operation batch-read --part response`,
        ]),
      },
      run: {
        kind: "commandGroup",
        parent: "cli",
        name: "run",
        description: "Trigger declared actions and inspect runs.",
      },
      human: {
        kind: "commandGroup",
        parent: "cli",
        name: "human",
        description: "Open, inspect, or close human browser sessions.",
      },
      schedule: {
        kind: "commandGroup",
        parent: "cli",
        name: "schedule",
        description: "Manage run schedules.",
      },
      ...define.command("serviceInfo")({
        kind: "command",
        parent: "service",
        name: "info",
        description: "Read service version, capabilities, and contract links.",
        helpSupplement: text.lines([
          "Use service query-contract --operation search to read the current service's search rules, or --operation batch-read to read its exact-read rules.",
        ]),
        fields: onlineFields({}),
        input: onlineInput(emptyInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                discovered: {
                  description: "Service metadata and contract links",
                  exitCode: 0,
                  schema: serviceMetadataSchema,
                },
              },
            },
            failures: failureSchemas,
            handler: async ({ dependencies, outcome }) => {
              const metadata = await dependencies.getServiceMetadata();
              if (!metadata.ok) return outcome.failure.apiError(metadata.error);
              return outcome.data.discovered(metadata.metadata);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable service metadata",
              }),
              text: execution.text({
                description: "Readable service metadata",
                success: { discovered: serviceMetadataText },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("serviceQueryContract")({
        kind: "command",
        parent: "service",
        name: "query-contract",
        description:
          "Read the connected service's search and batch-read query rules.",
        helpSupplement: text.lines([
          "Reads /meta/query from the selected service. The response carries the service version and the contract version returned by that service.",
          "Without --operation and --part, returns search and batch-read request and response schemas. Narrow the selection to avoid unrelated large schemas.",
          "This command never falls back to the installed CLI's local declarations. Offline --schema and binny contract describe only the installed CLI.",
          "Fails with a structured error when the service is unreachable, its contract is invalid, or the selected operation or part is not declared.",
        ]),
        fields: onlineFields({
          operation: {
            kind: "valueOption",
            placeholder: "operation",
            longOption: "--operation",
            description: "Limit discovery to search or batch-read",
          },
          part: {
            kind: "valueOption",
            placeholder: "part",
            longOption: "--part",
            description: "Limit discovery to the request or response schema",
          },
        }),
        examples: [
          { input: { operation: "search" } },
          { input: { operation: "batch-read", part: "request" } },
          {
            input: { operation: "search", part: "response" },
            outputMode: "text",
          },
        ],
        input: onlineInput(serviceQueryContractInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                discovered: {
                  description:
                    "Selected archive query contract declared by the service",
                  exitCode: 0,
                  schema: serviceQueryContractOutputSchema,
                },
              },
            },
            failures: failureSchemas,
            handler: async ({ input, dependencies, outcome }) => {
              const read = await readServiceQueryContract(dependencies);
              if (!read.ok) return outcome.failure.apiError(read.error);
              const data = serviceQueryContractData(
                read,
                input.operation,
                input.part,
              );
              if ("code" in data) return outcome.failure.apiError(data);
              return outcome.data.discovered(data);
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable selected service query contract",
              }),
              text: execution.text({
                description: "Readable selected service query contract",
                success: { discovered: serviceQueryContractText },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("archiveSearch")({
        kind: "command",
        parent: "archive",
        name: "search",
        description:
          "Search archived items with literal text groups and optional bin, extension, time-window, distribution, and related-item options.",
        helpSupplement: text.lines([
          "Examples validate the CLI input contract only; the service still validates the search request JSON.",
          "For the search request format, run binny service query-contract --operation search --part request. File and stdin examples require the request JSON as input.",
          "Text matching is case-insensitive and literal. Values in one group use OR; multiple groups use AND.",
          "Each matched view includes previousRevisionId for the newest earlier revision of the same item in that bin. Pass it with revisionId to binny archive diff to inspect a continuous document update.",
          "Extension filters require an explicit bin and the binDefinitionId declared by bin extension-fields <bin-id>. String, number, integer, and boolean fields use eq/in; scalar arrays use has/hasAny. All filters combine with AND; missing and null extension values do not match.",
          "Optional related reads ({ binDefinitionId, include }) resolve bin-definition-declared searchRelations in each matched bin view and snapshot without changing matches, order, counts, or cursors, returning deduplicated full revisions in relatedRevisions.",
          "A timeWindow uses a half-open [from, until) range (inclusive from, exclusive until) in either form: local calendar dates (YYYY-MM-DD) interpreted at local midnight in a required timeZone, or exact instants with an explicit Z or ±HH:MM offset without timeZone.",
          'Time membership uses stored source precision and zone; timeSummary counts distinct certain and undetermined items, and review="undetermined" with the same snapshot.asOf inspects undetermined views.',
          "Without timeWindow, candidates sort by observedAt descending (itemId ascending breaks ties); with timeWindow, candidates sort by timeWindow.field descending (nulls last, itemId ascending breaks ties).",
          "Distribution groups can use bin, local date period, or a declared extension field. Date groups require a time zone and only count source-time intervals wholly contained in one local period; other source times appear in an undetermined group with their reason.",
          'Distribution groups sort ascending by group key by default (distribution.order="key"), or descending by numeric distinct itemCount with group key ascending breaking ties (distribution.order="count").',
          "Candidate pages and distribution groups have independent limits and cursors. The candidate `limit` accepts 1 to 500 results per page and defaults to 20. Reuse snapshot.asOf and the previous top-level cursor or distribution.cursor; distribution cursors are bound to the query, snapshot, and order.",
          "Set includeCandidates to false to return distribution groups only. Each group counts an item once, so group counts may exceed the distinct total. One distribution dimension is available per request.",
        ]),
        examples: [
          {
            input: {
              query: '{"text":{"in":"both","groups":[["model"],["release"]]}}',
            },
          },
          {
            input: {
              query: '{"text":{"in":"both","groups":[["model"],["release"]]}}',
            },
            outputMode: "text",
          },
          {
            input: {
              query:
                '{"includeCandidates":false,"distribution":{"by":"bin","limit":100}}',
            },
          },
          {
            input: {
              query:
                '{"includeCandidates":false,"distribution":{"by":"bin","order":"count","limit":10}}',
            },
          },
          {
            input: {
              query:
                '{"timeWindow":{"field":"sourcePublishedAt","from":"2026-11-08","until":"2026-11-09","timeZone":"Asia/Shanghai"}}',
            },
          },
          {
            input: {
              query:
                '{"timeWindow":{"field":"sourcePublishedAt","from":"2026-11-08T06:00:00+08:00","until":"2026-11-08T12:00:00+08:00"}}',
            },
          },
          { input: { queryFile: "./search.json" } },
          { input: { queryStdin: true } },
        ],
        fields: onlineFields({
          query: {
            kind: "valueOption",
            placeholder: "json",
            longOption: queryOption,
            description:
              'Fixed search request JSON. Time windows use [from, until) bounds (local calendar dates with timeZone, or explicit-offset instants without timeZone); candidates sort by observedAt descending without a timeWindow or by timeWindow.field descending with one. Distribution groups sort by key ascending ("key", default) or numeric itemCount descending ("count"). Optional related reads ({ binDefinitionId, include }) resolve bin-definition-declared searchRelations within matched bin views and return deduplicated full revisions in relatedRevisions. Reuse snapshot.asOf for a consistent cut; use top-level nextCursor for candidate pages or distribution.nextCursor for distribution pages.',
          },
          queryFile: {
            kind: "valueOption",
            placeholder: "path",
            longOption: queryFileOption,
            description:
              "Read the fixed search request from a UTF-8 JSON file.",
          },
          queryStdin: {
            kind: "flag",
            longOption: queryStdinOption,
            description: "Read the fixed search request from standard input.",
          },
        }),
        usageConstraints: [
          {
            kind: "count",
            fields: ["query", "queryFile", "queryStdin"],
            min: 1,
            max: 1,
          },
        ],
        input: onlineInput(archiveSearchCliInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                found: {
                  description: "Archive search results page",
                  exitCode: 0,
                  schema: archiveSearchPageSchema,
                },
              },
            },
            failures: failureSchemas,
            handler: async ({ input, dependencies, outcome }) => {
              let source: string;
              if (input.query !== undefined) {
                source = input.query;
              } else if (input.queryFile !== undefined) {
                try {
                  source = await readFile(input.queryFile, "utf8");
                } catch (error) {
                  const detail =
                    error instanceof Error ? error.message : String(error);
                  return outcome.failure.apiError({
                    code: "invalid_input",
                    message: `Cannot read search request file: ${detail}`,
                    path: ["queryFile"],
                  });
                }
              } else if (input.queryStdin === true) {
                try {
                  if (dependencies.readStdin === undefined)
                    throw new Error("Standard input is not available.");
                  source = await dependencies.readStdin();
                } catch (error) {
                  const detail =
                    error instanceof Error ? error.message : String(error);
                  return outcome.failure.apiError({
                    code: "invalid_input",
                    message: `Cannot read search request from standard input: ${detail}`,
                    path: ["queryStdin"],
                  });
                }
              } else {
                throw new Error(
                  "The archive search source constraint was bypassed.",
                );
              }

              let request: unknown;
              try {
                request = JSON.parse(source) as unknown;
              } catch {
                return outcome.failure.apiError({
                  code: "invalid_input" as const,
                  message: "Search request must be valid JSON.",
                  path: ["query"],
                });
              }
              const checked = archiveSearchInputSchema.safeParse(request);
              if (!checked.success) {
                const issue = archiveSearchInputIssue(
                  request,
                  checked.error.issues,
                );
                const failure = validationFailure(
                  issue === undefined ? checked.error.issues : [issue],
                  { preserveOriginalMessage: true },
                );
                const diagnostic = archiveSearchInputDiagnostic(request, issue);
                return outcome.failure.apiError({
                  ...failure.error,
                  ...(diagnostic === undefined ? {} : { diagnostic }),
                });
              }
              const compatibilityFailure = await queryCompatibilityFailure(
                dependencies,
                serviceCapabilities.archiveSearch,
              );
              if (compatibilityFailure !== undefined) {
                return outcome.failure.apiError(compatibilityFailure);
              }
              const response = await dependencies
                .createClient()
                .archives.search.$post({ json: checked.data });
              if (response.status === 200)
                return outcome.data.found(await response.json());
              if (response.status === 400 || response.status === 422)
                return outcome.failure.apiError((await response.json()).error);
              throw new Error(
                "The service returned an undocumented status for archive search.",
              );
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable archive search page",
              }),
              text: execution.text({
                description: "Readable archive search page",
                success: { found: archiveSearchPageText },
                failures: {
                  apiError: (error, { input }) => {
                    if (
                      error.code === "invalid_input" &&
                      "path" in error &&
                      error.path?.length === 1
                    ) {
                      const [field] = error.path;
                      if (
                        field === "query" ||
                        field === "queryFile" ||
                        field === "queryStdin"
                      ) {
                        // Invalid JSON retains the wire key "query" for every input source.
                        const option =
                          input.queryFile !== undefined
                            ? queryFileOption
                            : input.queryStdin === true
                              ? queryStdinOption
                              : queryOption;
                        return apiErrorText(error, option);
                      }
                    }
                    return apiErrorText(error);
                  },
                },
              }),
            },
          };
        },
      }),
      ...define.command("archiveBatchRead")({
        kind: "command",
        parent: "archive",
        name: "batch-read",
        description:
          "Read exact revisions selected from search results without resolving the current view.",
        helpSupplement: text.lines([
          "Run archive search first, then pass the result itemId with that result's match binId, revisionId, and archiveSeq in one JSON array with --references.",
          "A request accepts 1 to 50 references and returns every result in input order, including duplicates and unreadable references. Complete responses are limited to 16 MiB; split the request into smaller batches if it exceeds the limit, or read an oversized single revision directly with archive revision <revision-id>.",
          "Stored body representations are returned in full. Missing media is reported per resource and does not prevent an available body from being read.",
        ]),
        fields: onlineFields({
          references: {
            kind: "valueOption",
            placeholder: "json",
            longOption: referencesOption,
            description:
              "JSON array of exact references copied from archive search results.",
          },
        }),
        input: onlineInput(archiveBatchReadCliInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                read: {
                  description:
                    "One exact read result for every supplied reference",
                  exitCode: 0,
                  schema: archiveBatchReadResponseSchema,
                },
              },
            },
            failures: failureSchemas,
            handler: async ({ input, dependencies, outcome }) => {
              let request: unknown;
              try {
                request = {
                  references: JSON.parse(input.references) as unknown,
                };
              } catch {
                return outcome.failure.apiError({
                  code: "invalid_input",
                  message: "Batch read references must be valid JSON.",
                  path: ["references"],
                });
              }
              const checked = archiveBatchReadInputSchema.safeParse(request);
              if (!checked.success) {
                const failure = validationFailure(checked.error.issues, {
                  preserveOriginalMessage: true,
                });
                const diagnostic = archiveBatchReadInputDiagnostic(
                  request,
                  checked.error.issues[0],
                );
                return outcome.failure.apiError({
                  ...failure.error,
                  ...(diagnostic === undefined ? {} : { diagnostic }),
                });
              }
              const compatibilityFailure = await queryCompatibilityFailure(
                dependencies,
                serviceCapabilities.archiveBatchRead,
              );
              if (compatibilityFailure !== undefined) {
                return outcome.failure.apiError(compatibilityFailure);
              }
              const response = await dependencies
                .createClient()
                .archives["batch-read"].$post({ json: checked.data });
              if (response.status === 200)
                return outcome.data.read(await response.json());
              if (
                response.status === 400 ||
                response.status === 413 ||
                response.status === 422 ||
                response.status === 503
              )
                return outcome.failure.apiError((await response.json()).error);
              throw new Error(
                "The service returned an undeclared batch-read status.",
              );
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable exact revision read",
              }),
              text: execution.text({
                description: "Readable exact revision read",
                success: { read: archiveBatchReadText },
                failures: {
                  apiError: (error) =>
                    apiErrorText(
                      error,
                      error.code === "invalid_input" &&
                        "path" in error &&
                        error.path?.length === 1 &&
                        error.path[0] === "references"
                        ? referencesOption
                        : undefined,
                    ),
                },
              }),
            },
          };
        },
      }),
      ...define.command("binList")({
        kind: "command",
        parent: "bin",
        name: "list",
        description: "List configured bins.",
        fields: onlineFields({}),
        input: onlineInput(emptyInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                listed: {
                  description: "List of bins",
                  exitCode: 0,
                  schema: cliBinListSchema,
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(async ({ dependencies, outcome }) => {
              const response = await dependencies.createClient().bins.$get();
              const result = await response.json();
              return outcome.data.listed({ bins: [...result.bins] });
            }),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable bin list",
              }),
              text: execution.text({
                description: "Readable bin list",
                success: { listed: binListText },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("binGet")({
        kind: "command",
        parent: "bin",
        name: "get",
        description: "Read a bin's saved configuration and concise status.",
        helpSupplement: text.lines([
          "The response includes configuration values, runtime connection status, and browser work status. Read the full configuration schema with bin config-schema <bin-id>.",
          "An online runtime connection with a stopped browser is normal: browser runtimes start and stop their browser on demand.",
          "A completed run or current snapshot freshness does not imply complete historical coverage.",
        ]),
        fields: onlineFields({
          id: {
            kind: "positional",
            placeholder: "bin-id",
            description: "Bin ID",
          },
        }),
        input: onlineInput(binIdInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                found: {
                  description: "Bin configuration and status",
                  exitCode: 0,
                  schema: cliBinDetailsSchema,
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(
              async ({ input, dependencies, outcome }) => {
                const response = await dependencies
                  .createClient()
                  .bins[":binId"].$get({ param: { binId: input.id } });
                if (response.status === 200)
                  return outcome.data.found(await response.json());
                if (response.status === 400 || response.status === 404)
                  return outcome.failure.apiError(
                    (await response.json()).error,
                  );
                throw new Error(
                  "The service returned an undocumented status while reading the bin.",
                );
              },
            ),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable bin configuration and status",
              }),
              text: execution.text({
                description: "Readable bin configuration and status",
                success: { found: binDetailsText },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("binActions")({
        kind: "command",
        parent: "bin",
        name: "actions",
        description: "List action names or inspect one action declaration.",
        helpSupplement: text.lines([
          "Discovery reads saved declarations only. Inspect an action description before running it; actions may access their source or write archived content.",
        ]),
        fields: onlineFields({
          id: {
            kind: "positional",
            placeholder: "bin-id",
            description: "Bin identifier",
          },
          action: {
            kind: "positional",
            placeholder: "action",
            description: "Optional declared action name",
          },
        }),
        input: onlineInput(binActionsInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                discovered: {
                  description:
                    "Action names or one selected action declaration",
                  exitCode: 0,
                  schema: cliBinActionDiscoverySchema,
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(
              async ({ input, dependencies, outcome }) => {
                const response = await dependencies
                  .createClient()
                  .bins[":binId"].actions.$get({
                    param: { binId: input.id },
                    query:
                      input.action === undefined
                        ? {}
                        : { action: input.action },
                  });
                if (response.status === 200)
                  return outcome.data.discovered(await response.json());
                if (response.status === 400 || response.status === 404)
                  return outcome.failure.apiError(
                    (await response.json()).error,
                  );
                throw new Error(
                  "The service returned an undocumented status while listing bin actions.",
                );
              },
            ),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable action descriptions",
              }),
              text: execution.text({
                description: "Readable action descriptions",
                success: { discovered: actionDiscoveryText },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("binExtensionFields")({
        kind: "command",
        parent: "bin",
        name: "extension-fields",
        description:
          "Discover one bin bin definition's declared extension fields.",
        helpSupplement: text.lines([
          "This reads the saved bin definition declaration and does not contact the source.",
          "Use the returned top-level field names and operations in archive search with an explicit bin scope.",
        ]),
        fields: onlineFields({
          id: {
            kind: "positional",
            placeholder: "bin-id",
            description: "Bin identifier",
          },
        }),
        input: onlineInput(binIdInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                discovered: {
                  description:
                    "Declared extension fields and supported operations",
                  exitCode: 0,
                  schema: binExtensionFieldsDiscoverySchema,
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(
              async ({ input, dependencies, outcome }) => {
                const response = await dependencies
                  .createClient()
                  .bins[":binId"]["extension-fields"].$get({
                    param: { binId: input.id },
                  });
                if (response.status === 200)
                  return outcome.data.discovered(await response.json());
                if (response.status === 400 || response.status === 404)
                  return outcome.failure.apiError(
                    (await response.json()).error,
                  );
                throw new Error(
                  "The service returned an undeclared extension-field status.",
                );
              },
            ),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable extension-field declaration",
              }),
              text: execution.text({
                description: "Readable extension-field declaration",
                success: { discovered: extensionFieldsText },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("binConfigSchema")({
        kind: "command",
        parent: "bin",
        name: "config-schema",
        description: "Read the full configuration schema for one bin.",
        helpSupplement: text.lines([
          "This command reads the saved schema declaration only and does not contact the source.",
        ]),
        fields: onlineFields({
          id: {
            kind: "positional",
            placeholder: "bin-id",
            description: "Bin identifier",
          },
        }),
        input: onlineInput(binIdInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                discovered: {
                  description: "Configuration schema declaration",
                  exitCode: 0,
                  schema: cliBinConfigSchemaDiscoverySchema,
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(
              async ({ input, dependencies, outcome }) => {
                const response = await dependencies
                  .createClient()
                  .bins[":binId"]["config-schema"].$get({
                    param: { binId: input.id },
                  });
                if (response.status === 200)
                  return outcome.data.discovered(await response.json());
                if (response.status === 400 || response.status === 404)
                  return outcome.failure.apiError(
                    (await response.json()).error,
                  );
                throw new Error(
                  "The service returned an undeclared schema status.",
                );
              },
            ),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable configuration schema",
              }),
              text: execution.text({
                description: "Readable configuration schema",
                success: { discovered: binConfigSchemaText },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("binUpdate")({
        kind: "command",
        parent: "bin",
        name: "update",
        description:
          "Update access identity, persistent configuration, or runtime sleep policy.",
        fields: onlineFields({
          id: {
            kind: "positional",
            placeholder: "bin-id",
            description: "Bin ID",
          },
          identityId: {
            kind: "valueOption",
            placeholder: "identity-id",
            longOption: "--identity",
            description: "Access identity ID",
          },
          config: {
            kind: "valueOption",
            placeholder: "json",
            longOption: "--config",
            description:
              "Persistent configuration JSON; see bin config-schema <bin-id> for its schema.",
          },
          idleTimeoutSeconds: {
            kind: "valueOption",
            placeholder: "seconds",
            longOption: idleTimeoutOption,
            description:
              "Idle seconds before runtime container sleep; 0 sleeps right after work finishes, disabled keeps resident",
          },
        }),
        usageConstraints: [
          {
            kind: "count",
            fields: ["identityId", "config", "idleTimeoutSeconds"],
            min: 1,
          },
        ],
        input: onlineInput(binUpdateInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                updated: {
                  description: "Updated bin configuration and status",
                  exitCode: 0,
                  schema: cliBinDetailsSchema,
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(
              async ({ input, dependencies, outcome }) => {
                const { id, idleTimeoutSeconds, ...fields } = input;
                const runtimeSleepIdleTimeout =
                  idleTimeoutSeconds === undefined
                    ? undefined
                    : parseIdleTimeoutOption(idleTimeoutSeconds);
                if (
                  runtimeSleepIdleTimeout !== undefined &&
                  "error" in runtimeSleepIdleTimeout
                )
                  return outcome.failure.apiError(
                    runtimeSleepIdleTimeout.error,
                  );
                const patch = {
                  ...fields,
                  ...(runtimeSleepIdleTimeout === undefined
                    ? {}
                    : {
                        runtimeSleep: {
                          idleTimeoutSeconds: runtimeSleepIdleTimeout.value,
                        },
                      }),
                };
                const response = await dependencies
                  .createClient()
                  .bins[":binId"].$patch({
                    param: { binId: id },
                    json: patch,
                  });
                if (response.status === 200)
                  return outcome.data.updated(await response.json());
                if (
                  response.status === 400 ||
                  response.status === 404 ||
                  response.status === 409
                )
                  return outcome.failure.apiError(
                    (await response.json()).error,
                  );
                throw new Error(
                  "The service returned an undocumented status while updating the bin.",
                );
              },
            ),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable updated bin configuration",
              }),
              text: execution.text({
                description: "Readable updated bin configuration",
                success: { updated: binDetailsText },
                failures: {
                  apiError: (error, { input }) =>
                    apiErrorText(
                      error,
                      input.idleTimeoutSeconds !== undefined &&
                        error.code === "invalid_input" &&
                        "path" in error &&
                        error.path?.length === 2 &&
                        error.path[0] === "runtimeSleep" &&
                        error.path[1] === "idleTimeoutSeconds"
                        ? idleTimeoutOption
                        : undefined,
                    ),
                },
              }),
            },
          };
        },
      }),
      ...define.command("binDisable")({
        kind: "command",
        parent: "bin",
        name: "disable",
        description: "Disable a bin and retain its archived content.",
        fields: onlineFields({
          id: {
            kind: "positional",
            placeholder: "bin-id",
            description: "Bin ID",
          },
        }),
        input: onlineInput(binIdInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                disabled: {
                  description: "Disabled bin configuration and status",
                  exitCode: 0,
                  schema: cliBinDetailsSchema,
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(
              async ({ input, dependencies, outcome }) => {
                const response = await dependencies
                  .createClient()
                  .bins[":binId"].disable.$post({ param: { binId: input.id } });
                if (response.status === 200)
                  return outcome.data.disabled(await response.json());
                if (response.status === 400 || response.status === 404)
                  return outcome.failure.apiError(
                    (await response.json()).error,
                  );
                throw new Error(
                  "The service returned an undocumented status while disabling the bin.",
                );
              },
            ),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable disabled bin configuration",
              }),
              text: execution.text({
                description: "Readable disabled bin configuration",
                success: { disabled: binDetailsText },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("binEnable")({
        kind: "command",
        parent: "bin",
        name: "enable",
        description: "Re-enable a bin.",
        fields: onlineFields({
          id: {
            kind: "positional",
            placeholder: "bin-id",
            description: "Bin ID",
          },
        }),
        input: onlineInput(binIdInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                enabled: {
                  description: "Enabled bin configuration and status",
                  exitCode: 0,
                  schema: cliBinDetailsSchema,
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(
              async ({ input, dependencies, outcome }) => {
                const response = await dependencies
                  .createClient()
                  .bins[":binId"].enable.$post({ param: { binId: input.id } });
                if (response.status === 200)
                  return outcome.data.enabled(await response.json());
                if (response.status === 400 || response.status === 404)
                  return outcome.failure.apiError(
                    (await response.json()).error,
                  );
                throw new Error(
                  "The service returned an undocumented status while enabling the bin.",
                );
              },
            ),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable enabled bin configuration",
              }),
              text: execution.text({
                description: "Readable enabled bin configuration",
                success: { enabled: binDetailsText },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("binRemove")({
        kind: "command",
        parent: "bin",
        name: "remove",
        description: "Remove a bin and retain its archived content.",
        fields: onlineFields({
          id: {
            kind: "positional",
            placeholder: "bin-id",
            description: "Bin ID",
          },
        }),
        input: onlineInput(binIdInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                removed: {
                  description: "Removed bin configuration",
                  exitCode: 0,
                  schema: z.object({
                    removed: z.literal(true),
                    id: binIdSchema,
                  }),
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(
              async ({ input, dependencies, outcome }) => {
                const response = await dependencies
                  .createClient()
                  .bins[":binId"].$delete({ param: { binId: input.id } });
                if (response.status === 200)
                  return outcome.data.removed(await response.json());
                if (
                  response.status === 400 ||
                  response.status === 404 ||
                  response.status === 409
                )
                  return outcome.failure.apiError(
                    (await response.json()).error,
                  );
                throw new Error(
                  "The service returned an undocumented status while removing the bin.",
                );
              },
            ),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable removed bin configuration",
              }),
              text: execution.text({
                description: "Readable removed bin configuration",
                success: {
                  removed: ({ id }) =>
                    text.line("Removed bin configuration: " + id),
                },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("runTrigger")({
        kind: "command",
        parent: "run",
        name: "trigger",
        description: "Trigger one independent action run.",
        helpSupplement: text.lines([
          "The selected action may make network requests to its source and may write archived content. Inspect bin actions <bin-id> <action> before triggering it.",
        ]),
        fields: onlineFields({
          binId: {
            kind: "positional",
            placeholder: "bin-id",
            description: "Bin identifier",
          },
          action: {
            kind: "positional",
            placeholder: "action",
            description:
              "Declared action name; discover actions with bin actions <bin-id>",
          },
          params: {
            kind: "valueOption",
            placeholder: "json",
            longOption: "--params",
            description:
              "JSON parameters for this run; use bin actions <bin-id> <action> to inspect the declaration",
          },
        }),
        input: onlineInput(runTriggerInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                triggered: {
                  description: "Queued run",
                  exitCode: 0,
                  schema: manualRunSchema,
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(
              async ({ input, dependencies, outcome }) => {
                const response = await dependencies
                  .createClient()
                  .bins[":binId"].runs.$post({
                    param: { binId: input.binId },
                    json: { action: input.action, params: input.params ?? {} },
                  });
                if (response.status === 202)
                  return outcome.data.triggered(await response.json());
                if (
                  response.status === 400 ||
                  response.status === 404 ||
                  response.status === 409
                )
                  return outcome.failure.apiError(
                    (await response.json()).error,
                  );
                throw new Error(
                  "The service returned an undocumented status while triggering the run.",
                );
              },
            ),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable queued run",
              }),
              text: execution.text({
                description: "Readable queued run",
                success: {
                  triggered: (run) => outputText("Run triggered", run),
                },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("runList")({
        kind: "command",
        parent: "run",
        name: "list",
        description:
          "List action runs across all bins with optional action, status, and creation-time filters.",
        helpSupplement: text.lines([
          "The lower creation-time bound is inclusive; the upper bound is exclusive. Continue with the same filters and page size.",
          "Each row includes triggerType and, for terminal runs, stopReasonCode so callers can inspect action failure rates or streaks without calling run get per row. Callers decide how cancelled runs affect streaks.",
          "A completed run does not imply complete collection scope coverage.",
        ]),
        examples: [
          { input: { status: "failed", limit: "10" } },
          { input: { createdFrom: "2026-11-01T00:00:00Z" } },
        ],
        fields: onlineFields({
          binId: {
            kind: "valueOption",
            placeholder: "bin-id",
            longOption: "--bin-id",
            description: "Limit results to one bin; defaults to all bins",
          },
          action: {
            kind: "valueOption",
            placeholder: "action",
            longOption: "--action",
            description: "Filter by action name",
          },
          status: {
            kind: "valueOption",
            placeholder: "status",
            longOption: "--status",
            description: "Filter by run status",
          },
          createdFrom: {
            kind: "valueOption",
            placeholder: "timestamp",
            longOption: "--created-from",
            description: "Inclusive lower bound for run creation time",
          },
          createdBefore: {
            kind: "valueOption",
            placeholder: "timestamp",
            longOption: "--created-before",
            description: "Exclusive upper bound for run creation time",
          },
          limit: {
            kind: "valueOption",
            placeholder: "count",
            longOption: "--limit",
            description: "Rows per page; default 20, maximum 100",
          },
          cursor: {
            kind: "valueOption",
            placeholder: "cursor",
            longOption: "--cursor",
            description: "Cursor returned by the previous page",
          },
        }),
        input: onlineInput(manualRunListQuerySchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                listed: {
                  description: "Run summaries and next-page cursor",
                  exitCode: 0,
                  schema: manualRunListPageSchema,
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(
              async ({ input, dependencies, outcome }) => {
                const response = await dependencies
                  .createClient()
                  .runs.$get({ query: input });
                if (response.status === 200)
                  return outcome.data.listed(await response.json());
                if (response.status === 400)
                  return outcome.failure.apiError(
                    (await response.json()).error,
                  );
                throw new Error(
                  "Service returned an undeclared run-list status.",
                );
              },
            ),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable run list",
              }),
              text: execution.text({
                description: "Readable run list",
                success: { listed: runListText },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("runGet")({
        kind: "command",
        parent: "run",
        name: "get",
        description: "Read one run's status and result.",
        helpSupplement: text.lines([
          "When available, run get surfaces the failing or cancelled stage, target, and abortCause in result.error or report.",
          "abortCause distinguishes user_cancelled, source_request_timeout, and action_budget_exhausted only when direct evidence exists; underlying aborts without such evidence remain unknown.",
        ]),
        fields: onlineFields({
          binId: {
            kind: "positional",
            placeholder: "bin-id",
            description: "Bin ID",
          },
          runId: {
            kind: "positional",
            placeholder: "run-id",
            description: "Run ID",
          },
        }),
        input: onlineInput(runGetInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                found: {
                  description: "Run status and result",
                  exitCode: 0,
                  schema: manualRunSchema,
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(
              async ({ input, dependencies, outcome }) => {
                const response = await dependencies
                  .createClient()
                  .bins[":binId"].runs[":runId"].$get({
                    param: { binId: input.binId, runId: input.runId },
                  });
                if (response.status === 200)
                  return outcome.data.found(await response.json());
                if (response.status === 400 || response.status === 404)
                  return outcome.failure.apiError(
                    (await response.json()).error,
                  );
                throw new Error(
                  "Service returned an undeclared run-detail status.",
                );
              },
            ),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable run details",
              }),
              text: execution.text({
                description: "Readable run details",
                success: { found: runDetailText },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("runCancel")({
        kind: "command",
        parent: "run",
        name: "cancel",
        description: "Request run cancellation and inspect the stop status.",
        fields: onlineFields({
          binId: {
            kind: "positional",
            placeholder: "bin-id",
            description: "Bin ID",
          },
          runId: {
            kind: "positional",
            placeholder: "run-id",
            description: "Run ID",
          },
        }),
        input: onlineInput(runGetInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                cancellation: {
                  description: "Cancellation request and stop status",
                  exitCode: 0,
                  schema: manualRunSchema,
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(
              async ({ input, dependencies, outcome }) => {
                const response = await dependencies
                  .createClient()
                  .bins[":binId"].runs[":runId"].cancel.$post({
                    param: { binId: input.binId, runId: input.runId },
                  });
                if (response.status === 200)
                  return outcome.data.cancellation(await response.json());
                if (
                  response.status === 400 ||
                  response.status === 404 ||
                  response.status === 409
                )
                  return outcome.failure.apiError(
                    (await response.json()).error,
                  );
                throw new Error(
                  "The service returned an undocumented status while cancelling the run.",
                );
              },
            ),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable run cancellation status",
              }),
              text: execution.text({
                description: "Readable run cancellation status",
                success: {
                  cancellation: (run) =>
                    outputText("Run cancellation status", run),
                },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("humanOpen")({
        kind: "command",
        parent: "human",
        name: "open",
        description: "Open temporary access to the bin's persistent browser.",
        fields: onlineFields({
          binId: {
            kind: "positional",
            placeholder: "bin-id",
            description: "Bin ID",
          },
        }),
        input: onlineInput(humanOpenInputSchema),
        outputs: ({ stream }) => {
          const execution = stream({
            records: {
              waiting: {
                description:
                  "Waiting status while waking or handing over browser",
                schema: humanOpenWaitingRecordSchema,
              },
              ready: {
                description: "Ready native VNC connection details",
                schema: humanOpenReadyRecordSchema,
              },
            },
            failures: failureSchemas,
            async *handler({ input, dependencies, outcome }) {
              const compatibilityFailure =
                await httpApiCompatibilityFailure(dependencies);
              if (compatibilityFailure !== undefined) {
                return outcome.failure.apiError(compatibilityFailure);
              }
              const { binId } = input;
              const host = extractHostFromApiUrl(dependencies.apiUrl);
              const client = dependencies.createClient();
              const createdResponse = await client.bins[":binId"][
                "human-sessions"
              ].$post({
                param: { binId },
              });
              if (
                createdResponse.status === 400 ||
                createdResponse.status === 404 ||
                createdResponse.status === 409
              ) {
                return outcome.failure.apiError(
                  (await createdResponse.json()).error,
                );
              }
              if (createdResponse.status !== 201) {
                throw new Error(
                  "Service returned an undeclared human-session creation status.",
                );
              }
              const created = await createdResponse.json();
              const password = created.password;
              let session: z.infer<typeof humanSessionSchema> = created;
              let lastWaitingKey: string | undefined;
              for (;;) {
                if (session.status === "ready" && session.port !== undefined) {
                  yield outcome.record.ready({
                    sessionId: session.sessionId,
                    binId: session.binId,
                    status: "ready",
                    host,
                    port: session.port,
                    password,
                    requestedAt: session.requestedAt,
                    updatedAt: session.updatedAt,
                    readyAt: session.readyAt ?? session.updatedAt,
                  });
                  return outcome.streamSuccess();
                }
                if (session.status === "failed") {
                  return outcome.failure.apiError(
                    session.failure ?? {
                      code: "human_session_failed",
                      message: "Human session failed before becoming ready.",
                    },
                  );
                }
                if (
                  session.status === "closed" ||
                  session.status === "closing"
                ) {
                  return outcome.failure.apiError({
                    code: "human_session_closed",
                    message: "Human session closed before becoming ready.",
                  });
                }
                if (
                  session.status === "pending" ||
                  session.status === "opening"
                ) {
                  const waitingKey = `${session.status}:${session.queueReason ?? ""}:${session.lastWakeError?.at ?? ""}`;
                  if (waitingKey !== lastWaitingKey) {
                    lastWaitingKey = waitingKey;
                    yield outcome.record.waiting({
                      sessionId: session.sessionId,
                      binId: session.binId,
                      status: session.status,
                      ...(session.queueReason === undefined
                        ? {}
                        : { queueReason: session.queueReason }),
                      ...(session.lastWakeError === undefined
                        ? {}
                        : { lastWakeError: session.lastWakeError }),
                    });
                  }
                }
                await delay(250);
                const pollResponse = await client.bins[":binId"][
                  "human-sessions"
                ][":sessionId"].$get({
                  param: { binId, sessionId: session.sessionId },
                });
                if (pollResponse.status === 200) {
                  session = await pollResponse.json();
                } else if (
                  pollResponse.status === 400 ||
                  pollResponse.status === 404
                ) {
                  return outcome.failure.apiError(
                    (await pollResponse.json()).error,
                  );
                } else {
                  throw new Error(
                    "Service returned an undeclared human-session status.",
                  );
                }
              }
            },
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable human session stream",
              }),
              text: execution.text({
                description: "Readable human session stream",
                records: {
                  waiting: humanOpenWaitingText,
                  ready: humanOpenReadyText,
                },
                failures: failureText,
                terminal: () => text.silent,
              }),
            },
          };
        },
      }),
      ...define.command("humanGet")({
        kind: "command",
        parent: "human",
        name: "get",
        description: "Read the status of a human browser session.",
        fields: onlineFields({
          binId: {
            kind: "positional",
            placeholder: "bin-id",
            description: "Bin ID",
          },
          sessionId: {
            kind: "positional",
            placeholder: "session-id",
            description: "Human session ID",
          },
        }),
        input: onlineInput(humanSessionInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                found: {
                  description: "Human session state",
                  exitCode: 0,
                  schema: humanSessionStateSchema,
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(
              async ({ input, dependencies, outcome }) => {
                const response = await dependencies
                  .createClient()
                  .bins[":binId"]["human-sessions"][":sessionId"].$get({
                    param: { binId: input.binId, sessionId: input.sessionId },
                  });
                if (response.status === 200) {
                  const { port: _port, ...state } = await response.json();
                  return outcome.data.found(
                    humanSessionStateSchema.parse(state),
                  );
                }
                if (response.status === 400 || response.status === 404)
                  return outcome.failure.apiError(
                    (await response.json()).error,
                  );
                throw new Error(
                  "Service returned an undeclared human-session status.",
                );
              },
            ),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable browser session state",
              }),
              text: execution.text({
                description: "Readable browser session state",
                success: {
                  found: (session) =>
                    humanSessionStateText("Human session", session),
                },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("humanClose")({
        kind: "command",
        parent: "human",
        name: "close",
        description:
          "Close a human browser session and release its connection.",
        fields: onlineFields({
          binId: {
            kind: "positional",
            placeholder: "bin-id",
            description: "Bin ID",
          },
          sessionId: {
            kind: "positional",
            placeholder: "session-id",
            description: "Human session ID",
          },
        }),
        input: onlineInput(humanSessionInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                closed: {
                  description: "Human session closure state",
                  exitCode: 0,
                  schema: humanSessionStateSchema,
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(
              async ({ input, dependencies, outcome }) => {
                const response = await dependencies
                  .createClient()
                  .bins[":binId"]["human-sessions"][":sessionId"].close.$post({
                    param: { binId: input.binId, sessionId: input.sessionId },
                  });
                if (response.status === 200) {
                  const { port: _port, ...state } = await response.json();
                  return outcome.data.closed(
                    humanSessionStateSchema.parse(state),
                  );
                }
                if (
                  response.status === 400 ||
                  response.status === 404 ||
                  response.status === 409
                )
                  return outcome.failure.apiError(
                    (await response.json()).error,
                  );
                throw new Error(
                  "Service returned an undeclared human-session closure status.",
                );
              },
            ),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable browser session closure",
              }),
              text: execution.text({
                description: "Readable browser session closure",
                success: {
                  closed: (session) =>
                    humanSessionStateText("Human session", session),
                },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("scheduleCreate")({
        kind: "command",
        parent: "schedule",
        name: "create",
        description: "Create a run schedule in an IANA time zone.",
        fields: onlineFields({
          binId: {
            kind: "positional",
            placeholder: "bin-id",
            description: "Bin ID",
          },
          expression: {
            kind: "valueOption",
            placeholder: "cron",
            longOption: "--expression",
            description: "Six-field cron expression",
          },
          timeZone: {
            kind: "valueOption",
            placeholder: "time-zone",
            longOption: "--time-zone",
            description: "IANA time zone, for example Europe/London",
          },
          action: {
            kind: "valueOption",
            placeholder: "action",
            longOption: "--action",
            description:
              "Declared action name; discover actions with bin actions <bin-id>",
          },
          params: {
            kind: "valueOption",
            placeholder: "json",
            longOption: "--params",
            description:
              "JSON parameters for this action; use bin actions <bin-id> <action> to inspect the declaration",
          },
          overlapPolicy: {
            kind: "valueOption",
            placeholder: "policy",
            longOption: "--overlap-policy",
            description:
              "Policy for ticks while a run from this schedule is unfinished",
          },
          disabled: {
            kind: "flag",
            longOption: "--disabled",
            description: "Create the schedule in a disabled state",
          },
        }),
        input: onlineInput(cliScheduleCreateInputSchema),
        helpSupplement: text.lines([
          "A scheduled action may make network requests to its source and may write archived content whenever it runs.",
        ]),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                created: {
                  description: "Created run schedule",
                  exitCode: 0,
                  schema: scheduleSchema,
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(
              async ({ input, dependencies, outcome }) => {
                const json = scheduleCreateInputSchema.parse({
                  expression: input.expression,
                  timeZone: input.timeZone,
                  action: input.action,
                  params: input.params ?? {},
                  overlapPolicy: input.overlapPolicy,
                  enabled: !(input.disabled ?? false),
                });
                const response = await dependencies
                  .createClient()
                  .bins[":binId"].schedules.$post({
                    param: { binId: input.binId },
                    json,
                  });
                if (response.status === 201)
                  return outcome.data.created(await response.json());
                if (
                  response.status === 400 ||
                  response.status === 404 ||
                  response.status === 409
                )
                  return outcome.failure.apiError(
                    (await response.json()).error,
                  );
                throw new Error(
                  "The service returned an undocumented status while creating the schedule.",
                );
              },
            ),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable schedule details",
              }),
              text: execution.text({
                description: "Readable schedule details",
                success: {
                  created: (schedule) =>
                    outputText("Schedule created", schedule),
                },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("scheduleList")({
        kind: "command",
        parent: "schedule",
        name: "list",
        description:
          "List schedules across all bins with optional action and enabled-state filters.",
        helpSupplement: text.lines([
          "Continue with the same filters and page size to read every matching schedule.",
        ]),
        examples: [{ input: { enabled: "true", limit: "10" } }],
        fields: onlineFields({
          binId: {
            kind: "valueOption",
            placeholder: "bin-id",
            longOption: "--bin-id",
            description: "Limit results to one bin; defaults to all bins",
          },
          action: {
            kind: "valueOption",
            placeholder: "action",
            longOption: "--action",
            description: "Filter by action name",
          },
          enabled: {
            kind: "valueOption",
            placeholder: "boolean",
            longOption: "--enabled",
            description: "Filter by enabled state using true or false",
          },
          limit: {
            kind: "valueOption",
            placeholder: "count",
            longOption: "--limit",
            description: "Rows per page; default 20, maximum 100",
          },
          cursor: {
            kind: "valueOption",
            placeholder: "cursor",
            longOption: "--cursor",
            description: "Cursor returned by the previous page",
          },
        }),
        input: onlineInput(scheduleListQuerySchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                listed: {
                  description: "Schedule summaries and next-page cursor",
                  exitCode: 0,
                  schema: scheduleListPageSchema,
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(
              async ({ input, dependencies, outcome }) => {
                const response = await dependencies
                  .createClient()
                  .schedules.$get({ query: input });
                if (response.status === 200)
                  return outcome.data.listed(await response.json());
                if (response.status === 400)
                  return outcome.failure.apiError(
                    (await response.json()).error,
                  );
                throw new Error(
                  "Service returned an undeclared schedule-list status.",
                );
              },
            ),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable schedule list",
              }),
              text: execution.text({
                description: "Readable schedule list",
                success: { listed: scheduleListText },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("scheduleGet")({
        kind: "command",
        parent: "schedule",
        name: "get",
        description: "Read one schedule and its action parameters.",
        fields: onlineFields({
          binId: {
            kind: "positional",
            placeholder: "bin-id",
            description: "Bin ID",
          },
          scheduleId: {
            kind: "positional",
            placeholder: "schedule-id",
            description: "Schedule ID",
          },
        }),
        input: onlineInput(scheduleIdInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                found: {
                  description: "Schedule details and action parameters",
                  exitCode: 0,
                  schema: scheduleSchema,
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(
              async ({ input, dependencies, outcome }) => {
                const response = await dependencies
                  .createClient()
                  .bins[":binId"].schedules[":scheduleId"].$get({
                    param: input,
                  });
                if (response.status === 200)
                  return outcome.data.found(await response.json());
                if (response.status === 400 || response.status === 404)
                  return outcome.failure.apiError(
                    (await response.json()).error,
                  );
                throw new Error(
                  "Service returned an undeclared schedule-detail status.",
                );
              },
            ),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable schedule details",
              }),
              text: execution.text({
                description: "Readable schedule details",
                success: { found: scheduleDetailText },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("scheduleUpdate")({
        kind: "command",
        parent: "schedule",
        name: "update",
        description:
          "Update the schedule expression, time zone, action, parameters, or overlap policy.",
        fields: onlineFields({
          binId: {
            kind: "positional",
            placeholder: "bin-id",
            description: "Bin ID",
          },
          scheduleId: {
            kind: "positional",
            placeholder: "schedule-id",
            description: "Schedule ID",
          },
          expression: {
            kind: "valueOption",
            placeholder: "cron",
            longOption: "--expression",
            description: "Six-field cron expression",
          },
          timeZone: {
            kind: "valueOption",
            placeholder: "time-zone",
            longOption: "--time-zone",
            description: "IANA time zone",
          },
          action: {
            kind: "valueOption",
            placeholder: "action",
            longOption: "--action",
            description:
              "Declared action name. Discover actions with bin actions <bin-id>.",
          },
          params: {
            kind: "valueOption",
            placeholder: "json",
            longOption: "--params",
            description:
              "JSON parameters for this action. Inspect its declaration with bin actions <bin-id> <action>.",
          },
          overlapPolicy: {
            kind: "valueOption",
            placeholder: "policy",
            longOption: "--overlap-policy",
            description:
              "Policy for ticks while a run from this schedule is unfinished",
          },
        }),
        usageConstraints: [
          {
            kind: "count",
            fields: [
              "expression",
              "timeZone",
              "action",
              "params",
              "overlapPolicy",
            ],
            min: 1,
          },
        ],
        input: onlineInput(cliScheduleUpdateInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                updated: {
                  description: "Updated run schedule",
                  exitCode: 0,
                  schema: scheduleSchema,
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(
              async ({ input, dependencies, outcome }) => {
                const { binId, scheduleId, ...patch } = input;
                const json = scheduleUpdateInputSchema.parse(patch);
                const response = await dependencies
                  .createClient()
                  .bins[":binId"].schedules[":scheduleId"].$patch({
                    param: { binId, scheduleId },
                    json,
                  });
                if (response.status === 200)
                  return outcome.data.updated(await response.json());
                if (
                  response.status === 400 ||
                  response.status === 404 ||
                  response.status === 409
                )
                  return outcome.failure.apiError(
                    (await response.json()).error,
                  );
                throw new Error(
                  "The service returned an undocumented status while updating the schedule.",
                );
              },
            ),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable updated schedule",
              }),
              text: execution.text({
                description: "Readable updated schedule",
                success: {
                  updated: (schedule) =>
                    outputText("Schedule updated", schedule),
                },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("scheduleDisable")({
        kind: "command",
        parent: "schedule",
        name: "disable",
        description:
          "Disable a schedule and skip ticks that fall while it is disabled.",
        fields: onlineFields({
          binId: {
            kind: "positional",
            placeholder: "bin-id",
            description: "Bin ID",
          },
          scheduleId: {
            kind: "positional",
            placeholder: "schedule-id",
            description: "Schedule ID",
          },
        }),
        input: onlineInput(scheduleIdInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                disabled: {
                  description: "Disabled run schedule",
                  exitCode: 0,
                  schema: scheduleSchema,
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(
              async ({ input, dependencies, outcome }) => {
                const response = await dependencies
                  .createClient()
                  .bins[":binId"].schedules[":scheduleId"].disable.$post({
                    param: input,
                  });
                if (response.status === 200)
                  return outcome.data.disabled(await response.json());
                if (response.status === 400 || response.status === 404)
                  return outcome.failure.apiError(
                    (await response.json()).error,
                  );
                throw new Error(
                  "The service returned an undocumented status while disabling the schedule.",
                );
              },
            ),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable disabled schedule",
              }),
              text: execution.text({
                description: "Readable disabled schedule",
                success: {
                  disabled: (schedule) =>
                    outputText("Schedule disabled", schedule),
                },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("scheduleEnable")({
        kind: "command",
        parent: "schedule",
        name: "enable",
        description: "Re-enable a schedule starting with its next future tick.",
        fields: onlineFields({
          binId: {
            kind: "positional",
            placeholder: "bin-id",
            description: "Bin ID",
          },
          scheduleId: {
            kind: "positional",
            placeholder: "schedule-id",
            description: "Schedule ID",
          },
        }),
        input: onlineInput(scheduleIdInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                enabled: {
                  description: "Enabled run schedule",
                  exitCode: 0,
                  schema: scheduleSchema,
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(
              async ({ input, dependencies, outcome }) => {
                const response = await dependencies
                  .createClient()
                  .bins[":binId"].schedules[":scheduleId"].enable.$post({
                    param: input,
                  });
                if (response.status === 200)
                  return outcome.data.enabled(await response.json());
                if (response.status === 400 || response.status === 404)
                  return outcome.failure.apiError(
                    (await response.json()).error,
                  );
                throw new Error(
                  "The service returned an undocumented status while enabling the schedule.",
                );
              },
            ),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable enabled schedule",
              }),
              text: execution.text({
                description: "Readable enabled schedule",
                success: {
                  enabled: (schedule) =>
                    outputText("Schedule enabled", schedule),
                },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("scheduleRemove")({
        kind: "command",
        parent: "schedule",
        name: "remove",
        description: "Remove a schedule and retain the provenance of its runs.",
        fields: onlineFields({
          binId: {
            kind: "positional",
            placeholder: "bin-id",
            description: "Bin ID",
          },
          scheduleId: {
            kind: "positional",
            placeholder: "schedule-id",
            description: "Schedule ID",
          },
        }),
        input: onlineInput(scheduleIdInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                removed: {
                  description: "Removed run schedule",
                  exitCode: 0,
                  schema: scheduleDeleteResultSchema,
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(
              async ({ input, dependencies, outcome }) => {
                const response = await dependencies
                  .createClient()
                  .bins[":binId"].schedules[":scheduleId"].$delete({
                    param: input,
                  });
                if (response.status === 200)
                  return outcome.data.removed(await response.json());
                if (response.status === 400 || response.status === 404)
                  return outcome.failure.apiError(
                    (await response.json()).error,
                  );
                throw new Error(
                  "The service returned an undocumented status while removing the schedule.",
                );
              },
            ),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable removed schedule",
              }),
              text: execution.text({
                description: "Readable removed schedule",
                success: {
                  removed: ({ scheduleId }) =>
                    text.line("Removed schedule: " + scheduleId),
                },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("archiveItem")({
        kind: "command",
        parent: "archive",
        name: "item",
        description: "Read an item and its archived views by bin.",
        fields: onlineFields({
          itemId: {
            kind: "positional",
            placeholder: "item-id",
            description: "Archive item ID",
          },
          binId: {
            kind: "valueOption",
            placeholder: "bin-id",
            longOption: "--bin",
            description: "Read views and history for this bin only",
          },
          asOf: {
            kind: "valueOption",
            placeholder: "archive-seq",
            longOption: "--as-of",
            description: "Read the archive as of this sequence",
          },
        }),
        input: onlineInput(archiveItemInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                found: {
                  description: "Archive item and observation history",
                  exitCode: 0,
                  schema: archiveItemReadSchema,
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(
              async ({ input, dependencies, outcome }) => {
                const response = await dependencies
                  .createClient()
                  .archives.items[":itemId"].$get({
                    param: { itemId: input.itemId },
                    query: {
                      ...(input.binId === undefined
                        ? {}
                        : { binId: input.binId }),
                      ...(input.asOf === undefined ? {} : { asOf: input.asOf }),
                    },
                  });
                if (response.status === 200)
                  return outcome.data.found(await response.json());
                if (
                  response.status === 400 ||
                  response.status === 404 ||
                  response.status === 409 ||
                  response.status === 503
                )
                  return outcome.failure.apiError(
                    (await response.json()).error,
                  );
                throw new Error(
                  "The service returned an undocumented status while reading the item.",
                );
              },
            ),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable archive item",
              }),
              text: execution.text({
                description: "Readable archive item",
                success: { found: (item) => outputText("Archive item", item) },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("archiveDelete")({
        kind: "command",
        parent: "archive",
        name: "delete",
        description:
          "Delete an archive item and items referenced by its active cascade declarations.",
        fields: onlineFields({
          itemId: {
            kind: "positional",
            placeholder: "item-id",
            description: "Archive item ID",
          },
        }),
        input: onlineInput(archiveDeleteInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                deleted: {
                  description: "Deleted archive item",
                  exitCode: 0,
                  schema: archiveItemDeletionResultSchema,
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(
              async ({ input, dependencies, outcome }) => {
                const response = await dependencies
                  .createClient()
                  .archives.items[":itemId"].$delete({
                    param: { itemId: input.itemId },
                  });
                if (response.status === 200)
                  return outcome.data.deleted(await response.json());
                if (
                  response.status === 400 ||
                  response.status === 404 ||
                  response.status === 409 ||
                  response.status === 503
                )
                  return outcome.failure.apiError(
                    (await response.json()).error,
                  );
                throw new Error(
                  "The service returned an undocumented status while deleting the item.",
                );
              },
            ),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable archive deletion result",
              }),
              text: execution.text({
                description: "Readable archive deletion result",
                success: {
                  deleted: ({ itemId, deletedItemIds }) =>
                    text.line(
                      `Deleted archive item ${itemId}. Total items deleted, including items referenced by current cascade declarations: ${deletedItemIds.length}.`,
                    ),
                },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("archiveTimeline")({
        kind: "command",
        parent: "archive",
        name: "timeline",
        description: "Read observations and their sources in archive order.",
        fields: onlineFields({
          itemId: {
            kind: "positional",
            placeholder: "item-id",
            description: "Archive item ID",
          },
          binId: {
            kind: "valueOption",
            placeholder: "bin-id",
            longOption: "--bin",
            description: "Read observations for this bin only",
          },
          asOf: {
            kind: "valueOption",
            placeholder: "archive-seq",
            longOption: "--as-of",
            description: "Read all pages against the same archive sequence",
          },
          limit: {
            kind: "valueOption",
            placeholder: "count",
            longOption: "--limit",
            description: "Observations per page (1 to 100)",
          },
          cursor: {
            kind: "valueOption",
            placeholder: "cursor",
            longOption: "--cursor",
            description:
              "Continue from the cursor returned on the previous page",
          },
        }),
        input: onlineInput(archiveTimelineInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                found: {
                  description: "Observation timeline page",
                  exitCode: 0,
                  schema: archiveTimelinePageSchema,
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(
              async ({ input, dependencies, outcome }) => {
                const response = await dependencies
                  .createClient()
                  .archives.items[":itemId"].timeline.$get({
                    param: { itemId: input.itemId },
                    query: {
                      ...(input.binId === undefined
                        ? {}
                        : { binId: input.binId }),
                      ...(input.asOf === undefined ? {} : { asOf: input.asOf }),
                      ...(input.limit === undefined
                        ? {}
                        : { limit: input.limit }),
                      ...(input.cursor === undefined
                        ? {}
                        : { cursor: input.cursor }),
                    },
                  });
                if (response.status === 200)
                  return outcome.data.found(await response.json());
                if (
                  response.status === 400 ||
                  response.status === 404 ||
                  response.status === 409 ||
                  response.status === 503
                )
                  return outcome.failure.apiError(
                    (await response.json()).error,
                  );
                throw new Error(
                  "The service returned an undocumented status while reading the timeline.",
                );
              },
            ),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable observation timeline",
              }),
              text: execution.text({
                description: "Readable observation timeline",
                success: {
                  found: (timeline) =>
                    outputText("Observation timeline", timeline),
                },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("archiveRelations")({
        kind: "command",
        parent: "archive",
        name: "relations",
        description:
          "Read item relations by direction, bin, and archive sequence.",
        fields: onlineFields({
          itemId: {
            kind: "positional",
            placeholder: "item-id",
            description: "Archive item ID",
          },
          binId: {
            kind: "valueOption",
            placeholder: "bin-id",
            longOption: "--bin",
            description: "Read relations known to this bin",
          },
          direction: {
            kind: "valueOption",
            placeholder: "direction",
            longOption: "--direction",
            description: "Relation direction",
          },
          asOf: {
            kind: "valueOption",
            placeholder: "archive-seq",
            longOption: "--as-of",
            description:
              "Resolve relations and targets as of this archive sequence",
          },
          limit: {
            kind: "valueOption",
            placeholder: "count",
            longOption: "--limit",
            description: "Relations per page (1 to 100)",
          },
          cursor: {
            kind: "valueOption",
            placeholder: "cursor",
            longOption: "--cursor",
            description:
              "Continue from the cursor returned on the previous page",
          },
        }),
        input: onlineInput(archiveRelationsInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                found: {
                  description: "Page of incoming or outgoing relations",
                  exitCode: 0,
                  schema: archiveRelationPageSchema,
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(
              async ({ input, dependencies, outcome }) => {
                const response = await dependencies
                  .createClient()
                  .archives.items[":itemId"].relations.$get({
                    param: { itemId: input.itemId },
                    query: {
                      binId: input.binId,
                      direction: input.direction,
                      ...(input.asOf === undefined ? {} : { asOf: input.asOf }),
                      ...(input.limit === undefined
                        ? {}
                        : { limit: input.limit }),
                      ...(input.cursor === undefined
                        ? {}
                        : { cursor: input.cursor }),
                    },
                  });
                if (response.status === 200)
                  return outcome.data.found(await response.json());
                if (
                  response.status === 400 ||
                  response.status === 404 ||
                  response.status === 409 ||
                  response.status === 503
                )
                  return outcome.failure.apiError(
                    (await response.json()).error,
                  );
                throw new Error(
                  "The service returned an undocumented status while reading relations.",
                );
              },
            ),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable object relations",
              }),
              text: execution.text({
                description: "Readable object relations",
                success: {
                  found: (page) => outputText("Item relations", page),
                },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("archiveRevision")({
        kind: "command",
        parent: "archive",
        name: "revision",
        description: "Read an immutable content revision.",
        helpSupplement: text.lines([
          "Reads one complete immutable content revision without the 16 MiB batch-read response limit; use this fallback when archive batch-read rejects a single oversized revision.",
        ]),
        fields: onlineFields({
          revisionId: {
            kind: "positional",
            placeholder: "revision-id",
            description: "Content revision ID",
          },
        }),
        input: onlineInput(archiveRevisionInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                found: {
                  description: "Immutable content revision",
                  exitCode: 0,
                  schema: archiveRevisionReadSchema,
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(
              async ({ input, dependencies, outcome }) => {
                const response = await dependencies
                  .createClient()
                  .archives.revisions[":revisionId"].$get({
                    param: { revisionId: input.revisionId },
                  });
                if (response.status === 200)
                  return outcome.data.found(await response.json());
                if (
                  response.status === 400 ||
                  response.status === 404 ||
                  response.status === 409 ||
                  response.status === 503
                )
                  return outcome.failure.apiError(
                    (await response.json()).error,
                  );
                throw new Error(
                  "The service returned an undocumented status while reading the revision.",
                );
              },
            ),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable content revision",
              }),
              text: execution.text({
                description: "Readable content revision",
                success: {
                  found: (revision) => outputText("Content revision", revision),
                },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("archiveRevisionDiff")({
        kind: "command",
        parent: "archive",
        name: "diff",
        description: "Compare two immutable revisions of the same item.",
        fields: onlineFields({
          firstRevisionId: {
            kind: "positional",
            placeholder: "first-revision-id",
            description: "First content revision ID",
          },
          secondRevisionId: {
            kind: "positional",
            placeholder: "second-revision-id",
            description: "Second content revision ID",
          },
        }),
        input: onlineInput(archiveRevisionDiffInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                found: {
                  description: "Content revision diff",
                  exitCode: 0,
                  schema: archiveRevisionDiffSchema,
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(
              async ({ input, dependencies, outcome }) => {
                const response = await dependencies
                  .createClient()
                  .archives.revisions[":firstRevisionId"].diff[
                    ":secondRevisionId"
                  ].$get({
                    param: {
                      firstRevisionId: input.firstRevisionId,
                      secondRevisionId: input.secondRevisionId,
                    },
                  });
                if (response.status === 200)
                  return outcome.data.found(await response.json());
                if (
                  response.status === 400 ||
                  response.status === 404 ||
                  response.status === 409 ||
                  response.status === 503
                )
                  return outcome.failure.apiError(
                    (await response.json()).error,
                  );
                throw new Error(
                  "The service returned an undocumented status while comparing the revisions.",
                );
              },
            ),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable content revision diff",
              }),
              text: execution.text({
                description: "Readable content revision diff",
                success: {
                  found: (diff) => outputText("Content revision diff", diff),
                },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("archiveCommit")({
        kind: "command",
        parent: "archive",
        name: "commit",
        description:
          "Read the source, timestamp, and revision evidence of an archive commit.",
        fields: onlineFields({
          commitId: {
            kind: "positional",
            placeholder: "commit-id",
            description: "Archive commit ID",
          },
        }),
        input: onlineInput(archiveCommitInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                found: {
                  description: "Archive commit evidence",
                  exitCode: 0,
                  schema: archiveCommitSchema,
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(
              async ({ input, dependencies, outcome }) => {
                const response = await dependencies
                  .createClient()
                  .archives.commits[":commitId"].$get({
                    param: { commitId: input.commitId },
                  });
                if (response.status === 200)
                  return outcome.data.found(await response.json());
                if (
                  response.status === 400 ||
                  response.status === 404 ||
                  response.status === 409 ||
                  response.status === 503
                )
                  return outcome.failure.apiError(
                    (await response.json()).error,
                  );
                throw new Error(
                  "The service returned an undocumented status while reading the archive commit.",
                );
              },
            ),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable archive commit",
              }),
              text: execution.text({
                description: "Readable archive commit",
                success: {
                  found: (commit) => outputText("Archive commit", commit),
                },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("archiveResource")({
        kind: "command",
        parent: "archive",
        name: "resource",
        description: "Save an archive resource to a local file.",
        fields: onlineFields({
          resourceId: {
            kind: "positional",
            placeholder: "resource-id",
            description: "Archive resource ID",
          },
          saveTo: {
            kind: "valueOption",
            placeholder: "path",
            longOption: "--save-to",
            description: "Local file path for the resource bytes",
          },
        }),
        input: onlineInput(archiveResourceInputSchema),
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                downloaded: {
                  description: "Archive resource metadata and local path",
                  exitCode: 0,
                  schema: archiveResourceMetadataSchema.extend({
                    savedTo: z.string(),
                  }),
                },
              },
            },
            failures: failureSchemas,
            handler: withHttpApiCheck(
              async ({ input, dependencies, outcome }) => {
                const response = await dependencies
                  .createClient()
                  .resources[":resourceId"].$get({
                    param: { resourceId: input.resourceId },
                  });
                if (response.status === 200) {
                  const checkedMetadata =
                    archiveResourceMetadataSchema.safeParse({
                      resourceId:
                        response.headers.get("x-binny-resource-id") ??
                        input.resourceId,
                      sha256: response.headers
                        .get("etag")
                        ?.replace(/^"|"$/gu, ""),
                      mediaType: response.headers.get("content-type"),
                      size: Number(response.headers.get("content-length")),
                    });
                  if (!checkedMetadata.success) {
                    throw new Error(
                      "The service returned invalid archive resource metadata.",
                    );
                  }
                  await saveResourceBody(response, input.saveTo);
                  return outcome.data.downloaded({
                    ...checkedMetadata.data,
                    savedTo: input.saveTo,
                  });
                }
                if (
                  response.status === 400 ||
                  response.status === 404 ||
                  response.status === 409 ||
                  response.status === 503
                )
                  return outcome.failure.apiError(
                    (await response.json()).error,
                  );
                throw new Error(
                  "The service returned an undocumented status while reading the archive resource.",
                );
              },
            ),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Machine-readable saved archive resource",
              }),
              text: execution.text({
                description: "Readable saved archive resource",
                success: {
                  downloaded: ({ savedTo, size }) =>
                    text.line(
                      `Saved archive resource to ${savedTo} (${size} bytes).`,
                    ),
                },
                failures: failureText,
              }),
            },
          };
        },
      }),
      ...define.command("cliContract")({
        kind: "command",
        parent: "cli",
        name: "contract",
        description: "Export the complete local CLI contract offline.",
        helpSupplement: text.lines([
          "This explicit export includes the complete grammar, command manifests, wire schemas, and usage failure declarations.",
          "Use --schema for layered discovery; this command is the offline complete export.",
        ]),
        fields: {},
        input: emptyInputSchema,
        outputs: ({ atomic }) => {
          const execution = atomic({
            success: {
              kind: "data",
              variants: {
                exported: {
                  description: "Complete installed CLI grammar and manifest",
                  exitCode: 0,
                  schema: z.object({
                    grammar: z.unknown(),
                    manifest: z.unknown(),
                  }),
                },
              },
            },
            failures: {},
            handler: ({
              outcome,
            }): DataFact<
              "cliContract",
              "exported",
              { grammar: unknown; manifest: unknown }
            > =>
              outcome.data.exported({
                grammar: contract.grammar,
                manifest: contract.manifest,
              }),
          });
          return {
            default: "structured",
            modes: {
              structured: execution.structured({
                description: "Complete installed CLI contract",
              }),
            },
          };
        },
      }),
    },
  });
  return contract;
}

export async function runCli(runtime: CliRuntime): Promise<number> {
  try {
    const contract = createCliContract(runtime.identity);
    const invocation = parseCliInvocation(contract, runtime.argv.slice(2));
    const selectedApiUrl =
      invocation.kind === "parsed" && "apiUrl" in invocation.input
        ? invocation.input.apiUrl
        : undefined;
    const apiUrl = selectedApiUrl ?? runtime.apiUrl ?? "http://localhost:3000";
    const createClient = (fetchOverride?: typeof globalThis.fetch) => {
      const effectiveFetch = fetchOverride ?? runtime.fetch;
      return createApiClient(
        apiUrl,
        effectiveFetch === undefined ? {} : { fetch: effectiveFetch },
      );
    };
    let serviceMetadataRequest: Promise<ServiceMetadataDocument> | undefined;
    const getServiceMetadata = (): Promise<ServiceMetadataDocument> => {
      serviceMetadataRequest ??= (async () => {
        const fetched = await fetchMetadataDocument({
          ...(runtime.fetch === undefined
            ? {}
            : { fetchImplementation: runtime.fetch }),
          requestWithFetch: (attemptFetch) =>
            createClient(attemptFetch).meta.$get(),
          spec: {
            failureCode: "service_metadata_unavailable",
            targetLabel: "service metadata",
            endpointPath: "/meta",
            schema: serviceMetadataSchema,
          },
          ...(runtime.metadataRetry === undefined
            ? {}
            : { retry: runtime.metadataRetry }),
        });
        if (!fetched.ok) return { ok: false, error: fetched.error };
        return { ok: true, metadata: fetched.document };
      })();
      return serviceMetadataRequest;
    };
    const result = await executeCli(contract, {
      invocation,
      dependencies: {
        apiUrl,
        createClient,
        getServiceMetadata,
        ...(runtime.fetch === undefined
          ? {}
          : { fetchImplementation: runtime.fetch }),
        ...(runtime.metadataRetry === undefined
          ? {}
          : { metadataRetry: runtime.metadataRetry }),
        ...(runtime.readStdin === undefined
          ? {}
          : { readStdin: runtime.readStdin }),
      },
      write: runtime.write,
    });
    return result.exitCode;
  } catch (error) {
    if (
      error instanceof CliWriteError &&
      error.destination === "stdout" &&
      isNodeBrokenPipe(error)
    )
      return 0;
    try {
      await runtime.write({
        destination: "stderr",
        chunk:
          "Command execution aborted due to an unexpected internal error.\n",
      });
    } catch {
      // A diagnostic write failure must preserve the original exit code.
    }
    return 70;
  }
}
