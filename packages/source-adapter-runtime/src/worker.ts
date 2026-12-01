import { randomUUID } from "node:crypto";
import { pathToFileURL } from "node:url";

import { createApiClient } from "@binny/api/client";
import {
  archiveJsonValueSchema,
  jsonObjectSchema,
  manualRunExecutionSchema,
  type JsonObject,
  type ManualRunCompletion,
  type ManualRunExecution,
} from "@binny/contracts";
import {
  classifyAbortCause,
  createActionCancelledReason,
  createSourceAdapterContext,
  parseSourceAdapterInput,
  readFailureDiagnosticContext,
  sourceAdapterManifest,
  isSourceAdapterActionError,
  createSourceAccessClient,
  sourceAccessConfigFromAdapterConfig,
  sourceAdapterActionError,
  SourceAccessDeadlineExceededError,
  SourceAccessStateUnavailableError,
  type SourceAccessAcquireInput,
  type SourceAccessLease,
  type SourceAccessResponse,
  type SourceAccessResponseObservation,
  type SourceAccessTransport,
  type SourceAdapterDefinition,
} from "@binny/source-adapter-sdk";
import {
  sourceAdapterBrowserConnectionSchema,
  type SourceAdapterBrowserConnection,
} from "@binny/source-adapter-sdk";

const sourceAdapterPath =
  process.env.BINNY_SOURCE_ADAPTER_ENTRY ?? "/app/dist/index.js";
const apiUrl = process.env.BINNY_API_URL;
if (apiUrl === undefined)
  throw new Error("Set BINNY_API_URL so the worker can connect to Binny.");

const importedSourceAdapter = (await import(
  pathToFileURL(sourceAdapterPath).href
)) as {
  readonly default?: SourceAdapterDefinition;
  readonly sourceAdapter?: SourceAdapterDefinition;
};
const loadedSourceAdapter =
  importedSourceAdapter.default ?? importedSourceAdapter.sourceAdapter;
if (loadedSourceAdapter === undefined)
  throw new Error(
    `Source adapter module ${sourceAdapterPath} must export either default or sourceAdapter.`,
  );
const activeSourceAdapter: SourceAdapterDefinition = loadedSourceAdapter;

const largePayloadInternalTimeoutMs = 60_000;
const defaultInternalTimeoutMs = 15_000;

function internalApiTimeoutMs(input: Parameters<typeof fetch>[0]): number {
  const rawUrl =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : input.url;
  const pathname = new URL(rawUrl, apiUrl).pathname;
  if (
    pathname === "/resources" ||
    pathname.startsWith("/resources/") ||
    pathname === "/archives" ||
    pathname.startsWith("/archives/")
  ) {
    return largePayloadInternalTimeoutMs;
  }
  return defaultInternalTimeoutMs;
}

const client = createApiClient(apiUrl, {
  fetch: (input, init) => {
    const timeout = AbortSignal.timeout(internalApiTimeoutMs(input));
    const signal =
      init?.signal == null ? timeout : AbortSignal.any([init.signal, timeout]);
    return fetch(input, { ...init, signal });
  },
});
let cancelled = false;
let actionAbort: AbortController | undefined;
type PendingSourceAccess = {
  readonly resolve: (value?: unknown) => void;
  readonly reject: (error: unknown) => void;
};
type PendingAdapterState = {
  readonly resolve: (value?: JsonObject) => void;
  readonly reject: (error: unknown) => void;
};
const pendingSourceAccess = new Map<string, PendingSourceAccess>();
const pendingAdapterState = new Map<string, PendingAdapterState>();

function decodeMessage(value: unknown): unknown {
  if (typeof value !== "string") return value;
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return undefined;
  }
}

function hasErrorCode(error: unknown, code: string): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === code
  );
}

