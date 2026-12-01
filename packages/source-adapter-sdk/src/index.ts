// Source adapter declarations, action context, and public error helpers.
import { randomUUID } from "node:crypto";

import { createApiClient } from "@binny/api/client";
import type { JsonObject, SourceAdapterManifest } from "@binny/contracts";
import {
  manualRunFailureSchema,
  sourceAdapterSearchRelationsMapSchema,
  validateSourceAdapterSummaryFields,
  type ArchiveCommit,
  type ArchiveError,
  type ArchiveResourceMetadata,
  type ArchiveResourceReference,
  type ArchiveResourceResolveRequest,
  type ArchiveResourceResolveResult,
  type ArchiveSubmissionInput,
  type ManualRunFailure,
} from "@binny/contracts";
import { z } from "zod";

import type { SourceAccessClient } from "./source-access.ts";

export {
  ActionCancelledError,
  classifyAbortCause,
  createActionCancelledReason,
  defaultSourceRequestTimeoutMs,
  fetchSourceResponse,
  isAbortLikeError,
  isActionCancelledReason,
  isTimeoutLikeError,
  readFailureDiagnosticContext,
  SourceRequestError,
} from "./abort-diagnostics.ts";
export type {
  ClassifyAbortCauseInput,
  FailureDiagnosticContext,
  FetchedSourceResponse,
  FetchSourceResponseOptions,
} from "./abort-diagnostics.ts";

export {
  cleanContent,
  isAcceptableMediaResponse,
  validateMediaResponse,
} from "./content-cleaner.ts";
export type {
  CleanContentMediaCandidate,
  CleanContentMediaKind,
  CleanContentOptions,
  CleanContentResult,
  ContentInputFormat,
} from "./content-cleaner.ts";

export {
  fetchValidatedMedia,
  MediaFetchError,
  submitCleanedArticle,
  uploadCleanedMedia,
} from "./article-archive.ts";
export type {
  MediaFetchOptions,
  SubmitCleanedArticleInput,
  SubmitCleanedArticleResult,
  UploadedCleanMediaResult,
} from "./article-archive.ts";

export {
  computeOngoingDocumentHash,
  createEmptyIncrementalSyncState,
  feedBodyGapSchema,
  feedIncompleteScopeSchema,
  feedSyncOutputSchema,
  getIncrementalScopeOngoingDocument,
  hasIncrementalEntryChanged,
  hasOngoingDocumentChanged,
  incrementalBodyGapRecordSchema,
  incrementalEntryRecordSchema,
  incrementalOngoingDocumentRecordSchema,
  incrementalScopeStateSchema,
  incrementalSyncStateSchema,
  initializeIncrementalScope,
  isIncrementalScopeInitialized,
  loadIncrementalSyncState,
  pruneInactiveOngoingDocuments,
  recordIncrementalArchivedEntry,
  recordIncrementalBaselineEntry,
  recordIncrementalBodyGapEntry,
  saveIncrementalSyncState,
  updateIncrementalScopeValidators,
  upsertIncrementalScopeEntry,
  upsertIncrementalScopeOngoingDocument,
} from "./incremental-sync.ts";
export type {
  FeedBodyGap,
  FeedIncompleteScope,
  FeedSyncOutput,
  IncrementalBodyGapRecord,
  IncrementalEntryRecord,
  IncrementalOngoingDocumentRecord,
  IncrementalScopeState,
  IncrementalSyncState,
} from "./incremental-sync.ts";

export { sourceTimeFrom } from "./source-time.ts";

export { extractPdfText, hasPdfHeader } from "./pdf.ts";
export type { PdfTextExtraction } from "./pdf.ts";

