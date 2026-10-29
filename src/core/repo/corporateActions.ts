// corporate_actions: splits a price feed reported.
import { and, eq, gte, lte } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { corporateActions, type CorporateActionRow } from "@/core/db/schema";
import { nowIso } from "@/core/model/dates";
import { newId } from "./ids";

/** `source` of a split read from a broker's sold lots (the holdings module names it INFERRED_SPLIT_SOURCE). */
const INFERRED_FROM_LOTS = "broker_lots";

/**
 * Store split events; one already stored for the instrument and date stays as it is, except a split inferred from a broker's
 * lots, which a feed listing the same day replaces: the feed's own split is the one its prices are adjusted by.
 */
export async function upsertCorporateActions(db: Db, instrumentId: string, source: string, events: readonly { date: string; ratio: string }[]): Promise<number> {
  if (events.length === 0) return 0;
  const stored = await db.select().from(corporateActions).where(eq(corporateActions.instrumentId, instrumentId));
  const have = new Set(stored.map((r) => r.date));
  let taken = 0;
  if (source !== INFERRED_FROM_LOTS) {
    for (const e of events) {
      const inferred = stored.find((r) => r.date === e.date && r.source === INFERRED_FROM_LOTS);
      if (!inferred) continue;
      await db.update(corporateActions).set({ source, ratio: e.ratio }).where(eq(corporateActions.id, inferred.id));
      taken++;
    }
  }
  const fresh = events.filter((e) => !have.has(e.date));
  if (fresh.length > 0) await db.insert(corporateActions).values(fresh.map((e) => ({ id: newId(), instrumentId, date: e.date, kind: "split" as const, ratio: e.ratio, source, createdAt: nowIso() })));
  return fresh.length + taken;
}

export async function corporateActionsFor(db: Db, instrumentId: string): Promise<CorporateActionRow[]> {
  return db.select().from(corporateActions).where(eq(corporateActions.instrumentId, instrumentId)).orderBy(corporateActions.date);
}

export async function allCorporateActions(db: Db): Promise<CorporateActionRow[]> {
  return db.select().from(corporateActions).orderBy(corporateActions.date);
}

/**
 * Make the stored splits of one source agree with what it listed for [from, to]: new ones are added; stored ones it no longer
 * lists inside that window are removed (a date the feed corrected) only when `mayRemove` (the response carried events at all:
 * Yahoo omits the whole events block when it has none to send, which must not read as "the split never happened"). Splits
 * outside the window are untouched.
 */
export async function syncCorporateActions(db: Db, instrumentId: string, source: string, from: string, to: string, events: readonly { date: string; ratio: string }[], mayRemove: boolean): Promise<{ added: number; removed: CorporateActionRow[] }> {
  const listed = new Set(events.map((e) => e.date));
  if (!mayRemove) return { added: await upsertCorporateActions(db, instrumentId, source, events), removed: [] };
  const inWindow = await db.select().from(corporateActions).where(and(eq(corporateActions.instrumentId, instrumentId), eq(corporateActions.source, source), gte(corporateActions.date, from), lte(corporateActions.date, to)));
  const removed = inWindow.filter((r) => !listed.has(r.date));
  for (const r of removed) await db.delete(corporateActions).where(eq(corporateActions.id, r.id));
  const added = await upsertCorporateActions(db, instrumentId, source, events);
  return { added, removed };
}

export async function deleteCorporateAction(db: Db, id: string): Promise<void> {
  await db.delete(corporateActions).where(eq(corporateActions.id, id));
}