const sourceAccessTransport: SourceAccessTransport = {
  acquire(input: SourceAccessAcquireInput, signal: AbortSignal) {
    const requestId = randomUUID();
    return new Promise<SourceAccessLease>((resolve, reject) => {
      if (signal.aborted) {
        reject(signal.reason ?? new DOMException("Canceled", "AbortError"));
        return;
      }
      const abort = () => {
        pendingSourceAccess.delete(requestId);
        void send({ type: "source-access-cancel", requestId });
        reject(signal.reason ?? new DOMException("Canceled", "AbortError"));
      };
      pendingSourceAccess.set(requestId, {
        resolve: (lease) => {
          signal.removeEventListener("abort", abort);
          if (
            typeof lease !== "object" ||
            lease === null ||
            !("leaseId" in lease) ||
            typeof lease.leaseId !== "string" ||
            !("waitedMs" in lease) ||
            typeof lease.waitedMs !== "number" ||
            !Number.isSafeInteger(lease.waitedMs) ||
            lease.waitedMs < 0
          ) {
            reject(new Error("The runtime returned no source access permit."));
          } else {
            resolve({ leaseId: lease.leaseId, waitedMs: lease.waitedMs });
          }
        },
        reject: (error) => {
          signal.removeEventListener("abort", abort);
          reject(error);
        },
      });
      signal.addEventListener("abort", abort, { once: true });
      void send({ type: "source-access-acquire", requestId, input }).catch(
        (error: unknown) => {
          pendingSourceAccess.delete(requestId);
          signal.removeEventListener("abort", abort);
          reject(error);
        },
      );
    });
  },
  release(leaseId) {
    const requestId = randomUUID();
    return new Promise<void>((resolve, reject) => {
      pendingSourceAccess.set(requestId, {
        resolve: () => resolve(),
        reject,
      });
      void send({ type: "source-access-release", requestId, leaseId }).catch(
        (error: unknown) => {
          pendingSourceAccess.delete(requestId);
          reject(error);
        },
      );
    });
  },
  observeResponse(
    input: SourceAccessAcquireInput,
    response: SourceAccessResponse,
  ): Promise<SourceAccessResponseObservation> {
    const requestId = randomUUID();
    return new Promise((resolve, reject) => {
      pendingSourceAccess.set(requestId, {
        resolve(value) {
          if (
            typeof value !== "object" ||
            value === null ||
            !("status" in value) ||
            (value.status !== 429 && value.status !== 503) ||
            !("observedAtEpochMs" in value) ||
            typeof value.observedAtEpochMs !== "number" ||
            !Number.isSafeInteger(value.observedAtEpochMs) ||
            !("outcome" in value) ||
            (value.outcome !== "cooled" &&
              value.outcome !== "missing" &&
              value.outcome !== "invalid" &&
              value.outcome !== "past") ||
            ("cooldownUntilEpochMs" in value &&
              (typeof value.cooldownUntilEpochMs !== "number" ||
                !Number.isSafeInteger(value.cooldownUntilEpochMs)))
          ) {
            reject(
              new Error(
                "The runtime returned an invalid source cooldown observation.",
              ),
            );
            return;
          }
          resolve(value as SourceAccessResponseObservation);
        },
        reject,
      });
      void send({
        type: "source-access-response",
        requestId,
        input,
        response,
      }).catch((error: unknown) => {
        pendingSourceAccess.delete(requestId);
        reject(error);
      });
    });
  },
};

function requestAdapterState(
  runId: string,
  type: "adapter-state-load" | "adapter-state-save",
  state?: JsonObject,
): Promise<JsonObject | undefined> {
  const requestId = randomUUID();
  return new Promise((resolve, reject) => {
    pendingAdapterState.set(requestId, { resolve, reject });
    void send({
      type,
      requestId,
      runId,
      ...(state === undefined ? {} : { state }),
    }).catch((error: unknown) => {
      pendingAdapterState.delete(requestId);
      reject(error);
    });
  });
}