export {
  createSourceAccessBudget,
  isSourceAccessBudgetExceededError,
  SourceAccessBudgetExceededError,
} from "./source-access-budget.ts";
export type {
  SourceAccessBudgetClient,
  SourceAccessBudgetSnapshot,
  SourceAccessBudgetStopReason,
} from "./source-access-budget.ts";
export {
  createSourceAccessCoordinator,
  createSourceAccessClient,
  resolveSourceAccessGroupId,
  sourceAccessConfigFromAdapterConfig,
  sourceAccessConfigSchema,
  sourceAccessGroupSchema,
  sourceAccessPersistentStateSchema,
} from "./source-access.ts";
export type {
  SourceAccessAcquireInput,
  SourceAccessAdmissionOptions,
  SourceAccessClient,
  SourceAccessClock,
  SourceAccessCoordinator,
  SourceAccessCoordinatorSnapshot,
  SourceAccessConfig,
  SourceAccessCooldown,
  SourceAccessDeadlineWaitReason,
  SourceAccessGroup,
  SourceAccessKind,
  SourceAccessLease,
  SourceAccessPersistentState,
  SourceAccessPersistentStore,
  SourceAccessRequest,
  SourceAccessResponse,
  SourceAccessResponseObservation,
  SourceAccessSnapshot,
  SourceAccessTransport,
} from "./source-access.ts";
export {
  SourceAccessDeadlineExceededError,
  SourceAccessPersistentStoreError,
  SourceAccessStateUnavailableError,
} from "./source-access.ts";

export type {
  JsonObject,
  ManualRunAbortCause,
  ManualRunFailure,
  ManualRunSessionState,
  SourceAdapterManifest,
  JsonSchema,
} from "@binny/contracts";
export type {
  ArchiveCommit,
  ArchiveItemSubmissionInput,
  ArchiveResourceMetadata,
  ArchiveResourceReference,
  ArchiveResourceResolveInput,
  ArchiveResourceResolveItem,
  ArchiveResourceResolveRequest,
  ArchiveResourceResolveResult,
  ArchiveSearchRequestFor,
  ArchiveSubmissionInput,
  SourceTime,
} from "@binny/contracts";

export type SourceAdapterApiClient = ReturnType<typeof createApiClient>;

export type ArchiveResourceUpload =
  | { readonly ok: true; readonly resource: ArchiveResourceMetadata }
  | { readonly ok: false; readonly error: ArchiveError };

export type SourceAdapterPersistentStateStore = {
  load(): Promise<JsonObject | undefined>;
  save(state: JsonObject): Promise<void>;
};

/**
 * A formal archive request authored with the extension type owned by the
 * adapter's `extensionsSchema`. The Core validates the same JSON Schema before
 * writing; successful retries reuse their original archive revision.
 */
export type SourceAdapterArchiveSubmission<TExtensions extends object> = Omit<
  ArchiveSubmissionInput<TExtensions>,
  "requestId" | "binId" | "runId" | "sourceAdapterVersion" | "relations"
> & {
  readonly requestId?: string;
  readonly relations?: ArchiveSubmissionInput<TExtensions>["relations"];
};

/** Uploads media bytes to Binny and returns resource metadata for archive submission. */
export async function uploadArchiveResource(
  client: SourceAdapterApiClient,
  body: BodyInit,
  mediaType: string,
): Promise<ArchiveResourceUpload> {
  const requestInit: RequestInit & { duplex?: "half" } = { body };
  if (body instanceof ReadableStream) requestInit.duplex = "half";
  const response = await client.resources.$post(
    { header: { "content-type": mediaType } },
    { init: requestInit },
  );
  if (response.status === 201) {
    return { ok: true, resource: await response.json() };
  }
  const result = await response.json();
  return { ok: false, error: result.error };
}

/** Validates and resolves archived resource metadata, unchanged item states, and immutable media through Binny. */
export async function resolveArchiveResources(
  client: SourceAdapterApiClient,
  input: ArchiveResourceResolveRequest,
): Promise<ArchiveResourceResolveResult> {
  const response = await client.resources.resolve.$post({
    json: input,
  });
  if (response.status === 200) {
    return await response.json();
  }
  const result = await response.json();
  throw new SourceAdapterActionError({
    code: result.error.code,
    message: result.error.message,
    impact: "Archive resource validation did not complete.",
    ...(result.error.path === undefined ? {} : { path: result.error.path }),
    requiresHuman: false,
  });
}

