// Work that writes the ledger in several steps, each needing what the last one wrote (an FD found in a statement: its holding,
// then its bank rows): when a step fails, the instruments, transactions and links are put back as they were, so that doing it
// again does not make a second of what the first try made. The caller holds the ledger lock: nothing else writes these meanwhile.

import { eq, inArray, or } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import type { Db } from "@/core/db/drizzle";
import { instruments, prices, transactions, transferLinks } from "@/core/db/schema";

const read = async (db: Db) => ({
  instruments: await db.select().from(instruments),
  transactions: await db.select().from(transactions),
  links: await db.select().from(transferLinks),
});
type Ledger = Awaited<ReturnType<typeof read>>;

export async function allOrNothing<T>(db: Db, work: () => Promise<T>): Promise<T> {
  const before = await read(db);
  try {
    return await work();
  } catch (e) {
    // the first failure is the one to tell
    await putBack(db, before).catch(() => undefined);
    throw e;
  }
}

/** The rows that are new, and those changed or gone as they were. */
function difference<R extends { id: string }>(was: readonly R[], now: readonly R[]): { fresh: string[]; old: R[] } {
  const text = new Map(now.map((r) => [r.id, JSON.stringify(r)]));
  const known = new Set(was.map((r) => r.id));
  return { fresh: now.filter((r) => !known.has(r.id)).map((r) => r.id), old: was.filter((r) => text.get(r.id) !== JSON.stringify(r)) };
}

async function putBack(db: Db, before: Ledger): Promise<void> {
  const now = await read(db);
  const links = difference(before.links, now.links);
  const rows = difference(before.transactions, now.transactions);
  const held = difference(before.instruments, now.instruments);
  const priced = held.fresh.length > 0 ? await db.select({ id: prices.instrumentId }).from(prices).where(inArray(prices.instrumentId, held.fresh)).limit(1) : [];
  const steps: BatchItem<"sqlite">[] = [
    ...links.fresh.map((id) => db.delete(transferLinks).where(eq(transferLinks.id, id))),
    // a row's own links go before it; those it had are written again below
    ...rows.fresh.map((id) => db.delete(transferLinks).where(or(eq(transferLinks.outTxnId, id), eq(transferLinks.inTxnId, id)))),
    ...rows.fresh.map((id) => db.delete(transactions).where(eq(transactions.id, id))),
    ...held.old.map((r) => db.insert(instruments).values(r).onConflictDoUpdate({ target: instruments.id, set: r })),
    ...rows.old.map((r) => db.insert(transactions).values(r).onConflictDoUpdate({ target: transactions.id, set: r })),
    ...links.old.map((r) => db.insert(transferLinks).values(r).onConflictDoUpdate({ target: transferLinks.id, set: r })),
    ...(priced.length > 0 ? [db.delete(prices).where(inArray(prices.instrumentId, held.fresh))] : []),
    ...held.fresh.map((id) => db.delete(instruments).where(eq(instruments.id, id))),
  ];
  const [first, ...rest] = steps;
  if (first) await db.batch([first, ...rest]);
}
