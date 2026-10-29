// fund_events: what a fund did to a holding that no trade records. The ledger rows each event stands for are written
// by src/core/fundevents, never here.
import { asc, eq } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { fundEvents, type FundEventRow, type NewFundEventRow } from "@/core/db/schema";
import { nowIso } from "@/core/model/dates";
import { newId } from "./ids";

export type FundEventInput = Omit<NewFundEventRow, "id" | "createdAt" | "updatedAt">;

/** Every event, oldest first (then in the order they were recorded). */
export async function listFundEvents(db: Db): Promise<FundEventRow[]> {
  return db.select().from(fundEvents).orderBy(asc(fundEvents.date), asc(fundEvents.createdAt));
}

/** The events recorded on a holding, oldest first. */
export async function fundEventsFor(db: Db, instrumentId: string): Promise<FundEventRow[]> {
  return db.select().from(fundEvents).where(eq(fundEvents.instrumentId, instrumentId)).orderBy(asc(fundEvents.date), asc(fundEvents.createdAt));
}

export async function getFundEvent(db: Db, id: string): Promise<FundEventRow | undefined> {
  return db.query.fundEvents.findFirst({ where: eq(fundEvents.id, id) });
}

export async function createFundEvent(db: Db, input: FundEventInput): Promise<FundEventRow> {
  const now = nowIso();
  const row: NewFundEventRow = { ...input, id: newId(), createdAt: now, updatedAt: now };
  await db.insert(fundEvents).values(row);
  return (await getFundEvent(db, row.id))!;
}

export async function updateFundEvent(db: Db, id: string, patch: Partial<FundEventInput>): Promise<FundEventRow> {
  await db
    .update(fundEvents)
    .set({ ...patch, updatedAt: nowIso() })
    .where(eq(fundEvents.id, id));
  return (await getFundEvent(db, id))!;
}

/** Removes the event only; its ledger rows go when the events are applied next (src/core/fundevents). */
export async function deleteFundEvent(db: Db, id: string): Promise<void> {
  await db.delete(fundEvents).where(eq(fundEvents.id, id));
}

/** Events recorded on an account's holdings (an account deleted with its data takes them with it). */
export async function deleteFundEventsByAccount(db: Db, accountId: string): Promise<number> {
  const rows = await db.select({ id: fundEvents.id }).from(fundEvents).where(eq(fundEvents.accountId, accountId));
  await db.delete(fundEvents).where(eq(fundEvents.accountId, accountId));
  return rows.length;
}

/** How many events stand on an instrument, as the holding or as where its units went (a side pocket, a merger's target). */
export async function countFundEventsFor(db: Db, instrumentId: string): Promise<number> {
  const rows = await db.select({ instrumentId: fundEvents.instrumentId, params: fundEvents.params }).from(fundEvents);
  return rows.filter((r) => {
    const p = r.params as Record<string, unknown>;
    return r.instrumentId === instrumentId || p.sideInstrumentId === instrumentId || p.toInstrumentId === instrumentId;
  }).length;
}
