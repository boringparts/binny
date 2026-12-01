import {
  archiveCommitSchema,
  archiveIdentifierSchema,
  archiveItemReadSchema,
  archiveRelationCursorSchema,
  archiveRelationEntrySchema,
  archiveRelationPageSchema,
  archiveRelationStateSchema,
  archiveRevisionDiffSchema,
  archiveRevisionReadSchema,
  archiveSnapshotSequenceSchema,
  archiveTimelineCursorSchema,
  archiveTimelinePageSchema,
  binIdSchema,
  type ArchiveCommit,
  type ArchiveItemRead,
  type ArchiveOperation,
  type ArchiveRevisionRead,
  type ArchiveOperations,
  type ArchiveRelationEntry,
  type ArchiveRelationOptions,
} from "@binny/contracts";
import {
  archiveCommits,
  archiveItemDeletions,
  archiveItemObservationGaps,
  archiveItems,
  archiveObservations,
  archiveRelationObservationGaps,
  archiveRelationObservations,
  archiveRelationRevisions,
  archiveRelations,
  archiveRevisions,
  archiveWriteClock,
  type Database,
} from "@binny/db";
import {
  and,
  asc,
  desc,
  eq,
  exists,
  gt,
  inArray,
  isNull,
  lte,
  min,
  or,
  sql,
  type AnyColumn,
} from "drizzle-orm";
import { alias, unionAll } from "drizzle-orm/pg-core";

import {
  canonicalJson,
  failure,
  isoTimestamp,
  optionalText,
  validationFailure,
} from "./archive-common.ts";
import type { ArchiveTransaction } from "./archive-lock.ts";
import {
  latestArchiveItemObservation,
  latestArchiveRelationObservation,
  latestCurrentRelationObservationGap,
  relationObservationGapIsCurrent,
} from "./archive-relation-view.ts";

export type ResolvedSnapshot = {
  readonly asOf: string;
  readonly mode: "current" | "asOf";
};

/**
 * Call within a repeatable-read, read-only transaction to read the write clock in the same snapshot.
 */
export async function resolveSnapshot(
  transaction: ArchiveTransaction,
  requestedAsOf?: string,
): Promise<ArchiveOperation<ResolvedSnapshot>> {
  const clocks = await transaction
    .select({ lastSequence: archiveWriteClock.lastSequence })
    .from(archiveWriteClock)
    .where(eq(archiveWriteClock.clockId, 1))
    .limit(1);
  const currentSequence = clocks[0]?.lastSequence;
  if (currentSequence === undefined) {
    throw new Error("The archive write clock is not initialized.");
  }
  const currentSequenceText = currentSequence.toString();
  const checkedAsOf =
    requestedAsOf === undefined
      ? undefined
      : archiveSnapshotSequenceSchema.safeParse(requestedAsOf);
  if (checkedAsOf !== undefined && !checkedAsOf.success) {
    return validationFailure(
      checkedAsOf.error.issues.map((issue) => ({
        message: issue.message,
        path: ["asOf", ...issue.path],
      })),
    );
  }
  const asOf = checkedAsOf?.data ?? currentSequenceText;
  if (BigInt(asOf) > currentSequence) {
    return failure(
      400,
      "invalid_input",
      "The archive cutoff cannot be later than the latest recorded data.",
      ["asOf"],
    );
  }
  return {
    ok: true,
    value: {
      asOf,
      mode: requestedAsOf === undefined ? "current" : "asOf",
    },
  };
}

function encodeTimelineCursor(
  cursor: ReturnType<typeof archiveTimelineCursorSchema.parse>,
): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeTimelineCursor(
  cursor: string,
): ReturnType<typeof archiveTimelineCursorSchema.parse> | undefined {
  try {
    const json = Buffer.from(cursor, "base64url").toString("utf8");
    if (Buffer.from(json).toString("base64url") !== cursor) return undefined;
    return archiveTimelineCursorSchema.parse(JSON.parse(json) as unknown);
  } catch {
    return undefined;
  }
}

function encodeRelationCursor(
  cursor: ReturnType<typeof archiveRelationCursorSchema.parse>,
): string {
  return Buffer.from(JSON.stringify(cursor)).toString("base64url");
}

function decodeRelationCursor(
  cursor: string,
): ReturnType<typeof archiveRelationCursorSchema.parse> | undefined {
  try {
    const json = Buffer.from(cursor, "base64url").toString("utf8");
    if (Buffer.from(json).toString("base64url") !== cursor) return undefined;
    return archiveRelationCursorSchema.parse(JSON.parse(json) as unknown);
  } catch {
    return undefined;
  }
}

function optionalDiagnostics(value: unknown): {
  readonly diagnostics?: unknown;
} {
  return value === null ? {} : { diagnostics: value };
}

function revisionFieldSnapshot(value: unknown) {
  return value === undefined
    ? { present: false as const }
    : { present: true as const, value };
}

function revisionFieldDiff(before: unknown, after: unknown) {
  if (before === undefined && after === undefined) {
    return { status: "unchanged" as const };
  }
  if (
    before !== undefined &&
    after !== undefined &&
    canonicalJson(before) === canonicalJson(after)
  ) {
    return { status: "unchanged" as const };
  }
  return {
    status: "changed" as const,
    before: revisionFieldSnapshot(before),
    after: revisionFieldSnapshot(after),
  };
}

function revisionResourceDiff(
  before: ArchiveRevisionRead["state"]["resources"],
  after: ArchiveRevisionRead["state"]["resources"],
) {
  const beforeIds = new Set((before ?? []).map(({ resourceId }) => resourceId));
  const afterIds = new Set((after ?? []).map(({ resourceId }) => resourceId));
  return {
    added: [...afterIds]
      .filter((resourceId) => !beforeIds.has(resourceId))
      .sort(),
    removed: [...beforeIds]
      .filter((resourceId) => !afterIds.has(resourceId))
      .sort(),
  };
}

function archiveRevisionDiff(
  first: ArchiveRevisionRead,
  second: ArchiveRevisionRead,
) {
  const fields = {
    title: revisionFieldDiff(first.state.title, second.state.title),
    sourcePublishedAt: revisionFieldDiff(
      first.state.sourcePublishedAt,
      second.state.sourcePublishedAt,
    ),
    sourceRef: revisionFieldDiff(first.state.sourceRef, second.state.sourceRef),
    sourceModifiedAt: revisionFieldDiff(
      first.state.sourceModifiedAt,
      second.state.sourceModifiedAt,
    ),
    extensions: revisionFieldDiff(
      first.state.extensions,
      second.state.extensions,
    ),
    body: revisionFieldDiff(first.state.body, second.state.body),
    capture: revisionFieldDiff(first.state.capture, second.state.capture),
  };
  const resources = revisionResourceDiff(
    first.state.resources,
    second.state.resources,
  );
  return archiveRevisionDiffSchema.parse({
    itemId: first.itemId,
    firstRevisionId: first.revisionId,
    secondRevisionId: second.revisionId,
    fields,
    resources,
    hasChanges:
      Object.values(fields).some(({ status }) => status === "changed") ||
      resources.added.length > 0 ||
      resources.removed.length > 0,
  });
}