export type ArchiveMediaPart = {
  readonly kind: "archive-media";
  readonly resourceId: string;
  readonly reference: string;
};

/** Creates an internal reference for inline media that is independent of the deployment URL. */
export function archivedMedia(
  resource: ArchiveResourceMetadata,
): ArchiveMediaPart {
  return {
    kind: "archive-media",
    resourceId: resource.resourceId,
    reference: `binny://resource/${resource.resourceId}`,
  };
}

/** Builds a deduplicated resource list from media embedded in the archived body. */
export function archiveBodyWithResources(
  parts: readonly (string | ArchiveMediaPart)[],
): {
  readonly content: string;
  readonly resources: readonly ArchiveResourceReference[];
} {
  const resourceIds = new Set<string>();
  let content = "";
  for (const part of parts) {
    if (typeof part === "string") {
      content += part;
    } else {
      content += part.reference;
      resourceIds.add(part.resourceId);
    }
  }
  return {
    content,
    resources: [...resourceIds].map((resourceId) => ({ resourceId })),
  };
}

/** Builds the resource list for versions that list attachments separately. */
export function archiveResourceManifest(
  resources: readonly ArchiveResourceMetadata[],
): readonly ArchiveResourceReference[] {
  return [...new Set(resources.map(({ resourceId }) => resourceId))].map(
    (resourceId) => ({ resourceId }),
  );
}

/** Describes the local Playwright connection the browser runtime provides to the source adapter. */
export const sourceAdapterBrowserConnectionSchema = z
  .object({
    protocol: z.literal("playwright"),
    endpoint: z.url(),
    playwrightVersion: z.string().min(1),
  })
  .strict();

export type SourceAdapterBrowserConnection = z.infer<
  typeof sourceAdapterBrowserConnectionSchema
>;

type SourceAdapterContextBase<TConfig, TExtensions extends object> = {
  readonly binId: string;
  readonly identityId: string;
  readonly runId: string;
  readonly referenceTime: string;
  readonly sourceAdapterVersion: string;
  readonly config: TConfig;
  readonly signal: AbortSignal;
  readonly browser?: SourceAdapterBrowserConnection;
  readonly sourceAccess?: SourceAccessClient;
  readonly persistentState?: SourceAdapterPersistentStateStore;
  readonly archive: {
    /**
     * Submit public source facts and adapter-declared extensions through the
     * Core archive API. Invalid values reject with `SourceAdapterActionError`
     * and do not create a successful commit.
     */
    submit(
      input: SourceAdapterArchiveSubmission<TExtensions>,
    ): Promise<ArchiveCommit>;
  };
  readonly resources: {
    upload(body: BodyInit, mediaType: string): Promise<ArchiveResourceUpload>;
    resolve(
      input: ArchiveResourceResolveRequest,
    ): Promise<ArchiveResourceResolveResult>;
  };
};

export type SourceAdapterContext<
  TConfig = unknown,
  TReport extends z.ZodType = never,
  TExtensions extends object = {},
> = SourceAdapterContextBase<TConfig, TExtensions> &
  ([TReport] extends [never]
    ? object
    : { readonly report: (report: z.input<TReport>) => Promise<void> });

/** Parses raw configuration or action parameters asynchronously with the native schema, including defaults, refinements, and transforms. */
export async function parseSourceAdapterInput<TSchema extends z.ZodType>(
  schema: TSchema,
  input: unknown,
) {
  return await schema.safeParseAsync(input);
}

export type SourceAdapterEnvironment = SourceAdapterManifest["environment"];

