// Read-side queries the refresh and the Market page need beyond what src/core/repo offers.
// MAX/MIN over date strings and DISTINCT over currency codes are fine in SQL; money never is.

import { desc, and, asc, eq, gte, lte, max, min, ne, notInArray, sql } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { fxRates, instruments, prices, transactions, type FxRate, type Price } from "@/core/db/schema";
import type { IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { ACCRUAL_SOURCE, MANUAL_SOURCE } from "./types";

export async function latestPriceDate(db: Db, instrumentId: string): Promise<IsoDate | null> {
  const [row] = await db.select({ d: max(prices.date) }).from(prices).where(eq(prices.instrumentId, instrumentId));
  return row?.d ?? null;
}

/** Latest date written by a feed (manual rows excluded): the refresh resume point, so a hand-entered later price cannot hide a feed gap. */
/** Earliest stored feed (non-manual) price date, or null. */
export async function earliestFeedPriceDate(db: Db, instrumentId: string): Promise<IsoDate | null> {
  const rows = await db.select({ date: prices.date }).from(prices).where(and(eq(prices.instrumentId, instrumentId), ne(prices.source, MANUAL_SOURCE))).orderBy(asc(prices.date)).limit(1);
  return rows[0]?.date ?? null;
}

export async function latestFeedPriceDate(db: Db, instrumentId: string): Promise<IsoDate | null> {
  const [row] = await db
    .select({ d: max(prices.date) })
    .from(prices)
    .where(and(eq(prices.instrumentId, instrumentId), sql`${prices.source} <> ${MANUAL_SOURCE}`));
  return row?.d ?? null;
}

/** The source of an instrument's latest feed price, or null when it has none. */
export async function latestFeedPriceSource(db: Db, instrumentId: string): Promise<string | null> {
  const [row] = await db
    .select({ source: prices.source })
    .from(prices)
    .where(and(eq(prices.instrumentId, instrumentId), sql`${prices.source} <> ${MANUAL_SOURCE}`))
    .orderBy(desc(prices.date))
    .limit(1);
  return row?.source ?? null;
}

/** Deletes an instrument's feed prices, from whichever feed; those entered by hand and those accrued from its terms stay. */
export async function clearFeedPrices(db: Db, instrumentId: string): Promise<void> {
  await db.delete(prices).where(and(eq(prices.instrumentId, instrumentId), notInArray(prices.source, [MANUAL_SOURCE, ACCRUAL_SOURCE])));
}

/** Dates the user priced by hand; a refresh must leave these rows alone. */
export async function manualPriceDates(db: Db, instrumentId: string): Promise<Set<IsoDate>> {
  const rows = await db
    .select({ date: prices.date })
    .from(prices)
    .where(and(eq(prices.instrumentId, instrumentId), eq(prices.source, MANUAL_SOURCE)));
  return new Set(rows.map((r) => r.date));
}

/** Earliest trade date for one instrument, or across the whole ledger when no id is given. */
export async function earliestTransactionDate(db: Db, instrumentId?: string): Promise<IsoDate | null> {
  const q = db.select({ d: min(transactions.tradeDate) }).from(transactions);
  const [row] = instrumentId === undefined ? await q : await q.where(eq(transactions.instrumentId, instrumentId));
  return row?.d ?? null;
}

/** Every currency that appears on a transaction or an instrument. */
export async function currenciesInUse(db: Db): Promise<Set<string>> {
  const out = new Set<string>();
  for (const r of await db.selectDistinct({ c: transactions.currency }).from(transactions)) out.add(r.c.toUpperCase());
  for (const r of await db.selectDistinct({ c: instruments.currency }).from(instruments)) out.add(r.c.toUpperCase());
  return out;
}

export async function latestFxDate(db: Db, base: string, quote: string): Promise<IsoDate | null> {
  const [row] = await db
    .select({ d: max(fxRates.date) })
    .from(fxRates)
    .where(and(eq(fxRates.base, base), eq(fxRates.quote, quote)));
  return row?.d ?? null;
}

export async function earliestFxDate(db: Db, base: string, quote: string): Promise<IsoDate | null> {
  const [row] = await db
    .select({ d: min(fxRates.date) })
    .from(fxRates)
    .where(and(eq(fxRates.base, base), eq(fxRates.quote, quote)));
  return row?.d ?? null;
}

export async function fxRatesBetween(db: Db, base: string, quote: string, from: IsoDate, to: IsoDate): Promise<FxRate[]> {
  return db
    .select()
    .from(fxRates)
    .where(and(eq(fxRates.base, base), eq(fxRates.quote, quote), gte(fxRates.date, from), lte(fxRates.date, to)))
    .orderBy(asc(fxRates.date));
}

/** The newest price row per instrument. */
export async function latestPrices(db: Db): Promise<Price[]> {
  return db
    .select()
    .from(prices)
    .where(sql`${prices.date} = (select max(p2.date) from prices p2 where p2.instrument_id = ${prices.instrumentId})`)
    .orderBy(asc(prices.instrumentId));
}

/** The newest rate per (base, quote) pair, by pair. */
export async function latestFxRates(db: Db): Promise<FxRate[]> {
  const newest = new Map<string, FxRate>();
  for (const r of await repo.allFxRates(db)) {
    const pair = `${r.base}\u0000${r.quote}`;
    if ((newest.get(pair)?.date ?? "") < r.date) newest.set(pair, r);
  }
  return [...newest].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([, r]) => r);
}
