import { eq, asc, count, or, and } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { corporateActions, checkpoints, goalLinks, instrumentAliases, instruments, prices, reportedIncome, transactions, valuations, type Instrument, type NewInstrument } from "@/core/db/schema";
import { nowIso } from "@/core/model/dates";
import { wordList } from "@/core/model/labels";
import { t } from "@/strings";
import { newId } from "./ids";
import { countFundEventsFor } from "./fundEvents";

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

/** What keeps an instrument from being deleted (rows, checkpoints, valuations, goal links, fund events); empty when nothing. */
export async function instrumentDeleteBlockers(db: Db, id: string, opts: { exceptTransactions?: boolean } = {}): Promise<string[]> {
  const blockers: string[] = [];
  if (!opts.exceptTransactions) {
    const [{ n: txns } = { n: 0 }] = await db.select({ n: count() }).from(transactions).where(eq(transactions.instrumentId, id));
    if (txns > 0) blockers.push(t("core.errors.blockers.transactions", { count: txns }));
  }
  const [{ n: cps } = { n: 0 }] = await db.select({ n: count() }).from(checkpoints).where(eq(checkpoints.instrumentId, id));
  if (cps > 0) blockers.push(t("core.errors.blockers.statementBalances", { count: cps }));
  const [{ n: vals } = { n: 0 }] = await db.select({ n: count() }).from(valuations).where(eq(valuations.instrumentId, id));
  if (vals > 0) blockers.push(t("core.errors.blockers.valuations", { count: vals }));
  const [{ n: goals } = { n: 0 }] = await db.select({ n: count() }).from(goalLinks).where(eq(goalLinks.instrumentId, id));
  if (goals > 0) blockers.push(t("core.errors.blockers.goalLinks", { count: goals }));
  const events = await countFundEventsFor(db, id);
  if (events > 0) blockers.push(t("core.errors.blockers.fundEvents", { count: events }));
  return blockers;
}

export async function deleteInstrument(db: Db, id: string): Promise<void> {
  // rows that carry money or units stay: the user deletes or re-links them first
  const blockers = await instrumentDeleteBlockers(db, id);
  if (blockers.length > 0) throw new Error(t("core.errors.instrumentInUse", { blockers: wordList(blockers) }));
  // what only describes the instrument goes with it; a reported dividend stays, now without an instrument
  await db.update(reportedIncome).set({ instrumentId: null }).where(eq(reportedIncome.instrumentId, id));
  await db.delete(prices).where(eq(prices.instrumentId, id));
  await db.delete(corporateActions).where(eq(corporateActions.instrumentId, id));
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