export type SourceAdapterAction<
  TConfig extends z.ZodType = z.ZodType,
  TParams extends z.ZodType = z.ZodType,
  TOutput extends z.ZodType = z.ZodType,
  TReport extends z.ZodType = never,
  TExtensions extends object = {},
> = {
  readonly description: string;
  readonly params: TParams;
  readonly output: TOutput;
  readonly execute: (
    context: SourceAdapterContext<z.output<TConfig>, TReport, TExtensions>,
    params: z.output<TParams>,
  ) => Promise<z.input<TOutput>>;
  readonly [sourceAdapterExtensionsType]: TExtensions;
} & ([TReport] extends [never] ? object : { readonly report: TReport });

declare const sourceAdapterExtensionsType: unique symbol;

/** Use the adapter-owned extension schema to type archive submissions in an action. */
export function defineSourceAdapterAction<
  TConfig extends z.ZodType,
  TExtensionsSchema extends z.ZodObject,
  TParams extends z.ZodType,
  TOutput extends z.ZodType,
>(
  configSchema: TConfig,
  extensionsSchema: TExtensionsSchema,
  action: {
    readonly description: string;
    readonly params: TParams;
    readonly output: TOutput;
    readonly execute: (
      context: SourceAdapterContext<
        z.output<TConfig>,
        never,
        z.output<TExtensionsSchema>
      >,
      params: z.output<TParams>,
    ) => Promise<z.input<TOutput>>;
  },
): SourceAdapterAction<
  TConfig,
  TParams,
  TOutput,
  never,
  z.output<TExtensionsSchema>
>;
export function defineSourceAdapterAction<
  TConfig extends z.ZodType,
  TExtensionsSchema extends z.ZodObject,
  TParams extends z.ZodType,
  TOutput extends z.ZodType,
  TReport extends z.ZodType,
>(
  configSchema: TConfig,
  extensionsSchema: TExtensionsSchema,
  action: {
    readonly description: string;
    readonly params: TParams;
    readonly output: TOutput;
    readonly report: TReport;
    readonly execute: (
      context: SourceAdapterContext<
        z.output<TConfig>,
        TReport,
        z.output<TExtensionsSchema>
      >,
      params: z.output<TParams>,
    ) => Promise<z.input<TOutput>>;
  },
): SourceAdapterAction<
  TConfig,
  TParams,
  TOutput,
  TReport,
  z.output<TExtensionsSchema>
>;
export function defineSourceAdapterAction(
  configSchema: z.ZodType,
  extensionsSchema: z.ZodObject,
  action: SourceAdapterActionRuntimeShape,
): SourceAdapterActionRuntimeShape {
  void configSchema;
  void extensionsSchema;
  return action;
}

type SourceAdapterActionRuntimeShape = {
  readonly description: string;
  readonly params: z.ZodType;
  readonly output: z.ZodType;
  readonly report?: z.ZodType;
  execute(context: SourceAdapterContext, params: unknown): Promise<unknown>;
};

const sourceAdapterActionErrorType = "binny.source-adapter-action-error";
export type SourceAdapterRunContext<
  TConfig = unknown,
  TReport extends z.ZodType = z.ZodType,
> = Omit<
  SourceAdapterContextBase<TConfig, {}>,
  | "archive"
  | "resources"
  | "binId"
  | "identityId"
  | "runId"
  | "sourceAdapterVersion"
> & {
  readonly binId: string;
  readonly identityId: string;
  readonly runId: string;
  readonly sourceAdapterVersion: string;
} & ([TReport] extends [never]
    ? object
    : { readonly report: (report: z.input<TReport>) => Promise<void> });

/** Preserves stable codes, impact, and suggested actions for submission failures or requests for manual intervention. */
export class SourceAdapterActionError extends Error {
  readonly type = sourceAdapterActionErrorType;
  readonly failure: ManualRunFailure;
  readonly completedScopes: readonly string[];

