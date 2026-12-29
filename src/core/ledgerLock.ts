// One writer of the ledger at a time: an import and everything after its commit, the rebuilds a market refresh starts,
// Start over and Restore. Two rebuilds of one account interleaved write its reconstruction twice (a unique-hash failure, or an
// import's chain aborting after its rows are in).
//
// A FIFO mutex per database. NOT re-entrant: code that holds the lock must not ask for it again, or it waits for itself for
// ever. Take it at the top of a user action or a background job, never inside a core function that a locked caller also uses.
// A price fetch's network part does not hold it: only the ledger work after it does.

import type { Db } from "@/core/db/drizzle";
import { takeBackCutShort } from "@/core/db/whole";
import { writeUnderWay } from "./quiet";

const tails = new WeakMap<Db, Promise<void>>();
const generations = new WeakMap<Db, number>();

/**
 * Which data the database holds: a count of the times it was replaced (Start over, Restore, a rebuild's wipe). Work that
 * spans several holds of the lock (a folder import, one file per hold) takes it at the start and stops when it moves, so it never
 * writes a plan made against data that is gone into the data that replaced it.
 */
export function dataGeneration(db: Db): number {
  return generations.get(db) ?? 0;
}

/** The data is being replaced: called holding the ledger lock, before the replacement. */
export function dataReplaced(db: Db): void {
  generations.set(db, dataGeneration(db) + 1);
}

/**
 * Waits for the ledger and returns its release; calling the release twice does nothing. What a decision cut short left on it is
 * taken back first; where that cannot be done (a full disk) nothing else is written over it, and the reason is thrown. Work that is
 * `replacing` the data (Start over, Restore) takes the lock whatever was left: it goes with the rest.
 */
export async function acquireLedgerLock(db: Db, replacing = false): Promise<() => void> {
  const before = tails.get(db) ?? Promise.resolve();
  let release!: () => void;
  const held = new Promise<void>((r) => (release = r));
  tails.set(db, before.then(() => held));
  // under way while it waits its turn too: a lock of the app between two queued writes would cut the second
  const ended = writeUnderWay();
  await before;
  let done = false;
  const free = () => {
    if (done) return;
    done = true;
    ended();
    release();
  };
  try {
    if (!replacing) await takeBackCutShort(db);
  } catch (e) {
    free();
    throw e;
  }
  return free;
}

/** Runs `fn` holding the ledger lock; the lock is released however `fn` ends. */
export async function withLedgerLock<T>(db: Db, fn: () => Promise<T>, replacing = false): Promise<T> {
  const release = await acquireLedgerLock(db, replacing);
  try {
    return await fn();
  } finally {
    release();
  }
}