process.on("message", (value: unknown) => {
  const message = decodeMessage(value);
  if (typeof message !== "object" || message === null || !("type" in message))
    return;
  const record = message as Record<string, unknown>;
  if (typeof record.requestId !== "string") return;
  if (record.type === "source-access-granted") {
    const pending = pendingSourceAccess.get(record.requestId);
    if (pending === undefined) {
      if (typeof record.leaseId === "string")
        void send({
          type: "source-access-release",
          requestId: randomUUID(),
          leaseId: record.leaseId,
        });
      return;
    }
    pendingSourceAccess.delete(record.requestId);
    if (
      typeof record.leaseId !== "string" ||
      typeof record.waitedMs !== "number" ||
      !Number.isSafeInteger(record.waitedMs) ||
      record.waitedMs < 0
    ) {
      pending.reject(
        new Error("The runtime returned an invalid source access permit."),
      );
      return;
    }
    pending.resolve({ leaseId: record.leaseId, waitedMs: record.waitedMs });
    return;
  }
  if (record.type === "source-access-released") {
    const pending = pendingSourceAccess.get(record.requestId);
    if (pending === undefined) return;
    pendingSourceAccess.delete(record.requestId);
    pending.resolve();
    return;
  }
  if (record.type === "source-access-response-recorded") {
    const pending = pendingSourceAccess.get(record.requestId);
    if (pending === undefined) return;
    pendingSourceAccess.delete(record.requestId);
    pending.resolve(record.observation);
    return;
  }
  if (record.type === "source-access-rejected") {
    const pending = pendingSourceAccess.get(record.requestId);
    if (pending === undefined) return;
    pendingSourceAccess.delete(record.requestId);
    pending.reject(
      record.code === "source_access_state_unavailable"
        ? new SourceAccessStateUnavailableError()
        : record.code === "source_access_deadline_exceeded"
          ? new SourceAccessDeadlineExceededError({
              ...(record.waitReason === "source_cooldown" ||
              record.waitReason === "pacing_interval" ||
              record.waitReason === "concurrency"
                ? { waitReason: record.waitReason }
                : {}),
              ...(typeof record.notBeforeEpochMs === "number"
                ? { notBeforeEpochMs: record.notBeforeEpochMs }
                : {}),
              ...(record.cooldownStatus === 429 || record.cooldownStatus === 503
                ? { cooldownStatus: record.cooldownStatus }
                : {}),
              ...(typeof record.retryAfter === "string"
                ? { retryAfter: record.retryAfter }
                : {}),
            })
          : new Error(
              typeof record.message === "string"
                ? record.message
                : "The source admission request failed.",
            ),
    );
    return;
  }
  if (record.type === "adapter-state-loaded") {
    const pending = pendingAdapterState.get(record.requestId);
    if (pending === undefined) return;
    pendingAdapterState.delete(record.requestId);
    if (record.state === undefined) {
      pending.resolve(undefined);
      return;
    }
    const state = jsonObjectSchema.safeParse(record.state);
    if (!state.success) {
      pending.reject(
        new Error("The runtime returned invalid source adapter state."),
      );
      return;
    }
    pending.resolve(state.data);
    return;
  }
  if (record.type === "adapter-state-saved") {
    const pending = pendingAdapterState.get(record.requestId);
    if (pending === undefined) return;
    pendingAdapterState.delete(record.requestId);
    pending.resolve();
    return;
  }
  if (record.type === "adapter-state-rejected") {
    const pending = pendingAdapterState.get(record.requestId);
    if (pending === undefined) return;
    pendingAdapterState.delete(record.requestId);
    const error = new Error(
      typeof record.message === "string"
        ? record.message
        : "Source adapter state is unavailable.",
    );
    if (record.code === "runtime_owner_mismatch") {
      (error as { code?: string }).code = "runtime_owner_mismatch";
    }
    pending.reject(error);
  }
});