  constructor(
    failure: ManualRunFailure,
    completedScopes: readonly string[] = [],
  ) {
    super(failure.message);
    this.name = "SourceAdapterActionError";
    this.failure = failure;
    this.completedScopes = [...completedScopes];
  }
}

/** Recognizes this SDK error across separate dependency trees and validates its public failure shape. */
export function isSourceAdapterActionError(
  error: unknown,
): error is SourceAdapterActionError {
  if (
    typeof error !== "object" ||
    error === null ||
    !("type" in error) ||
    error.type !== sourceAdapterActionErrorType ||
    !("failure" in error)
  ) {
    return false;
  }
  return manualRunFailureSchema.safeParse(error.failure).success;
}

export function sourceAdapterActionError(
  failure: ManualRunFailure,
  completedScopes: readonly string[] = [],
): SourceAdapterActionError {
  return new SourceAdapterActionError(failure, completedScopes);
}

/**
 * Validates that the browser runtime provided a Playwright connection matching
 * the adapter's expected Playwright protocol version, throwing a locatable
 * `SourceAdapterActionError` when missing or mismatched.
 */
export function requirePlaywrightBrowserConnection(
  connection: SourceAdapterBrowserConnection | undefined,
  expectedPlaywrightVersion: string,
): SourceAdapterBrowserConnection {
  if (expectedPlaywrightVersion.trim().length === 0) {
    throw new Error(
      "Expected Playwright protocol version must be a non-empty string.",
    );
  }
  if (connection === undefined || connection.protocol !== "playwright") {
    throw sourceAdapterActionError({
      code: "browser_connection_unavailable",
      message: "The browser runtime did not provide a Playwright connection.",
      impact: "This action did not connect to the browser runtime.",
      path: ["browser"],
      stage: "connecting-browser",
      requiresHuman: false,
    });
  }
  if (connection.playwrightVersion !== expectedPlaywrightVersion) {
    throw sourceAdapterActionError({
      code: "browser_playwright_version_mismatch",
      message: `Browser runtime Playwright protocol version mismatch: runtime advertised "${connection.playwrightVersion}", but this source adapter expects "${expectedPlaywrightVersion}".`,
      impact:
        "This action did not connect to the browser runtime because the Playwright protocol versions differ.",
      path: ["browser", "playwrightVersion"],
      stage: "connecting-browser",
      requiresHuman: false,
    });
  }
  return connection;
}

/** Provides actions with formal API archive submission capabilities bound to run/bin/version. */
export function createSourceAdapterContext<
  TConfig,
  TExtensionsSchema extends z.ZodObject,
  TReport extends z.ZodType = z.ZodType,
>(
  client: SourceAdapterApiClient,
  context: SourceAdapterRunContext<TConfig, TReport>,
  extensionsSchema: TExtensionsSchema,
): SourceAdapterContext<TConfig, TReport, z.output<TExtensionsSchema>> {
  // The schema is passed at runtime so the context's submit type has one
  // explicit owner. Core performs value validation from its manifest schema.
  void extensionsSchema;
  const { browser, ...runContext } = context;
  return {
    ...runContext,
    ...(browser === undefined ? {} : { browser }),
    archive: {
      async submit(input) {
        const response = await client.archives.$post(
          {
            json: {
              ...input,
              relations: input.relations ?? [],
              requestId: input.requestId ?? randomUUID(),
              binId: context.binId,
              runId: context.runId,
              sourceAdapterVersion: context.sourceAdapterVersion,
            },
          },
          { init: { signal: context.signal } },
        );
        switch (response.status) {
          case 201:
            return await response.json();
          case 400:
          case 404:
          case 409:
          case 503: {
            const result = await response.json();
            throw new SourceAdapterActionError({
              code: result.error.code,
              message: result.error.message,
              impact: "The submitted material was not archived.",
              ...(result.error.path === undefined
                ? {}
                : { path: result.error.path }),
              requiresHuman: false,
            });
          }
        }
        throw new Error(
          "The archive service returned an unexpected submission status.",
        );
      },
    },
    resources: {
      upload(body, mediaType) {
        return uploadArchiveResource(client, body, mediaType);
      },
      resolve(input) {
        return resolveArchiveResources(client, {
          binId: input.binId ?? context.binId,
          ...input,
        });
      },
    },
  } as SourceAdapterContext<TConfig, TReport, z.output<TExtensionsSchema>>;
}

