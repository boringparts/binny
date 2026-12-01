import { archiveWriteClock, type Database, type Transaction } from "@binny/db";
import { eq } from "drizzle-orm";

export type ArchiveTransaction = Transaction;

/**
 * All archive writes and resource lifecycle operations share a short transaction write lock
 * so concurrent submissions, reference registration, and cleanup acquire locks in the same order.
 */
export async function withArchiveWriteLock<T>(
  database: Database,
  operation: (
    transaction: ArchiveTransaction,
    currentSequence: bigint,
  ) => Promise<T>,
): Promise<T> {
  const result = await database.transaction(async (transaction) => {
    const clocks = await transaction
      .select({ lastSequence: archiveWriteClock.lastSequence })
      .from(archiveWriteClock)
      .where(eq(archiveWriteClock.clockId, 1))
      .for("update");
    const clock = clocks[0];
    if (clock === undefined) {
      throw new Error("The archive write clock is not initialized.");
    }
    return {
      value: await operation(transaction, clock.lastSequence),
    };
  });
  return result.value;
}

/** Advances the global sequence only when the same write transaction commits a new archive observation. */
export async function advanceArchiveSequence(
  transaction: ArchiveTransaction,
  currentSequence: bigint,
): Promise<string> {
  const nextSequence = currentSequence + 1n;
  const rows = await transaction
    .update(archiveWriteClock)
    .set({ lastSequence: nextSequence })
    .where(eq(archiveWriteClock.clockId, 1))
    .returning({ lastSequence: archiveWriteClock.lastSequence });
  const row = rows[0];
  if (row === undefined) {
    throw new Error("Could not advance the archive write clock.");
  }
  return row.lastSequence.toString();
}
