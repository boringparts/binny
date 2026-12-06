import type { ArchiveError, ArchiveOperation } from "@binny/contracts";

export function failure<T>(
  status: 400 | 404 | 409 | 503,
  code: ArchiveError["code"],
  message: string,
  path?: readonly (string | number)[],
): ArchiveOperation<T> {
  return {
    ok: false,
    status,
    error: {
      code,
      message,
      ...(path === undefined ? {} : { path: [...path] }),
    },
  };
}

export function validationFailure<T>(
  issues: readonly {
    readonly message: string;
    readonly path: readonly PropertyKey[];
  }[],
): ArchiveOperation<T> {
  const issue = issues[0];
  return failure(
    400,
    "invalid_input",
    issue?.message ?? "The archive request has an invalid format.",
    issue?.path.map((part) => (typeof part === "symbol" ? String(part) : part)),
  );
}

export function canonicalJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "string" || typeof value === "boolean") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value))
      throw new TypeError("JSON numbers must be finite.");
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const fields = Object.keys(record)
      .toSorted()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`);
    return `{${fields.join(",")}}`;
  }
  throw new TypeError("Archive state must be a JSON value.");
}

export function isoTimestamp(value: Date): string {
  return value.toISOString();
}

export function optionalText(
  name: "runId" | "binDefinitionVersion",
  value: string | null,
): { readonly runId?: string; readonly binDefinitionVersion?: string } {
  if (value === null) return {};
  return name === "runId" ? { runId: value } : { binDefinitionVersion: value };
}
