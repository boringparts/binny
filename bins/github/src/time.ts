import type { SourceTime } from "@boringparts/binny-sdk";

/** Converts a GitHub ISO timestamp into an instant-precision source time. */
export function instantSourceTime(
  value: string | null | undefined,
): SourceTime | null {
  if (value === null || value === undefined || value.trim().length === 0) {
    return null;
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) return null;
  return { precision: "instant", value: parsed.toISOString() };
}
