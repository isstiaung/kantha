import { eq, asc, count, or, and } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { instruments, instrumentAliases, transactions, type Instrument, type NewInstrument } from "@/core/db/schema";
import { nowIso } from "@/core/model/dates";
import { newId } from "./ids";

export type InstrumentInput = Omit<NewInstrument, "id" | "createdAt" | "updatedAt">;

export async function listInstruments(db: Db): Promise<Instrument[]> {
  return db.select().from(instruments).orderBy(asc(instruments.assetClass), asc(instruments.name));
}

export async function getInstrument(db: Db, id: string): Promise<Instrument | undefined> {
  return db.query.instruments.findFirst({ where: eq(instruments.id, id) });
}

export async function createInstrument(db: Db, input: InstrumentInput): Promise<Instrument> {
  const now = nowIso();
  const row: NewInstrument = { ...input, id: newId(), createdAt: now, updatedAt: now };
  await db.insert(instruments).values(row);
  return (await getInstrument(db, row.id))!;
}

export async function updateInstrument(db: Db, id: string, patch: Partial<InstrumentInput>): Promise<Instrument> {
  await db
    .update(instruments)
    .set({ ...patch, updatedAt: nowIso() })
    .where(eq(instruments.id, id));
  return (await getInstrument(db, id))!;
}

export async function deleteInstrument(db: Db, id: string): Promise<void> {
  const [{ n } = { n: 0 }] = await db
    .select({ n: count() })
    .from(transactions)
    .where(eq(transactions.instrumentId, id));
  if (n > 0) throw new Error(`Instrument has ${n} transactions; delete them first`);
  await db.delete(instrumentAliases).where(eq(instrumentAliases.instrumentId, id));
  await db.delete(instruments).where(eq(instruments.id, id));
}

/** Find by ISIN or symbol (exact, case-insensitive on symbol handled by caller). */
export async function findInstrumentByIdentifier(
  db: Db,
  ref: { isin?: string; symbol?: string },
): Promise<Instrument | undefined> {
  const conds = [];
  if (ref.isin) conds.push(eq(instruments.isin, ref.isin));
  if (ref.symbol) conds.push(eq(instruments.symbol, ref.symbol));
  if (conds.length === 0) return undefined;
  return db.query.instruments.findFirst({ where: conds.length === 1 ? conds[0] : or(...conds) });
}

export async function resolveAlias(db: Db, source: string, rawIdentifier: string): Promise<string | undefined> {
  const row = await db.query.instrumentAliases.findFirst({
    where: and(eq(instrumentAliases.source, source), eq(instrumentAliases.rawIdentifier, rawIdentifier)),
  });
  return row?.instrumentId;
}

export async function saveAlias(db: Db, source: string, rawIdentifier: string, instrumentId: string): Promise<void> {
  await db
    .insert(instrumentAliases)
    .values({ source, rawIdentifier, instrumentId })
    .onConflictDoUpdate({ target: [instrumentAliases.source, instrumentAliases.rawIdentifier], set: { instrumentId } });
}