process.once("SIGTERM", () => {
  cancelled = true;
  actionAbort?.abort(createActionCancelledReason());
});

function sanitizeFailureText(value: string, fallback: string): string {
  const cleaned = value.replaceAll("\u0000", "").trim();
  return cleaned.length > 0 ? cleaned : fallback;
}

function failureFrom(error: unknown, signal?: AbortSignal) {
  if (isSourceAdapterActionError(error)) {
    if (cancelled && error.failure.abortCause === undefined) {
      return {
        ...error.failure,
        abortCause: "user_cancelled" as const,
      };
    }
    return error.failure;
  }
  if (error instanceof SourceAccessStateUnavailableError) {
    return {
      code: error.code,
      message: error.message,
      impact: "This run made no source requests.",
      requiresHuman: false,
    } as const;
  }
  const diagnostic = readFailureDiagnosticContext(error);
  const abortCause =
    diagnostic.abortCause ??
    classifyAbortCause({ error, signal, userCancelled: cancelled });
  const rawMessage = error instanceof Error ? error.message : "";
  const diagnosticFields = {
    ...(diagnostic.stage === undefined ? {} : { stage: diagnostic.stage }),
    ...(diagnostic.target === undefined ? {} : { target: diagnostic.target }),
    ...(abortCause === undefined ? {} : { abortCause }),
  };

  if (abortCause === "user_cancelled") {
    return {
      code: "source_adapter_action_cancelled",
      message: "Source adapter action was cancelled.",
      impact: "This run did not complete.",
      requiresHuman: false,
      ...diagnosticFields,
    } as const;
  }
  if (abortCause === "action_budget_exhausted") {
    return {
      code: "source_access_budget_exhausted",
      message: sanitizeFailureText(
        rawMessage,
        "Source access budget exhausted.",
      ),
      impact: "This run did not complete.",
      requiresHuman: false,
      ...diagnosticFields,
    } as const;
  }
  if (abortCause === "source_request_timeout") {
    return {
      code: "source_request_timeout",
      message: sanitizeFailureText(rawMessage, "Source request timed out."),
      impact: "This run did not complete.",
      requiresHuman: false,
      ...diagnosticFields,
    } as const;
  }
  if (abortCause === "unknown") {
    return {
      code: "source_adapter_execution_failed",
      message: sanitizeFailureText(
        rawMessage,
        "Source request was aborted for an unknown reason.",
      ),
      impact: "This run did not complete.",
      requiresHuman: false,
      ...diagnosticFields,
    } as const;
  }
  return {
    code: "source_adapter_execution_failed",
    message: sanitizeFailureText(
      rawMessage,
      "Source adapter action execution failed.",
    ),
    impact: "This run did not complete.",
    requiresHuman: false,
    ...diagnosticFields,
  } as const;
}