/** Adapter-declared relation role exposed for on-demand archive search expansion. */
export type SourceAdapterSearchRelationDeclaration = {
  readonly relationName: string;
  readonly direction: "incoming" | "outgoing";
  readonly description?: string;
};

export interface SourceAdapterDefinition<
  TConfig extends z.ZodType = z.ZodType,
  TExtensionsSchema extends z.ZodObject = z.ZodObject,
  TActions extends Readonly<
    Record<string, SourceAdapterActionShape<z.output<TExtensionsSchema>>>
  > & {
    readonly check: SourceAdapterActionShape<z.output<TExtensionsSchema>>;
    readonly collect: SourceAdapterActionShape<z.output<TExtensionsSchema>>;
  } = Readonly<
    Record<string, SourceAdapterActionShape<z.output<TExtensionsSchema>>>
  > & {
    readonly check: SourceAdapterActionShape<z.output<TExtensionsSchema>>;
    readonly collect: SourceAdapterActionShape<z.output<TExtensionsSchema>>;
  },
> {
  readonly id: string;
  readonly version: string;
  readonly description?: string;
  readonly environment: SourceAdapterEnvironment;
  readonly configSchema: TConfig;
  /** Owns extension values accepted by every action's archive context. */
  readonly extensionsSchema: TExtensionsSchema;
  readonly searchRelations?: Readonly<
    Record<string, SourceAdapterSearchRelationDeclaration>
  >;
  readonly stateSchema?: z.ZodType;
  readonly stateSnapshotSchema?: z.ZodType;
  readonly actions: TActions;
}

type TypedSourceAdapterActions<
  TConfig extends z.ZodType,
  TExtensionsSchema extends z.ZodObject,
  TActions extends Readonly<
    Record<string, SourceAdapterActionShape<z.output<TExtensionsSchema>>>
  > & {
    readonly check: SourceAdapterActionShape<z.output<TExtensionsSchema>>;
    readonly collect: SourceAdapterActionShape<z.output<TExtensionsSchema>>;
  },
> = {
  readonly [Name in keyof TActions]: SourceAdapterAction<
    TConfig,
    TActions[Name]["params"],
    TActions[Name]["output"],
    TActions[Name] extends { readonly report: infer TReport extends z.ZodType }
      ? TReport
      : never,
    z.output<TExtensionsSchema>
  >;
};

type SourceAdapterActionSchema<TExtensions extends object> = {
  readonly description: string;
  readonly params: z.ZodType;
  readonly output: z.ZodType;
  readonly report?: z.ZodType;
  readonly [sourceAdapterExtensionsType]: TExtensions;
};

type SourceAdapterActionShape<TExtensions extends object> =
  SourceAdapterActionSchema<TExtensions> & SourceAdapterActionRuntimeShape;

export function defineSourceAdapter<
  TConfig extends z.ZodType,
  TExtensionsSchema extends z.ZodObject,
  TActions extends Readonly<
    Record<string, SourceAdapterActionShape<z.output<TExtensionsSchema>>>
  > & {
    readonly check: SourceAdapterActionShape<z.output<TExtensionsSchema>>;
    readonly collect: SourceAdapterActionShape<z.output<TExtensionsSchema>>;
  },