function nullableColumn<TColumn extends AnyColumn>(
  column: TColumn,
  aliasName: string,
) {
  // Keep the source column decoder and mark it nullable so UNION branches can supply NULL.
  return sql`${column}`.mapWith(column).nullable().as(aliasName);
}

function nullColumn<TColumn extends AnyColumn>(
  decoder: TColumn,
  aliasName: string,
) {
  // Use the destination column decoder for the NULL column required by UNION because Drizzle RC has no table-free null selector.
  return sql`NULL`.mapWith(decoder).nullable().as(aliasName);
}

function textLiteral(value: string) {
  // UNION and CTE use the left branch decoder. Text markers share a text column decoder, and the contract parses the public result.
  return sql`${value}::text`.mapWith(archiveCommits.binId);
}

function withArchiveReadTransaction<T>(
  database: Database,
  operation: (transaction: ArchiveTransaction) => Promise<T>,
): Promise<T> {
  return database.transaction(operation, {
    isolationLevel: "repeatable read",
    accessMode: "read only",
  });
}

export async function readCommit(
  transaction: ArchiveTransaction,
  commitId: string,
): Promise<ArchiveCommit> {
  const commitRows = await transaction
    .select({
      commitId: archiveCommits.commitId,
      archiveSequence: archiveCommits.archiveSequence,
      binId: archiveCommits.binId,
      runId: archiveCommits.runId,
      sourceAdapterVersion: archiveCommits.sourceAdapterVersion,
      observedAt: archiveCommits.observedAt,
      recordedAt: archiveCommits.recordedAt,
    })
    .from(archiveCommits)
    .where(eq(archiveCommits.commitId, commitId))
    .limit(1);
  const commit = commitRows[0];
  if (commit === undefined) {
    throw new Error(
      "The archive commit referenced by the idempotency receipt is missing.",
    );
  }

  const items = await transaction
    .select({
      itemId: archiveObservations.itemId,
      revisionId: archiveObservations.revisionId,
      namespace: archiveItems.namespace,
      sourceKey: archiveItems.sourceKey,
    })
    .from(archiveObservations)
    .innerJoin(
      archiveItems,
      eq(archiveItems.itemId, archiveObservations.itemId),
    )
    .where(eq(archiveObservations.commitId, commitId))
    .orderBy(asc(archiveObservations.ordinal));
  const relations = await transaction
    .select({
      relationId: archiveRelationObservations.relationId,
      ordinal: archiveRelationObservations.ordinal,
      relationRevisionId: archiveRelationObservations.relationRevisionId,
      stateData: archiveRelationRevisions.stateData,
    })
    .from(archiveRelationObservations)
    .leftJoin(
      archiveRelationRevisions,
      and(
        eq(
          archiveRelationRevisions.relationId,
          archiveRelationObservations.relationId,
        ),
        eq(
          archiveRelationRevisions.relationRevisionId,
          archiveRelationObservations.relationRevisionId,
        ),
      ),
    )
    .where(eq(archiveRelationObservations.commitId, commitId))
    .orderBy(asc(archiveRelationObservations.ordinal));
  const itemGaps = await transaction
    .select({
      itemId: archiveItemObservationGaps.itemId,
      ordinal: archiveItemObservationGaps.ordinal,
      namespace: archiveItemDeletions.namespace,
      sourceKey: archiveItemDeletions.sourceKey,
    })
    .from(archiveItemObservationGaps)
    .innerJoin(
      archiveItemDeletions,
      eq(archiveItemDeletions.itemId, archiveItemObservationGaps.itemId),
    )
    .where(eq(archiveItemObservationGaps.commitId, commitId))
    .orderBy(asc(archiveItemObservationGaps.ordinal));
  const relationGaps = await transaction
    .select({
      relationId: archiveRelationObservationGaps.relationId,
      ordinal: archiveRelationObservationGaps.ordinal,
    })
    .from(archiveRelationObservationGaps)
    .where(eq(archiveRelationObservationGaps.commitId, commitId))
    .orderBy(asc(archiveRelationObservationGaps.ordinal));

  return archiveCommitSchema.parse({
    commitId: commit.commitId,
    archiveSeq: commit.archiveSequence.toString(),
    binId: commit.binId,
    ...optionalText("runId", commit.runId),
    ...optionalText("sourceAdapterVersion", commit.sourceAdapterVersion),
    observedAt: isoTimestamp(commit.observedAt),
    recordedAt: isoTimestamp(commit.recordedAt),
    items: items.map((item) => ({
      itemId: item.itemId,
      revisionId: item.revisionId,
      sourceKey: { namespace: item.namespace, key: item.sourceKey },
    })),
    relations: relations.map((relation) =>
      relation.relationRevisionId === null
        ? {
            relationId: relation.relationId,
            ordinal: relation.ordinal,
            status: "withdrawn" as const,
          }
        : {
            relationId: relation.relationId,
            ordinal: relation.ordinal,
            status: "observed" as const,
            revisionId: relation.relationRevisionId,
            state: relation.stateData,
          },
    ),
    ...(itemGaps.length === 0 && relationGaps.length === 0
      ? {}
      : {
          gaps: {
            items: itemGaps.map((item) => ({
              itemId: item.itemId,
              ordinal: item.ordinal,
              sourceKey: { namespace: item.namespace, key: item.sourceKey },
            })),
            relations: relationGaps.map((relation) => ({
              relationId: relation.relationId,
              ordinal: relation.ordinal,
            })),
          },
        }),
  });
}