async function executeRun(
  run: ManualRunExecution,
  browser: SourceAdapterBrowserConnection | undefined,
  runtimeId: string,
  _ownerGeneration: string,
): Promise<ManualRunCompletion> {
  const manifest = sourceAdapterManifest(activeSourceAdapter);
  const action = activeSourceAdapter.actions[run.action];
  if (
    run.sourceAdapterId !== manifest.id ||
    run.sourceAdapterVersion !== manifest.version ||
    action === undefined
  ) {
    return {
      status: "failed",
      completedScopes: [],
      error: {
        code: "source_adapter_version_unavailable",
        message:
          "The source adapter version or action required by this run is unavailable in the runtime.",
        impact: "This run did not execute.",
        requiresHuman: false,
      },
    };
  }

  const configured = await parseSourceAdapterInput(
    activeSourceAdapter.configSchema,
    run.config,
  );
  if (!configured.success) {
    const issue = configured.error.issues[0];
    return {
      status: "failed",
      completedScopes: [],
      error: {
        code: "invalid_configuration",
        message:
          "The configuration for this run does not match the current source adapter's schema.",
        impact: "This run did not execute.",
        ...(issue === undefined
          ? {}
          : {
              path: issue.path.map((part) =>
                typeof part === "symbol" ? String(part) : part,
              ),
            }),
        requiresHuman: false,
      },
    };
  }

  const parsed = await parseSourceAdapterInput(action.params, run.params);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return {
      status: "failed",
      completedScopes: [],
      error: {
        code: "invalid_action_parameters",
        message:
          "The action parameters for this run do not match the current runtime's schema.",
        impact: "This run did not execute.",
        ...(issue === undefined
          ? {}
          : {
              path: issue.path.map((part) =>
                typeof part === "symbol" ? String(part) : part,
              ),
            }),
        requiresHuman: false,
      },
    };
  }

  actionAbort = new AbortController();
  if (cancelled) actionAbort.abort(createActionCancelledReason());
  try {
    const accessDeclarations = sourceAccessConfigFromAdapterConfig(
      configured.data,
    );
    const sourceAccess =
      accessDeclarations === undefined
        ? undefined
        : createSourceAccessClient({
            runId: run.runId,
            signal: actionAbort.signal,
            declarations: accessDeclarations,
            transport: sourceAccessTransport,
          });
    const context = {
      binId: run.binId,
      identityId: run.identityId,
      runId: run.runId,
      referenceTime: run.referenceTime,
      sourceAdapterVersion: run.sourceAdapterVersion,
      config: configured.data,
      signal: actionAbort.signal,
      ...(browser === undefined ? {} : { browser }),
      ...(sourceAccess === undefined ? {} : { sourceAccess }),
      persistentState: {
        async load() {
          return await requestAdapterState(run.runId, "adapter-state-load");
        },
        async save(state: JsonObject) {
          await requestAdapterState(run.runId, "adapter-state-save", state);
        },
      },
      report: async (value: unknown) => {
        if (action.report === undefined) {
          throw sourceAdapterActionError({
            code: "action_report_not_declared",
            message:
              "The source adapter tried to update a run report the action does not declare.",
            impact: "The run report was not updated.",
            requiresHuman: false,
          });
        }

        const parsedReport = await parseSourceAdapterInput(
          action.report,
          value,
        );
        if (!parsedReport.success) {
          const issue = parsedReport.error.issues[0];
          throw sourceAdapterActionError({
            code: "invalid_action_report",
            message:
              "The source adapter's run report does not match the action's schema.",
            impact: "The run report was not updated.",
            ...(issue === undefined
              ? {}
              : {
                  path: issue.path.map((part) =>
                    typeof part === "symbol" ? String(part) : part,
                  ),
                }),
            requiresHuman: false,
          });
        }

        const jsonReport = jsonObjectSchema.safeParse(parsedReport.data);
        if (!jsonReport.success) {
          throw sourceAdapterActionError({
            code: "invalid_action_report",
            message:
              "The source adapter's run report cannot be represented as a JSON object.",
            impact: "The run report was not updated.",
            requiresHuman: false,
          });
        }

        const response = await client.bins[":binId"].runtime.runs[
          ":runId"
        ].report.$post({
          param: { binId: run.binId, runId: run.runId },
          json: { runtimeId, report: jsonReport.data },
        });
        if (response.status === 200) return;
        if (
          response.status === 400 ||
          response.status === 404 ||
          response.status === 409
        ) {
          const result = await response.json();
          throw sourceAdapterActionError({
            code: result.error.code,
            message: result.error.message,
            impact: "The run report was not updated.",
            requiresHuman: false,
          });
        }
        throw new Error(
          "The run report service returned an unexpected status.",
        );
      },
    };
    const result = await action.execute(
      createSourceAdapterContext(
        client,
        context,
        activeSourceAdapter.extensionsSchema,
      ),
      parsed.data,
    );
    const checked = action.output.safeParse(result);
    if (!checked.success) {
      return {
        status: "failed",
        completedScopes: [],
        error: {
          code: "invalid_action_output",
          message:
            "The source adapter's output does not match the action's schema.",
          impact:
            "This run failed. Previously submitted material remains archived.",
          requiresHuman: false,
        },
      };
    }
    const jsonOutput = archiveJsonValueSchema.safeParse(checked.data);
    if (!jsonOutput.success) {
      return {
        status: "failed",
        completedScopes: [],
        error: {
          code: "invalid_action_output",
          message:
            "The source adapter's action output cannot be represented as JSON.",
          impact:
            "This run failed. Previously submitted material remains archived.",
          requiresHuman: false,
        },
      };
    }
    return { status: "completed", output: jsonOutput.data };
  } catch (error) {
    if (
      hasErrorCode(error, "runtime_owner_mismatch") ||
      (error instanceof Error && error.message === "runtime_owner_mismatch")
    ) {
      throw error;
    }
    const completedScopes =
      isSourceAdapterActionError(error) && Array.isArray(error.completedScopes)
        ? error.completedScopes.filter(
            (scope): scope is string => typeof scope === "string",
          )
        : [];
    return {
      status: "failed",
      completedScopes,
      error: failureFrom(error, actionAbort.signal),
    };
  }
}