>(definition: {
  readonly id: string;
  readonly version: string;
  readonly description?: string;
  readonly environment: SourceAdapterEnvironment;
  readonly configSchema: TConfig;
  /** This strict object schema owns the values accepted under `extensions`. */
  readonly extensionsSchema: TExtensionsSchema;
  readonly searchRelations?: Readonly<
    Record<string, SourceAdapterSearchRelationDeclaration>
  >;
  readonly stateSchema?: z.ZodType;
  readonly stateSnapshotSchema?: z.ZodType;
  readonly actions: TActions &
    TypedSourceAdapterActions<TConfig, TExtensionsSchema, TActions>;
}): SourceAdapterDefinition<
  TConfig,
  TExtensionsSchema,
  TActions & TypedSourceAdapterActions<TConfig, TExtensionsSchema, TActions>
> {
  return definition;
}

const searchSummaryMetaKey = "x-binny-search-summary";
const summarySegmentPattern = /^[A-Za-z0-9_-]+$/u;
const maxSummaryDepth = 8;

/**
 * Mark a scalar or scalar-array extension property to be included by default in
 * archive search match summaries.
 */
export function searchSummaryField<TSchema extends z.ZodType>(
  schema: TSchema,
): TSchema {
  return schema.meta({ [searchSummaryMetaKey]: true });
}

function isPlainSchemaRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasSummaryMarker(node: Record<string, unknown>): boolean {
  if (node[searchSummaryMetaKey] === true) return true;
  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = node[key];
    if (
      Array.isArray(branches) &&
      branches.some(
        (branch) =>
          isPlainSchemaRecord(branch) && branch[searchSummaryMetaKey] === true,
      )
    ) {
      return true;
    }
  }
  return false;
}

function markSummaryNodeConsumed(
  node: Record<string, unknown>,
  consumedNodes: WeakSet<object>,
): void {
  if (node[searchSummaryMetaKey] === true) {
    consumedNodes.add(node);
  }
  for (const key of ["anyOf", "oneOf"] as const) {
    const branches = node[key];
    if (!Array.isArray(branches)) continue;
    for (const branch of branches) {
      if (
        isPlainSchemaRecord(branch) &&
        branch[searchSummaryMetaKey] === true
      ) {
        consumedNodes.add(branch);
      }
    }
  }
}

function resolveFixedObjectSchemaNode(
  node: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (node.type === "object") return node;
  if (Array.isArray(node.type)) {
    const nonNull = node.type.filter((entry) => entry !== "null");
    if (nonNull.length === 1 && nonNull[0] === "object") return node;
    return undefined;
  }
  const branches = node.anyOf ?? node.oneOf;
  if (Array.isArray(branches)) {
    const nonNullBranches = branches.filter(
      (branch): branch is Record<string, unknown> =>
        isPlainSchemaRecord(branch) && branch.type !== "null",
    );
    if (nonNullBranches.length === 1) {
      return resolveFixedObjectSchemaNode(nonNullBranches[0]!);
    }
  }
  return undefined;
}

function collectMarkedSummaryPaths(
  node: Record<string, unknown>,
  segments: readonly string[],
  collected: string[],
  consumedNodes: WeakSet<object>,
): void {
  const objectNode = resolveFixedObjectSchemaNode(node);
  if (objectNode === undefined || !isPlainSchemaRecord(objectNode.properties)) {
    return;
  }
  for (const [key, property] of Object.entries(objectNode.properties)) {
    if (!isPlainSchemaRecord(property)) continue;
    const nextSegments = [...segments, key];
    if (hasSummaryMarker(property)) {
      if (
        nextSegments.length > maxSummaryDepth ||
        nextSegments.some(
          (segment) =>
            segment.length === 0 ||
            segment.length > 64 ||
            !summarySegmentPattern.test(segment),
        )
      ) {
        throw new Error(
          `Invalid search summary field path "${nextSegments.join(".")}".`,
        );
      }
      markSummaryNodeConsumed(property, consumedNodes);
      collected.push(nextSegments.join("."));
      continue;
    }
    if (nextSegments.length < maxSummaryDepth) {
      collectMarkedSummaryPaths(
        property,
        nextSegments,
        collected,
        consumedNodes,
      );
    }
  }
}

