import {
  archiveCommits,
  archiveObservations,
  archiveRelationObservationGaps,
  archiveRelationObservations,
} from "@binny/db";
import {
  and,
  desc,
  eq,
  gt,
  lte,
  notExists,
  sql,
  type SQLWrapper,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";

import type { ArchiveTransaction } from "./archive-lock.ts";

/** Selects the latest observation for the relationship endpoint within the same bin and asOf cutoff. */
export function latestArchiveItemObservation(
  transaction: ArchiveTransaction,
  itemId: SQLWrapper,
  binId: SQLWrapper,
  asOf: bigint,
  aliasName: string,
) {
  const observation = alias(archiveObservations, `${aliasName}_observation`);
  const commit = alias(archiveCommits, `${aliasName}_commit`);
  return transaction
    .select({
      revisionId: observation.revisionId,
      binId: commit.binId,
      runId: commit.runId,
      binDefinitionVersion: commit.binDefinitionVersion,
      observedAt: commit.observedAt,
      recordedAt: commit.recordedAt,
    })
    .from(observation)
    .innerJoin(commit, eq(commit.commitId, observation.commitId))
    .where(
      and(
        eq(observation.itemId, itemId),
        eq(commit.binId, binId),
        lte(commit.archiveSequence, asOf),
      ),
    )
    .orderBy(
      desc(commit.archiveSequence),
      desc(observation.ordinal),
      desc(commit.commitId),
    )
    .limit(1)
    .as(aliasName);
}

/** Selects relationship state from the latest observation in its bin, including withdrawals. */
export function latestArchiveRelationObservation(
  transaction: ArchiveTransaction,
  relationId: SQLWrapper,
  binId: SQLWrapper,
  asOf: bigint,
  aliasName: string,
) {
  const observation = alias(
    archiveRelationObservations,
    `${aliasName}_observation`,
  );
  const commit = alias(archiveCommits, `${aliasName}_commit`);
  return transaction
    .select({
      relationRevisionId: observation.relationRevisionId,
      commitId: observation.commitId,
      archiveSequence: observation.archiveSequence,
      ordinal: observation.ordinal,
      observedAt: commit.observedAt,
      recordedAt: commit.recordedAt,
      runId: commit.runId,
      binDefinitionVersion: commit.binDefinitionVersion,
    })
    .from(observation)
    .innerJoin(commit, eq(commit.commitId, observation.commitId))
    .where(
      and(
        eq(observation.relationId, relationId),
        eq(observation.binId, binId),
        lte(observation.archiveSequence, asOf),
      ),
    )
    .orderBy(
      desc(observation.archiveSequence),
      desc(observation.ordinal),
      desc(observation.commitId),
    )
    .limit(1)
    .as(aliasName);
}

/** A later observation only supersedes a deletion gap within the same bin and asOf cutoff. */
export function relationObservationGapIsCurrent(
  transaction: ArchiveTransaction,
  relationId: SQLWrapper,
  binId: SQLWrapper,
  gapArchiveSequence: SQLWrapper,
  asOf: bigint,
  aliasName: string,
) {
  const laterObservation = alias(archiveRelationObservations, aliasName);
  return notExists(
    transaction
      .select({ present: sql`1` })
      .from(laterObservation)
      .where(
        and(
          eq(laterObservation.relationId, relationId),
          eq(laterObservation.binId, binId),
          gt(laterObservation.archiveSequence, gapArchiveSequence),
          lte(laterObservation.archiveSequence, asOf),
        ),
      ),
  );
}

/** Returns the latest relationship deletion gap without a superseding observation in the given bin and asOf cutoff. */
export function latestCurrentRelationObservationGap(
  transaction: ArchiveTransaction,
  relationId: SQLWrapper,
  binId: SQLWrapper,
  asOf: bigint,
  aliasName: string,
) {
  const gap = alias(archiveRelationObservationGaps, `${aliasName}_gap`);
  const commit = alias(archiveCommits, `${aliasName}_commit`);
  return transaction
    .select({
      relationId: gap.relationId,
      fromItemId: gap.fromItemId,
      targetItemId: gap.targetItemId,
      commitId: commit.commitId,
      archiveSequence: commit.archiveSequence,
      ordinal: gap.ordinal,
      observedAt: commit.observedAt,
      recordedAt: commit.recordedAt,
      runId: commit.runId,
      binDefinitionVersion: commit.binDefinitionVersion,
    })
    .from(gap)
    .innerJoin(commit, eq(commit.commitId, gap.commitId))
    .where(
      and(
        eq(gap.relationId, relationId),
        eq(commit.binId, binId),
        lte(commit.archiveSequence, asOf),
        relationObservationGapIsCurrent(
          transaction,
          gap.relationId,
          binId,
          commit.archiveSequence,
          asOf,
          `${aliasName}_later_observation`,
        ),
      ),
    )
    .orderBy(
      desc(commit.archiveSequence),
      desc(gap.ordinal),
      desc(commit.commitId),
    )
    .limit(1)
    .as(aliasName);
}
