import type { ManualRunAbortCause } from "@boringparts/binny-sdk";

/** A per-target collection failure kept separate from successfully archived work. */
export type CollectionProblem = {
  readonly scope: string;
  readonly message: string;
  readonly stage: string;
  readonly target?: string | undefined;
  readonly path?: readonly (string | number)[] | undefined;
  readonly abortCause?: ManualRunAbortCause | undefined;
};

/** A bounded incremental scan that could not confirm coverage of the full range. */
export type UnconfirmedGap = {
  readonly scope: string;
  readonly stage: string;
  readonly message: string;
};

/**
 * Reports whether a scope recorded a failure since its work began. A scope that
 * contributed problems must never also appear as a completed scope.
 */
export function hasScopeFailure(
  problems: readonly CollectionProblem[],
  startIndex: number,
  scope: string,
): boolean {
  const normalized = scope.toLowerCase();
  return problems
    .slice(startIndex)
    .some((problem) => problem.scope.toLowerCase() === normalized);
}

export function problemFromError(input: {
  readonly scope: string;
  readonly stage: string;
  readonly target?: string | undefined;
  readonly error: unknown;
  readonly sanitize: (message: string) => string;
}): CollectionProblem {
  const error = input.error;
  const status =
    typeof error === "object" &&
    error !== null &&
    "status" in error &&
    typeof error.status === "number"
      ? error.status
      : undefined;
  const abortCause =
    typeof error === "object" &&
    error !== null &&
    "abortCause" in error &&
    error.abortCause !== undefined
      ? (error.abortCause as ManualRunAbortCause)
      : undefined;
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "The target could not be read.";
  return {
    scope: input.scope,
    message: input.sanitize(
      status === undefined ? message : `${message} (HTTP ${String(status)})`,
    ),
    stage: input.stage,
    ...(input.target === undefined ? {} : { target: input.target }),
    ...(abortCause === undefined ? {} : { abortCause }),
  };
}