async function readItem(
  transaction: ArchiveTransaction,
  itemId: string,
  snapshot: ResolvedSnapshot,
  binId?: string,
): Promise<ArchiveOperation<ArchiveItemRead>> {
  const items = await transaction
    .select({
      itemId: archiveItems.itemId,
      namespace: archiveItems.namespace,
      sourceKey: archiveItems.sourceKey,
    })
    .from(archiveItems)
    .where(eq(archiveItems.itemId, itemId))
    .limit(1);
  const item = items[0];
  if (item === undefined) {
    const deletions = await transaction
      .select({ itemId: archiveItemDeletions.itemId })
      .from(archiveItemDeletions)
      .where(eq(archiveItemDeletions.itemId, itemId))
      .limit(1);
    if (deletions[0] !== undefined) {
      return failure(
        404,
        "item_deleted",
        "This item was permanently deleted. History records the deletion gap, and the original content is no longer available.",
        ["itemId"],
      );
    }
    return failure(404, "item_not_found", "The archive item was not found.", [
      "itemId",
    ]);
  }

  const asOf = BigInt(snapshot.asOf);
  const visibleRows = await transaction
    .select({ itemId: archiveObservations.itemId })
    .from(archiveObservations)
    .innerJoin(
      archiveCommits,
      eq(archiveCommits.commitId, archiveObservations.commitId),
    )
    .where(
      and(
        eq(archiveObservations.itemId, itemId),
        lte(archiveCommits.archiveSequence, asOf),
      ),
    )
    .limit(1);
  if (visibleRows[0] === undefined) {
    return failure(
      404,
      "item_not_found",
      "The item was not recorded by the selected archive cutoff.",
      ["itemId"],
    );
  }

  const revisionRows = await transaction
    .select({
      revisionId: archiveRevisions.revisionId,
      stateHash: archiveRevisions.stateHash,
      firstArchiveSequence: min(archiveCommits.archiveSequence),
    })
    .from(archiveRevisions)
    .innerJoin(
      archiveObservations,
      and(
        eq(archiveObservations.itemId, archiveRevisions.itemId),
        eq(archiveObservations.revisionId, archiveRevisions.revisionId),
      ),
    )
    .innerJoin(
      archiveCommits,
      eq(archiveCommits.commitId, archiveObservations.commitId),
    )
    .where(
      and(
        eq(archiveObservations.itemId, itemId),
        lte(archiveCommits.archiveSequence, asOf),
        binId === undefined ? undefined : eq(archiveCommits.binId, binId),
      ),
    )
    .groupBy(archiveRevisions.revisionId, archiveRevisions.stateHash)
    .orderBy(
      min(archiveCommits.archiveSequence),
      asc(archiveRevisions.revisionId),
    );

  // Keep JSON text extraction in one projection expression because Drizzle RC lacks a builder for it.
  const sourceModifiedAt =
    sql`${archiveRevisions.stateData}->'sourceModifiedAt'`
      .mapWith(archiveRevisions.stateData)
      .nullable()
      .as("sourceModifiedAt");
  const observationRows = await transaction
    .select({
      commitId: archiveCommits.commitId,
      archiveSequence: archiveCommits.archiveSequence,
      binId: archiveCommits.binId,
      runId: archiveCommits.runId,
      sourceAdapterVersion: archiveCommits.sourceAdapterVersion,
      observedAt: archiveCommits.observedAt,
      recordedAt: archiveCommits.recordedAt,
      revisionId: archiveObservations.revisionId,
      diagnostics: archiveObservations.diagnostics,
      ordinal: archiveObservations.ordinal,
      sourceModifiedAt,
    })
    .from(archiveObservations)
    .innerJoin(
      archiveCommits,
      eq(archiveCommits.commitId, archiveObservations.commitId),
    )
    .innerJoin(
      archiveRevisions,
      and(
        eq(archiveRevisions.itemId, archiveObservations.itemId),
        eq(archiveRevisions.revisionId, archiveObservations.revisionId),
      ),
    )
    .where(
      and(
        eq(archiveObservations.itemId, itemId),
        lte(archiveCommits.archiveSequence, asOf),
        binId === undefined ? undefined : eq(archiveCommits.binId, binId),
      ),
    )
    .orderBy(
      asc(archiveCommits.archiveSequence),
      asc(archiveObservations.ordinal),
      asc(archiveCommits.commitId),
    );

  const viewRows = await transaction
    .selectDistinctOn([archiveCommits.binId], {
      commitId: archiveCommits.commitId,
      archiveSequence: archiveCommits.archiveSequence,
      binId: archiveCommits.binId,
      runId: archiveCommits.runId,
      sourceAdapterVersion: archiveCommits.sourceAdapterVersion,
      observedAt: archiveCommits.observedAt,
      recordedAt: archiveCommits.recordedAt,
      revisionId: archiveObservations.revisionId,
      diagnostics: archiveObservations.diagnostics,
      stateData: archiveRevisions.stateData,
    })
    .from(archiveObservations)
    .innerJoin(
      archiveCommits,
      eq(archiveCommits.commitId, archiveObservations.commitId),
    )
    .innerJoin(
      archiveRevisions,
      and(
        eq(archiveRevisions.itemId, archiveObservations.itemId),
        eq(archiveRevisions.revisionId, archiveObservations.revisionId),
      ),
    )
    .where(
      and(
        eq(archiveObservations.itemId, itemId),
        lte(archiveCommits.archiveSequence, asOf),
        binId === undefined ? undefined : eq(archiveCommits.binId, binId),
      ),
    )
    .orderBy(
      asc(archiveCommits.binId),
      desc(archiveCommits.archiveSequence),
      desc(archiveObservations.ordinal),
      desc(archiveCommits.commitId),
    );

  return {
    ok: true,
    value: archiveItemReadSchema.parse({
      itemId: item.itemId,
      sourceKey: { namespace: item.namespace, key: item.sourceKey },
      snapshot,
      views: viewRows.map((row) => ({
        binId: row.binId,
        archiveSeq: row.archiveSequence.toString(),
        revisionId: row.revisionId,
        observedAt: isoTimestamp(row.observedAt),
        recordedAt: isoTimestamp(row.recordedAt),
        ...optionalText("runId", row.runId),
        ...optionalText("sourceAdapterVersion", row.sourceAdapterVersion),
        state: row.stateData,
        ...optionalDiagnostics(row.diagnostics),
      })),
      revisions: revisionRows.map((revision) => ({
        revisionId: revision.revisionId,
        stateHash: revision.stateHash,
      })),
      observations: observationRows.map((row) => ({
        commitId: row.commitId,
        archiveSeq: row.archiveSequence.toString(),
        ordinal: row.ordinal,
        binId: row.binId,
        revisionId: row.revisionId,
        sourceModifiedAt: row.sourceModifiedAt,
        observedAt: isoTimestamp(row.observedAt),
        recordedAt: isoTimestamp(row.recordedAt),
        ...optionalText("runId", row.runId),
        ...optionalText("sourceAdapterVersion", row.sourceAdapterVersion),
        ...optionalDiagnostics(row.diagnostics),
      })),
    }),
  };
}

async function readTimelinePage(
  transaction: ArchiveTransaction,
  itemId: string,
  snapshot: ResolvedSnapshot,
  binId: string | undefined,
  after:
    | ReturnType<typeof archiveTimelineCursorSchema.parse>["after"]
    | undefined,
  limit: number,
): Promise<
  ArchiveOperation<ReturnType<typeof archiveTimelinePageSchema.parse>>