function stripSummaryMarkers(
  value: unknown,
  consumedNodes: WeakSet<object>,
): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => stripSummaryMarkers(entry, consumedNodes));
  }
  if (!isPlainSchemaRecord(value)) return value;
  if (Object.hasOwn(value, searchSummaryMetaKey) && !consumedNodes.has(value)) {
    throw new Error(
      "searchSummaryField can only mark scalar or scalar-array properties on a fixed object path up to depth 8.",
    );
  }
  const result: Record<string, unknown> = {};
  for (const [key, nested] of Object.entries(value)) {
    if (key === searchSummaryMetaKey) continue;
    result[key] = stripSummaryMarkers(nested, consumedNodes);
  }
  return result;
}

function extractAndStripSearchSummaryFields(
  rawExtensionsSchema: Record<string, unknown>,
): {
  readonly extensionsSchema: Record<string, unknown>;
  readonly searchSummaryFields: readonly string[];
} {
  const searchSummaryFields: string[] = [];
  const consumedNodes = new WeakSet<object>();
  collectMarkedSummaryPaths(
    rawExtensionsSchema,
    [],
    searchSummaryFields,
    consumedNodes,
  );
  const extensionsSchema = stripSummaryMarkers(
    rawExtensionsSchema,
    consumedNodes,
  ) as Record<string, unknown>;
  if (searchSummaryFields.length > 0) {
    const issues = validateSourceAdapterSummaryFields(
      extensionsSchema,
      searchSummaryFields,
    );
    if (issues.length > 0) {
      throw new Error(issues[0]!.message);
    }
  }
  return { extensionsSchema, searchSummaryFields };
}

export function sourceAdapterManifest(
  definition: SourceAdapterDefinition,
): SourceAdapterManifest {
  const manifestAction = (action: SourceAdapterActionRuntimeShape) => ({
    description: action.description,
    params: z.toJSONSchema(action.params, { io: "input" }),
    output: z.toJSONSchema(action.output, { io: "output" }),
    ...(action.report === undefined
      ? {}
      : { report: z.toJSONSchema(action.report, { io: "output" }) }),
  });
  const actions = Object.fromEntries(
    Object.entries(definition.actions).map(([name, action]) => [
      name,
      manifestAction(action),
    ]),
  );
  const actionsWithRequiredActions = Object.assign(actions, {
    check: manifestAction(definition.actions.check),
    collect: manifestAction(definition.actions.collect),
  });
  const rawExtensionsSchema = z.toJSONSchema(
    definition.extensionsSchema.strict(),
    { io: "input" },
  ) as Record<string, unknown>;
  const { extensionsSchema, searchSummaryFields } =
    extractAndStripSearchSummaryFields(rawExtensionsSchema);
  const searchRelations =
    definition.searchRelations !== undefined &&
    Object.keys(definition.searchRelations).length > 0
      ? sourceAdapterSearchRelationsMapSchema.parse(definition.searchRelations)
      : undefined;

  return {
    id: definition.id,
    version: definition.version,
    ...(definition.description === undefined
      ? {}
      : { description: definition.description }),
    environment: definition.environment,
    configSchema: z.toJSONSchema(definition.configSchema, { io: "input" }),
    extensionsSchema,
    ...(searchSummaryFields.length === 0 ? {} : { searchSummaryFields }),
    ...(searchRelations === undefined ? {} : { searchRelations }),
    ...(definition.stateSchema === undefined
      ? {}
      : {
          stateSchema: z.toJSONSchema(definition.stateSchema, { io: "output" }),
        }),
    ...(definition.stateSnapshotSchema === undefined
      ? {}
      : {
          stateSnapshotSchema: z.toJSONSchema(definition.stateSnapshotSchema, {
            io: "output",
          }),
        }),
    actions: actionsWithRequiredActions,
  };
}
