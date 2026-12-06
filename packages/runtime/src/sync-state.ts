import { jsonObjectSchema, type JsonObject } from "@binny/contracts";
import type { ZodType } from "zod";

/** The unique bin definition state on each runner owner. */
export type PersistentBinState = {
  snapshot(): JsonObject | undefined;
  load(): Promise<JsonObject | undefined>;
  replace(value: unknown): Promise<void>;
};

export class PersistentBinStateError extends Error {
  readonly code?: string | undefined;
  constructor(
    message: string,
    options?: ErrorOptions & { readonly code?: string | undefined },
  ) {
    super(message, options);
    this.name = "PersistentBinStateError";
    this.code =
      options?.code ??
      (message === "runtime_owner_mismatch"
        ? "runtime_owner_mismatch"
        : undefined);
  }
}

export type PersistentBinStateOptions = {
  readonly apiUrl: string;
  readonly binId: string;
  readonly runtimeId: string;
  readonly ownerGeneration: string;
};

export async function openPersistentBinState(
  options: PersistentBinStateOptions,
  stateSchema?: ZodType,
): Promise<PersistentBinState> {
  const { apiUrl, binId, runtimeId, ownerGeneration } = options;
  let state: JsonObject | undefined;

  async function fetchState(): Promise<JsonObject | undefined> {
    const url = new URL(
      `/bins/${encodeURIComponent(binId)}/runtime/state`,
      apiUrl,
    );
    url.searchParams.set("runtimeId", runtimeId);
    url.searchParams.set("ownerGeneration", ownerGeneration);

    const response = await fetch(url, {
      method: "GET",
      signal: AbortSignal.timeout(5_000),
    });

    if (response.status === 409) {
      throw new PersistentBinStateError("runtime_owner_mismatch", {
        code: "runtime_owner_mismatch",
      });
    }
    if (!response.ok) {
      throw new PersistentBinStateError(
        `Could not read persistent bin definition state from Binny (HTTP ${response.status}).`,
      );
    }

    const data = (await response.json()) as {
      persistentState?: unknown;
    };
    if (data.persistentState !== undefined && data.persistentState !== null) {
      state = parsePersistentState(data.persistentState, stateSchema);
    } else {
      state = undefined;
    }
    return state === undefined ? undefined : structuredClone(state);
  }

  await fetchState();

  return {
    snapshot() {
      return state === undefined ? undefined : structuredClone(state);
    },
    async load() {
      return await fetchState();
    },
    async replace(value) {
      const checked = parsePersistentState(value, stateSchema);
      const putUrl = new URL(
        `/bins/${encodeURIComponent(binId)}/runtime/state`,
        apiUrl,
      );
      const putResponse = await fetch(putUrl, {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          runtimeId,
          ownerGeneration,
          persistentState: checked,
        }),
        signal: AbortSignal.timeout(5_000),
      });
      if (putResponse.status === 409) {
        throw new PersistentBinStateError("runtime_owner_mismatch", {
          code: "runtime_owner_mismatch",
        });
      }
      if (!putResponse.ok) {
        throw new PersistentBinStateError(
          `Could not save persistent bin definition state to Binny (HTTP ${putResponse.status}).`,
        );
      }
      state = checked;
    },
  };
}

function parsePersistentState(
  value: unknown,
  stateSchema: ZodType | undefined,
): JsonObject {
  if (
    typeof value === "object" &&
    value !== null &&
    (value as Record<string, unknown>).status === "unavailable"
  ) {
    const reason = (value as Record<string, unknown>).reason;
    throw new PersistentBinStateError(
      `Persistent bin definition state is unavailable: ${typeof reason === "string" ? reason : "unavailable"}`,
    );
  }
  const declared = stateSchema?.safeParse(value);
  if (declared !== undefined && !declared.success)
    throw new PersistentBinStateError(
      "Persistent bin definition state does not match its native schema.",
      { cause: declared.error },
    );
  const checked = jsonObjectSchema.safeParse(
    declared === undefined ? value : declared.data,
  );
  if (!checked.success)
    throw new PersistentBinStateError(
      "Persistent bin definition state must be a JSON object.",
      { cause: checked.error },
    );
  return checked.data;
}