> {
  const asOf = BigInt(snapshot.asOf);
  const visible = or(
    exists(
      transaction
        .select({ itemId: archiveObservations.itemId })
        .from(archiveObservations)
        .innerJoin(
          archiveCommits,
          eq(archiveCommits.commitId, archiveObservations.commitId),
        )
        .where(
          and(
            eq(archiveObservations.itemId, itemId),
            lte(archiveCommits.archiveSequence, asOf),
          ),
        ),
    ),
    exists(
      transaction
        .select({ relationId: archiveRelations.relationId })
        .from(archiveRelationObservations)
        .innerJoin(
          archiveRelations,
          eq(
            archiveRelations.relationId,
            archiveRelationObservations.relationId,
          ),
        )
        .where(
          and(
            or(
              eq(archiveRelations.fromItemId, itemId),
              eq(archiveRelations.targetItemId, itemId),
            ),
            lte(archiveRelationObservations.archiveSequence, asOf),
          ),
        ),
    ),
    exists(
      transaction
        .select({ itemId: archiveItemObservationGaps.itemId })
        .from(archiveItemObservationGaps)
        .innerJoin(
          archiveCommits,
          eq(archiveCommits.commitId, archiveItemObservationGaps.commitId),
        )
        .where(
          and(
            eq(archiveItemObservationGaps.itemId, itemId),
            lte(archiveCommits.archiveSequence, asOf),
          ),
        ),
    ),
    exists(
      transaction
        .select({ relationId: archiveRelationObservationGaps.relationId })
        .from(archiveRelationObservationGaps)
        .innerJoin(
          archiveCommits,
          eq(archiveCommits.commitId, archiveRelationObservationGaps.commitId),
        )
        .where(
          and(
            or(
              eq(archiveRelationObservationGaps.fromItemId, itemId),
              eq(archiveRelationObservationGaps.targetItemId, itemId),
            ),
            lte(archiveCommits.archiveSequence, asOf),
          ),
        ),
    ),
  );
  const visibleRows = await transaction
    .select({ clockId: archiveWriteClock.clockId })
    .from(archiveWriteClock)
    .where(visible)
    .limit(1);
  if (visibleRows[0] === undefined) {
    return failure(
      404,
      "item_not_found",
      "The item was not recorded by the selected archive cutoff.",
      ["itemId"],
    );
  }

  const itemEvents = transaction
    .select({
      kind: textLiteral("item").as("kind"),
      commitId: archiveCommits.commitId,
      archiveSequence: archiveCommits.archiveSequence,
      binId: archiveCommits.binId,
      runId: archiveCommits.runId,
      sourceAdapterVersion: archiveCommits.sourceAdapterVersion,
      observedAt: archiveCommits.observedAt,
      recordedAt: archiveCommits.recordedAt,
      itemId: nullableColumn(archiveObservations.itemId, "itemId"),
      relationId: nullColumn(archiveRelations.relationId, "relationId"),
      relationRevisionId: nullColumn(
        archiveRelationObservations.relationRevisionId,
        "relationRevisionId",
      ),
      relationStateData: nullColumn(
        archiveRelationRevisions.stateData,
        "relationStateData",
      ),
      revisionId: nullableColumn(archiveObservations.revisionId, "revisionId"),
      ordinal: archiveObservations.ordinal,
      // Use the JSON text operator for source timestamps because Drizzle RC lacks a builder for it.
      sourceModifiedAt: sql`${archiveRevisions.stateData}->'sourceModifiedAt'`
        .mapWith(archiveRevisions.stateData)
        .nullable()
        .as("sourceModifiedAt"),
      gapSubjectKind: nullColumn(
        archiveRelationObservationGaps.relationId,
        "gapSubjectKind",
      ),
      gapNamespace: nullColumn(archiveItems.namespace, "gapNamespace"),
      gapSourceKey: nullColumn(archiveItems.sourceKey, "gapSourceKey"),
    })
    .from(archiveObservations)
    .innerJoin(
      archiveCommits,
      eq(archiveCommits.commitId, archiveObservations.commitId),
    )
    .innerJoin(
      archiveRevisions,
      and(
        eq(archiveRevisions.itemId, archiveObservations.itemId),
        eq(archiveRevisions.revisionId, archiveObservations.revisionId),
      ),
    )
    .where(
      and(
        eq(archiveObservations.itemId, itemId),
        lte(archiveCommits.archiveSequence, asOf),
        binId === undefined ? undefined : eq(archiveCommits.binId, binId),
      ),
    );

  const relationEvents = transaction
    .select({
      kind: textLiteral("relation").as("kind"),
      commitId: archiveCommits.commitId,
      archiveSequence: archiveCommits.archiveSequence,
      binId: archiveCommits.binId,
      runId: archiveCommits.runId,
      sourceAdapterVersion: archiveCommits.sourceAdapterVersion,
      observedAt: archiveCommits.observedAt,
      recordedAt: archiveCommits.recordedAt,
      itemId: nullColumn(archiveItems.itemId, "itemId"),
      relationId: nullableColumn(
        archiveRelationObservations.relationId,
        "relationId",
      ),
      relationRevisionId: nullableColumn(
        archiveRelationObservations.relationRevisionId,
        "relationRevisionId",
      ),
      relationStateData: nullableColumn(
        archiveRelationRevisions.stateData,
        "relationStateData",
      ),
      revisionId: nullableColumn(
        archiveRelationObservations.relationRevisionId,
        "revisionId",
      ),
      ordinal: archiveRelationObservations.ordinal,
      sourceModifiedAt: nullColumn(archiveCommits.binId, "sourceModifiedAt"),
      gapSubjectKind: nullColumn(
        archiveRelationObservationGaps.relationId,
        "gapSubjectKind",
      ),
      gapNamespace: nullColumn(archiveItems.namespace, "gapNamespace"),
      gapSourceKey: nullColumn(archiveItems.sourceKey, "gapSourceKey"),
    })
    .from(archiveRelationObservations)
    .innerJoin(
      archiveCommits,
      eq(archiveCommits.commitId, archiveRelationObservations.commitId),
    )
    .innerJoin(
      archiveRelations,
      eq(archiveRelations.relationId, archiveRelationObservations.relationId),
    )
    .leftJoin(
      archiveRelationRevisions,
      and(
        eq(
          archiveRelationRevisions.relationId,
          archiveRelationObservations.relationId,
        ),
        eq(
          archiveRelationRevisions.relationRevisionId,
          archiveRelationObservations.relationRevisionId,
        ),
      ),
    )
    .where(
      and(
        or(
          eq(archiveRelations.fromItemId, itemId),
          eq(archiveRelations.targetItemId, itemId),
        ),
        lte(archiveRelationObservations.archiveSequence, asOf),
        binId === undefined
          ? undefined
          : eq(archiveRelationObservations.binId, binId),
      ),
    );

  const itemGapEvents = transaction
    .select({
      kind: textLiteral("gap").as("kind"),
      commitId: archiveCommits.commitId,
      archiveSequence: archiveCommits.archiveSequence,
      binId: archiveCommits.binId,
      runId: archiveCommits.runId,
      sourceAdapterVersion: archiveCommits.sourceAdapterVersion,
      observedAt: archiveCommits.observedAt,
      recordedAt: archiveCommits.recordedAt,
      itemId: nullableColumn(archiveItemObservationGaps.itemId, "itemId"),
      relationId: nullColumn(archiveRelations.relationId, "relationId"),
      relationRevisionId: nullColumn(
        archiveRelationObservations.relationRevisionId,
        "relationRevisionId",
      ),
      relationStateData: nullColumn(
        archiveRelationRevisions.stateData,
        "relationStateData",
      ),
      revisionId: nullColumn(archiveObservations.revisionId, "revisionId"),
      ordinal: archiveItemObservationGaps.ordinal,
      sourceModifiedAt: nullColumn(archiveCommits.binId, "sourceModifiedAt"),
      gapSubjectKind: textLiteral("item").as("gapSubjectKind"),
      gapNamespace: nullableColumn(
        archiveItemDeletions.namespace,
        "gapNamespace",
      ),
      gapSourceKey: nullableColumn(
        archiveItemDeletions.sourceKey,
        "gapSourceKey",
      ),
    })
    .from(archiveItemObservationGaps)
    .innerJoin(
      archiveCommits,
      eq(archiveCommits.commitId, archiveItemObservationGaps.commitId),
    )
    .innerJoin(
      archiveItemDeletions,
      eq(archiveItemDeletions.itemId, archiveItemObservationGaps.itemId),
    )
    .where(
      and(
        eq(archiveItemObservationGaps.itemId, itemId),
        lte(archiveCommits.archiveSequence, asOf),
        binId === undefined ? undefined : eq(archiveCommits.binId, binId),
      ),
    );

  const relationGapEvents = transaction
    .select({
      kind: textLiteral("gap").as("kind"),
      commitId: archiveCommits.commitId,
      archiveSequence: archiveCommits.archiveSequence,
      binId: archiveCommits.binId,
      runId: archiveCommits.runId,
      sourceAdapterVersion: archiveCommits.sourceAdapterVersion,
      observedAt: archiveCommits.observedAt,
      recordedAt: archiveCommits.recordedAt,
      itemId: nullColumn(archiveItems.itemId, "itemId"),
      relationId: nullableColumn(
        archiveRelationObservationGaps.relationId,
        "relationId",
      ),
      relationRevisionId: nullColumn(
        archiveRelationObservations.relationRevisionId,
        "relationRevisionId",
      ),
      relationStateData: nullColumn(
        archiveRelationRevisions.stateData,
        "relationStateData",
      ),
      revisionId: nullColumn(archiveObservations.revisionId, "revisionId"),
      ordinal: archiveRelationObservationGaps.ordinal,
      sourceModifiedAt: nullColumn(archiveCommits.binId, "sourceModifiedAt"),
      gapSubjectKind: textLiteral("relation").as("gapSubjectKind"),
      gapNamespace: nullColumn(archiveItems.namespace, "gapNamespace"),
      gapSourceKey: nullColumn(archiveItems.sourceKey, "gapSourceKey"),
    })
    .from(archiveRelationObservationGaps)
    .innerJoin(
      archiveCommits,
      eq(archiveCommits.commitId, archiveRelationObservationGaps.commitId),
    )
    .where(
      and(
        or(
          eq(archiveRelationObservationGaps.fromItemId, itemId),
          eq(archiveRelationObservationGaps.targetItemId, itemId),
        ),
        lte(archiveCommits.archiveSequence, asOf),
        binId === undefined ? undefined : eq(archiveCommits.binId, binId),
      ),
    );

  const events = transaction
    .$with("timeline_events")
    .as(unionAll(itemEvents, relationEvents, itemGapEvents, relationGapEvents));
  const afterCursor =
    after === undefined
      ? undefined
      : or(
          gt(events.archiveSequence, BigInt(after.archiveSeq)),
          and(
            eq(events.archiveSequence, BigInt(after.archiveSeq)),
            gt(events.ordinal, after.ordinal),
          ),
          and(
            eq(events.archiveSequence, BigInt(after.archiveSeq)),
            eq(events.ordinal, after.ordinal),
            gt(events.commitId, after.commitId),
          ),
        );
  const rows = await transaction
    .with(events)
    .select()
    .from(events)
    .where(afterCursor)
    .orderBy(
      asc(events.archiveSequence),
      asc(events.ordinal),
      asc(events.commitId),
    )
    .limit(limit + 1);
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const last = pageRows.at(-1);
  const nextCursor =
    hasMore && last !== undefined
      ? encodeTimelineCursor({
          version: 1,
          itemId,
          binId: binId ?? null,
          snapshot: { asOf: snapshot.asOf, mode: "asOf" },
          after: {
            archiveSeq: last.archiveSequence.toString(),
            ordinal: last.ordinal,
            commitId: last.commitId,
          },
        })
      : undefined;

  return {
    ok: true,
    value: archiveTimelinePageSchema.parse({
      itemId,
      snapshot,
      events: pageRows.map((row) => {
        const metadata = {
          commitId: row.commitId,
          archiveSeq: row.archiveSequence.toString(),
          ordinal: row.ordinal,
          binId: row.binId,
          ...optionalText("runId", row.runId),
          ...optionalText("sourceAdapterVersion", row.sourceAdapterVersion),
          observedAt: isoTimestamp(row.observedAt),
          recordedAt: isoTimestamp(row.recordedAt),
        };
        if (row.kind === "item") {
          if (row.itemId === null || row.revisionId === null) {
            throw new Error(
              "The item timeline event is missing its item or revision.",
            );
          }
          return {
            ...metadata,
            kind: "item" as const,
            itemId: row.itemId,
            revisionId: row.revisionId,
            sourceModifiedAt: row.sourceModifiedAt,
          };
        }
        if (row.kind === "gap") {
          if (row.gapSubjectKind === "item") {
            if (
              row.itemId === null ||
              row.gapNamespace === null ||
              row.gapSourceKey === null
            ) {
              throw new Error(
                "The item deletion gap is missing its source identity.",
              );
            }
            return {
              ...metadata,
              kind: "gap" as const,
              subject: {
                kind: "item" as const,
                itemId: row.itemId,
                sourceKey: {
                  namespace: row.gapNamespace,
                  key: row.gapSourceKey,
                },
              },
            };
          }
          if (row.gapSubjectKind !== "relation" || row.relationId === null) {
            throw new Error(
              "The relationship deletion gap is missing its relationship identity.",
            );
          }
          return {
            ...metadata,
            kind: "gap" as const,
            subject: {
              kind: "relation" as const,
              relationId: row.relationId,
            },
          };
        }
        if (row.kind !== "relation" || row.relationId === null) {
          throw new Error(
            "The relationship timeline event is missing its relationship identity.",
          );
        }
        if (row.relationRevisionId === null) {
          return {
            ...metadata,
            kind: "relation" as const,
            relationId: row.relationId,
            status: "withdrawn" as const,
          };
        }
        if (row.relationStateData === null) {
          throw new Error(
            "The observed relationship is missing its immutable revision.",
          );
        }
        return {
          ...metadata,
          kind: "relation" as const,
          relationId: row.relationId,
          status: "observed" as const,
          revisionId: row.relationRevisionId,
          state: row.relationStateData,
        };
      }),
      ...(nextCursor === undefined ? {} : { nextCursor }),
    }),
  };
}