function send(message: unknown): Promise<void> {
  return new Promise((resolve, reject) => {
    if (process.send === undefined) {
      reject(new Error("The worker has no IPC channel to the controller."));
      return;
    }
    process.send(JSON.stringify(message), (error) =>
      error === null || error === undefined ? resolve() : reject(error),
    );
  });
}

process.once("message", (value: unknown) => {
  void (async () => {
    let decoded: unknown = value;
    if (typeof value === "string") {
      try {
        decoded = JSON.parse(value) as unknown;
      } catch {
        decoded = undefined;
      }
    }
    const message =
      typeof decoded === "object" && decoded !== null
        ? (decoded as {
            readonly type?: unknown;
            readonly runtimeId?: unknown;
            readonly ownerGeneration?: unknown;
            readonly run?: unknown;
            readonly browser?: unknown;
          })
        : undefined;
    const checked = manualRunExecutionSchema.safeParse(message?.run);
    const runtimeId =
      typeof message?.runtimeId === "string" && message.runtimeId.length > 0
        ? message.runtimeId
        : process.env.BINNY_RUNTIME_ID;
    const ownerGeneration =
      typeof message?.ownerGeneration === "string" &&
      message.ownerGeneration.length > 0
        ? message.ownerGeneration
        : (process.env.BINNY_RUNTIME_OWNER_GENERATION ?? "0");
    const checkedBrowser =
      message?.browser === undefined
        ? undefined
        : sourceAdapterBrowserConnectionSchema.safeParse(message.browser);
    if (
      message?.type !== "execute" ||
      !checked.success ||
      runtimeId === undefined ||
      (message.browser !== undefined && !checkedBrowser?.success) ||
      (activeSourceAdapter.environment.browser.required &&
        !checkedBrowser?.success)
    ) {
      await send({
        type: "completion",
        completion: {
          status: "failed",
          completedScopes: [],
          error: {
            code: "invalid_worker_input",
            message: "The controller sent invalid run data.",
            impact: "This run did not execute.",
            requiresHuman: false,
          },
        },
      });
    } else {
      const completion = await executeRun(
        checked.data,
        checkedBrowser?.success === true ? checkedBrowser.data : undefined,
        runtimeId,
        ownerGeneration,
      );
      await send({ type: "completion", completion });
    }
    process.disconnect?.();
  })().catch((error: unknown) => {
    process.stderr.write(
      `The worker could not send its result: ${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 1;
    process.disconnect?.();
  });
});

await send({
  type: "ready",
  manifest: sourceAdapterManifest(activeSourceAdapter),
});