async function readRelationsPage(
  transaction: ArchiveTransaction,
  itemId: string,
  binId: string,
  direction: ArchiveRelationOptions["direction"],
  snapshot: ResolvedSnapshot,
  after: string | undefined,
  limit: number,
): Promise<
  ArchiveOperation<ReturnType<typeof archiveRelationPageSchema.parse>>
> {
  const asOf = BigInt(snapshot.asOf);
  const gap = alias(archiveRelationObservationGaps, "gap");
  const gapCommit = alias(archiveCommits, "gap_commit");
  const latest = latestArchiveRelationObservation(
    transaction,
    archiveRelations.relationId,
    sql`${binId}`,
    asOf,
    "latest_relation_observation",
  );
  const currentGap = latestCurrentRelationObservationGap(
    transaction,
    archiveRelations.relationId,
    sql`${binId}`,
    asOf,
    "current_relation_gap",
  );

  const gapRows = transaction
    .selectDistinctOn([gap.relationId], {
      kind: textLiteral("deleted").as("kind"),
      relationId: gap.relationId,
      fromItemId: nullableColumn(gap.fromItemId, "fromItemId"),
      targetItemId: nullableColumn(gap.targetItemId, "targetItemId"),
      targetSourceRef: nullColumn(
        archiveRelations.targetSourceRef,
        "targetSourceRef",
      ),
      relationRevisionId: nullColumn(
        archiveRelationObservations.relationRevisionId,
        "relationRevisionId",
      ),
      stateData: nullColumn(archiveRelationRevisions.stateData, "stateData"),
      relationCommitId: nullableColumn(gapCommit.commitId, "relationCommitId"),
      // Cast the nullable lateral BIGINT to text and use the text decoder to keep its precision because Drizzle RC cannot infer its type in this UNION CTE.
      relationArchiveSequence: sql`${gapCommit.archiveSequence}::text`
        .mapWith(archiveCommits.binId)
        .nullable()
        .as("relationArchiveSequence"),
      relationOrdinal: nullableColumn(gap.ordinal, "relationOrdinal"),
      relationObservedAt: nullableColumn(
        gapCommit.observedAt,
        "relationObservedAt",
      ),
      relationRecordedAt: nullableColumn(
        gapCommit.recordedAt,
        "relationRecordedAt",
      ),
      relationRunId: nullableColumn(gapCommit.runId, "relationRunId"),
      relationSourceAdapterVersion: nullableColumn(
        gapCommit.sourceAdapterVersion,
        "relationSourceAdapterVersion",
      ),
    })
    .from(gap)
    .innerJoin(gapCommit, eq(gapCommit.commitId, gap.commitId))
    .where(
      and(
        direction === "outgoing"
          ? eq(gap.fromItemId, itemId)
          : eq(gap.targetItemId, itemId),
        eq(gapCommit.binId, binId),
        lte(gapCommit.archiveSequence, asOf),
        relationObservationGapIsCurrent(
          transaction,
          gap.relationId,
          sql`${binId}`,
          gapCommit.archiveSequence,
          asOf,
          "relation_read_gap_later_observation",
        ),
      ),
    )
    .orderBy(
      gap.relationId,
      desc(gapCommit.archiveSequence),
      desc(gap.ordinal),
      desc(gap.commitId),
    );

  const activeRows = transaction
    .select({
      kind: textLiteral("active").as("kind"),
      relationId: archiveRelations.relationId,
      fromItemId: nullableColumn(archiveRelations.fromItemId, "fromItemId"),
      targetItemId: nullableColumn(
        archiveRelations.targetItemId,
        "targetItemId",
      ),
      targetSourceRef: nullableColumn(
        archiveRelations.targetSourceRef,
        "targetSourceRef",
      ),
      relationRevisionId: nullableColumn(
        latest.relationRevisionId,
        "relationRevisionId",
      ),
      stateData: nullableColumn(
        archiveRelationRevisions.stateData,
        "stateData",
      ),
      relationCommitId: nullableColumn(latest.commitId, "relationCommitId"),
      // Use the same exact decimal sequence representation as the deletion-gap branch.
      relationArchiveSequence: sql`${latest.archiveSequence}::text`
        .mapWith(archiveCommits.binId)
        .nullable()
        .as("relationArchiveSequence"),
      relationOrdinal: nullableColumn(latest.ordinal, "relationOrdinal"),
      relationObservedAt: nullableColumn(
        latest.observedAt,
        "relationObservedAt",
      ),
      relationRecordedAt: nullableColumn(
        latest.recordedAt,
        "relationRecordedAt",
      ),
      relationRunId: nullableColumn(latest.runId, "relationRunId"),
      relationSourceAdapterVersion: nullableColumn(
        latest.sourceAdapterVersion,
        "relationSourceAdapterVersion",
      ),
    })
    .from(archiveRelations)
    // Drizzle RC requires an explicit ON expression for a lateral join. ON true keeps the outer row whether or not the subquery finds a row.
    .leftJoinLateral(latest, sql`true`)
    .leftJoinLateral(currentGap, sql`true`)
    .leftJoin(
      archiveRelationRevisions,
      and(
        eq(archiveRelationRevisions.relationId, archiveRelations.relationId),
        eq(
          archiveRelationRevisions.relationRevisionId,
          latest.relationRevisionId,
        ),
      ),
    )
    .where(
      and(
        direction === "outgoing"
          ? eq(archiveRelations.fromItemId, itemId)
          : eq(archiveRelations.targetItemId, itemId),
        lte(archiveRelations.createdSequence, asOf),
        isNull(currentGap.commitId),
      ),
    );

  const candidates = transaction
    .$with("relation_candidates")
    .as(unionAll(activeRows, gapRows));
  const rows = await transaction
    .with(candidates)
    .select()
    .from(candidates)
    .where(after === undefined ? undefined : gt(candidates.relationId, after))
    .orderBy(asc(candidates.relationId))
    .limit(limit + 1);
  const hasMore = rows.length > limit;
  const pageRows = hasMore ? rows.slice(0, limit) : rows;
  const last = pageRows.at(-1);
  const nextCursor =
    hasMore && last !== undefined
      ? encodeRelationCursor({
          version: 1,
          itemId,
          binId,
          direction,
          snapshot: { asOf: snapshot.asOf, mode: "asOf" },
          after: { relationId: last.relationId },
        })
      : undefined;

  const endpointIds = [
    ...new Set(
      pageRows.flatMap((row) => {
        if (row.kind === "deleted") return [];
        if (row.fromItemId === null) {
          throw new Error(
            "The relationship source endpoint is missing its identity.",
          );
        }
        return row.targetItemId === null
          ? [row.fromItemId]
          : [row.fromItemId, row.targetItemId];
      }),
    ),
  ];
  const latestItem = latestArchiveItemObservation(
    transaction,
    archiveItems.itemId,
    sql`${binId}`,
    asOf,
    "latest_item_view",
  );
  const endpointRows =
    endpointIds.length === 0
      ? []
      : await transaction
          .select({
            itemId: archiveItems.itemId,
            namespace: archiveItems.namespace,
            sourceKey: archiveItems.sourceKey,
            revisionId: latestItem.revisionId,
          })
          .from(archiveItems)
          .leftJoinLateral(latestItem, sql`true`)
          .where(inArray(archiveItems.itemId, endpointIds));
  const endpoints = new Map(
    endpointRows.map((row) => [row.itemId, row] as const),
  );

  const relations: ArchiveRelationEntry[] = pageRows.map((row) => {
    const stateStatus =
      row.kind === "deleted"
        ? "deleted"
        : row.relationCommitId === null
          ? "unknown"
          : row.relationRevisionId === null
            ? "withdrawn"
            : "observed";
    const relationObservation = () => {
      const relationCommitId = row.relationCommitId;
      const relationArchiveSequence = row.relationArchiveSequence;
      const relationOrdinal = row.relationOrdinal;
      const relationObservedAt = row.relationObservedAt;
      const relationRecordedAt = row.relationRecordedAt;
      if (
        relationCommitId === null ||
        relationArchiveSequence === null ||
        relationOrdinal === null ||
        relationObservedAt === null ||
        relationRecordedAt === null
      ) {
        throw new Error(
          "The relationship observation is missing its commit provenance.",
        );
      }
      return {
        commitId: relationCommitId,
        archiveSeq: relationArchiveSequence,
        ordinal: relationOrdinal,
        observedAt: isoTimestamp(relationObservedAt),
        recordedAt: isoTimestamp(relationRecordedAt),
        ...optionalText("runId", row.relationRunId),
        ...optionalText(
          "sourceAdapterVersion",
          row.relationSourceAdapterVersion,
        ),
      };
    };
    if (stateStatus === "deleted") {
      return archiveRelationEntrySchema.parse({
        relationId: row.relationId,
        status: "deleted",
        observation: relationObservation(),
      });
    }
    const fromItemId = row.fromItemId;
    if (fromItemId === null) {
      throw new Error(
        "The relationship source endpoint disappeared during the read.",
      );
    }
    const fromRow = endpoints.get(fromItemId);
    if (fromRow === undefined) {
      throw new Error(
        "The relationship source endpoint disappeared during the read.",
      );
    }
    const endpoint = (item: typeof fromRow) => ({
      kind: "item" as const,
      itemId: item.itemId,
      sourceKey: { namespace: item.namespace, key: item.sourceKey },
      status:
        item.revisionId === null ? ("unknown" as const) : ("observed" as const),
      ...(item.revisionId === null ? {} : { revisionId: item.revisionId }),
    });
    const targetItemId = row.targetItemId;
    const targetSourceRef = row.targetSourceRef;
    const to =
      targetItemId === null
        ? targetSourceRef === null
          ? (() => {
              throw new Error(
                "The relationship target is missing its item or source reference.",
              );
            })()
          : {
              kind: "sourceRef" as const,
              sourceRef: targetSourceRef,
            }
        : (() => {
            const targetRow = endpoints.get(targetItemId);
            if (targetRow === undefined) {
              throw new Error(
                "The relationship target endpoint disappeared during the read.",
              );
            }
            return endpoint(targetRow);
          })();
    if (stateStatus === "unknown") {
      return archiveRelationEntrySchema.parse({
        relationId: row.relationId,
        status: stateStatus,
        from: endpoint(fromRow),
        to,
      });
    }
    if (stateStatus === "withdrawn") {
      return archiveRelationEntrySchema.parse({
        relationId: row.relationId,
        status: stateStatus,
        from: endpoint(fromRow),
        to,
        observation: relationObservation(),
      });
    }
    const revisionId = row.relationRevisionId;
    const stateData = row.stateData;
    if (revisionId === null || stateData === null) {
      throw new Error(
        "The observed relationship is missing its immutable revision.",
      );
    }
    return archiveRelationEntrySchema.parse({
      relationId: row.relationId,
      status: "observed",
      from: endpoint(fromRow),
      to,
      revisionId,
      state: archiveRelationStateSchema.parse(stateData),
      observation: relationObservation(),
    });
  });

  return {
    ok: true,
    value: archiveRelationPageSchema.parse({
      itemId,
      binId,
      direction,
      snapshot,
      relations,
      ...(nextCursor === undefined ? {} : { nextCursor }),
    }),
  };
}

export function createArchiveReadOperations(
  database: Database,
): Pick<
  ArchiveOperations,
  | "getArchiveItem"
  | "getArchiveRelations"
  | "getArchiveRevision"
  | "compareArchiveRevisions"
  | "getArchiveTimeline"
  | "getArchiveCommit"
> {
  return {
    async getArchiveItem(itemId, options) {
      const checkedId = archiveIdentifierSchema.safeParse(itemId);
      if (!checkedId.success) {
        return validationFailure(
          checkedId.error.issues.map((issue) => ({
            message: issue.message,
            path: ["itemId", ...issue.path],
          })),
        );
      }
      const checkedBinId =
        options?.binId === undefined
          ? undefined
          : binIdSchema.safeParse(options.binId);
      if (checkedBinId !== undefined && !checkedBinId.success) {
        return validationFailure(
          checkedBinId.error.issues.map((issue) => ({
            message: issue.message,
            path: ["binId", ...issue.path],
          })),
        );
      }
      return await withArchiveReadTransaction(database, async (transaction) => {
        const snapshot = await resolveSnapshot(transaction, options?.asOf);
        if (!snapshot.ok) return snapshot;
        return await readItem(
          transaction,
          checkedId.data,
          snapshot.value,
          checkedBinId?.data,
        );
      });
    },

    async getArchiveRelations(itemId, options) {
      const checkedId = archiveIdentifierSchema.safeParse(itemId);
      if (!checkedId.success) {
        return validationFailure(
          checkedId.error.issues.map((issue) => ({
            message: issue.message,
            path: ["itemId", ...issue.path],
          })),
        );
      }
      const checkedBinId = binIdSchema.safeParse(options.binId);
      if (!checkedBinId.success) {
        return validationFailure(
          checkedBinId.error.issues.map((issue) => ({
            message: issue.message,
            path: ["binId", ...issue.path],
          })),
        );
      }
      const limit = options.limit ?? 50;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        return failure(
          400,
          "invalid_input",
          "The relationship page size must be between 1 and 100.",
          ["limit"],
        );
      }

      const cursor =
        options.cursor === undefined
          ? undefined
          : decodeRelationCursor(options.cursor);
      if (options.cursor !== undefined && cursor === undefined) {
        return failure(
          400,
          "invalid_input",
          "The relationship cursor has an invalid format.",
          ["cursor"],
        );
      }
      if (cursor !== undefined && cursor.itemId !== checkedId.data) {
        return failure(
          400,
          "invalid_input",
          "The relationship cursor belongs to a different item.",
          ["cursor"],
        );
      }
      if (
        cursor !== undefined &&
        (cursor.binId !== checkedBinId.data ||
          cursor.direction !== options.direction)
      ) {
        return failure(
          400,
          "invalid_input",
          "The relationship cursor does not match the selected source or direction.",
          ["cursor"],
        );
      }
      if (
        cursor !== undefined &&
        options.asOf !== undefined &&
        options.asOf !== cursor.snapshot.asOf
      ) {
        return failure(
          400,
          "invalid_input",
          "The relationship cursor does not match the selected archive cutoff.",
          ["asOf"],
        );
      }

      const requestedAsOf = cursor?.snapshot.asOf ?? options.asOf;
      return await withArchiveReadTransaction(database, async (transaction) => {
        const snapshot = await resolveSnapshot(transaction, requestedAsOf);
        if (!snapshot.ok) return snapshot;
        const items = await transaction
          .select({ itemId: archiveItems.itemId })
          .from(archiveItems)
          .where(eq(archiveItems.itemId, checkedId.data))
          .unionAll(
            transaction
              .select({ itemId: archiveItemDeletions.itemId })
              .from(archiveItemDeletions)
              .where(eq(archiveItemDeletions.itemId, checkedId.data)),
          )
          .limit(1);
        if (items[0] === undefined) {
          return failure(
            404,
            "item_not_found",
            "The archive item was not found.",
            ["itemId"],
          );
        }
        return await readRelationsPage(
          transaction,
          checkedId.data,
          checkedBinId.data,
          options.direction,
          snapshot.value,
          cursor?.after.relationId,
          limit,
        );
      });
    },

    async getArchiveRevision(revisionId) {
      const checkedId = archiveIdentifierSchema.safeParse(revisionId);
      if (!checkedId.success) {
        return validationFailure(
          checkedId.error.issues.map((issue) => ({
            message: issue.message,
            path: ["revisionId", ...issue.path],
          })),
        );
      }
      return await withArchiveReadTransaction(database, async (transaction) => {
        const rows = await transaction
          .select({
            revisionId: archiveRevisions.revisionId,
            stateHash: archiveRevisions.stateHash,
            stateData: archiveRevisions.stateData,
            itemId: archiveItems.itemId,
            namespace: archiveItems.namespace,
            sourceKey: archiveItems.sourceKey,
          })
          .from(archiveRevisions)
          .innerJoin(
            archiveItems,
            eq(archiveItems.itemId, archiveRevisions.itemId),
          )
          .where(eq(archiveRevisions.revisionId, checkedId.data))
          .limit(1);
        const row = rows[0];
        if (row === undefined) {
          return failure(
            404,
            "revision_not_found",
            "The revision was not found.",
            ["revisionId"],
          );
        }
        return {
          ok: true,
          value: archiveRevisionReadSchema.parse({
            revisionId: row.revisionId,
            itemId: row.itemId,
            sourceKey: { namespace: row.namespace, key: row.sourceKey },
            stateHash: row.stateHash,
            state: row.stateData,
          }),
        };
      });
    },

    async compareArchiveRevisions(firstRevisionId, secondRevisionId) {
      const checkedFirstId = archiveIdentifierSchema.safeParse(firstRevisionId);
      if (!checkedFirstId.success) {
        return validationFailure(
          checkedFirstId.error.issues.map((issue) => ({
            message: issue.message,
            path: ["firstRevisionId", ...issue.path],
          })),
        );
      }
      const checkedSecondId =
        archiveIdentifierSchema.safeParse(secondRevisionId);
      if (!checkedSecondId.success) {
        return validationFailure(
          checkedSecondId.error.issues.map((issue) => ({
            message: issue.message,
            path: ["secondRevisionId", ...issue.path],
          })),
        );
      }
      // Use PostgreSQL's canonical lowercase UUID as the lookup key so upper- and lowercase input are equivalent.
      const normalizedFirstId = checkedFirstId.data.toLowerCase();
      const normalizedSecondId = checkedSecondId.data.toLowerCase();
      return await withArchiveReadTransaction(database, async (transaction) => {
        const rows = await transaction
          .select({
            revisionId: archiveRevisions.revisionId,
            stateHash: archiveRevisions.stateHash,
            stateData: archiveRevisions.stateData,
            itemId: archiveItems.itemId,
            namespace: archiveItems.namespace,
            sourceKey: archiveItems.sourceKey,
          })
          .from(archiveRevisions)
          .innerJoin(
            archiveItems,
            eq(archiveItems.itemId, archiveRevisions.itemId),
          )
          .where(
            inArray(archiveRevisions.revisionId, [
              normalizedFirstId,
              normalizedSecondId,
            ]),
          );
        const revisionsById = new Map(
          rows.map((row) => [
            row.revisionId,
            archiveRevisionReadSchema.parse({
              revisionId: row.revisionId,
              itemId: row.itemId,
              sourceKey: { namespace: row.namespace, key: row.sourceKey },
              stateHash: row.stateHash,
              state: row.stateData,
            }),
          ]),
        );
        const first = revisionsById.get(normalizedFirstId);
        if (first === undefined) {
          return failure(
            404,
            "revision_not_found",
            "The first revision was not found.",
            ["firstRevisionId"],
          );
        }
        const second = revisionsById.get(normalizedSecondId);
        if (second === undefined) {
          return failure(
            404,
            "revision_not_found",
            "The second revision was not found.",
            ["secondRevisionId"],
          );
        }
        if (first.itemId !== second.itemId) {
          return failure(
            409,
            "revision_item_mismatch",
            "Only revisions of the same archive item can be compared.",
            ["secondRevisionId"],
          );
        }
        return {
          ok: true,
          value: archiveRevisionDiff(first, second),
        };
      });
    },

    async getArchiveTimeline(itemId, options) {
      const checkedId = archiveIdentifierSchema.safeParse(itemId);
      if (!checkedId.success) {
        return validationFailure(
          checkedId.error.issues.map((issue) => ({
            message: issue.message,
            path: ["itemId", ...issue.path],
          })),
        );
      }
      const checkedBinId =
        options?.binId === undefined
          ? undefined
          : binIdSchema.safeParse(options.binId);
      if (checkedBinId !== undefined && !checkedBinId.success) {
        return validationFailure(
          checkedBinId.error.issues.map((issue) => ({
            message: issue.message,
            path: ["binId", ...issue.path],
          })),
        );
      }
      const limit = options?.limit ?? 50;
      if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100) {
        return failure(
          400,
          "invalid_input",
          "The timeline page size must be between 1 and 100 observations.",
          ["limit"],
        );
      }

      const cursor =
        options?.cursor === undefined
          ? undefined
          : decodeTimelineCursor(options.cursor);
      if (options?.cursor !== undefined && cursor === undefined) {
        return failure(
          400,
          "invalid_input",
          "The timeline cursor has an invalid format.",
          ["cursor"],
        );
      }
      if (cursor !== undefined && cursor.itemId !== checkedId.data) {
        return failure(
          400,
          "invalid_input",
          "The timeline cursor belongs to a different item.",
          ["cursor"],
        );
      }
      if (
        cursor !== undefined &&
        checkedBinId?.data !== undefined &&
        checkedBinId.data !== (cursor.binId ?? undefined)
      ) {
        return failure(
          400,
          "invalid_input",
          "The timeline cursor does not match the selected source scope.",
          ["binId"],
        );
      }
      if (
        cursor !== undefined &&
        options?.asOf !== undefined &&
        options.asOf !== cursor.snapshot.asOf
      ) {
        return failure(
          400,
          "invalid_input",
          "The timeline cursor does not match the selected archive cutoff.",
          ["asOf"],
        );
      }

      const binId = cursor?.binId ?? checkedBinId?.data;
      const requestedAsOf = cursor?.snapshot.asOf ?? options?.asOf;
      return await withArchiveReadTransaction(database, async (transaction) => {
        const snapshot = await resolveSnapshot(transaction, requestedAsOf);
        if (!snapshot.ok) return snapshot;
        if (
          cursor !== undefined &&
          BigInt(cursor.after.archiveSeq) > BigInt(snapshot.value.asOf)
        ) {
          return failure(
            400,
            "invalid_input",
            "The timeline cursor is later than the archive cutoff.",
            ["cursor"],
          );
        }
        return await readTimelinePage(
          transaction,
          checkedId.data,
          snapshot.value,
          binId,
          cursor?.after,
          limit,
        );
      });
    },

    async getArchiveCommit(commitId) {
      const checkedId = archiveIdentifierSchema.safeParse(commitId);
      if (!checkedId.success) {
        return validationFailure(
          checkedId.error.issues.map((issue) => ({
            message: issue.message,
            path: ["commitId", ...issue.path],
          })),
        );
      }
      return await withArchiveReadTransaction(database, async (transaction) => {
        const rows = await transaction
          .select({ commitId: archiveCommits.commitId })
          .from(archiveCommits)
          .where(eq(archiveCommits.commitId, checkedId.data))
          .limit(1);
        if (rows[0] === undefined) {
          return failure(
            404,
            "commit_not_found",
            "The archive commit was not found.",
            ["commitId"],
          );
        }
        return {
          ok: true,
          value: await readCommit(transaction, checkedId.data),
        };
      });
    },
  };
}
