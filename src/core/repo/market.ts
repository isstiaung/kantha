import { and, asc, eq, desc, sql } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { once } from "@/core/db/once";
import {
  prices,
  fxRates,
  valuations,
  checkpoints,
  type Price,
  type FxRate,
  type Valuation,
  type Checkpoint,
} from "@/core/db/schema";
import { D, type Dec } from "@/core/model/decimal";
import { nowIso, type IsoDate } from "@/core/model/dates";
import type { CheckpointKind } from "@/core/model/enums";
import { newId } from "./ids";

/** Every price, by instrument and then by day. Shared by everything that asks between two writes (`once`). */
export async function allPrices(db: Db): Promise<Price[]> {
  return once(db, "allPrices", () => readAllPrices(db));
}

/**
 * There are lakhs of prices, and a row each spends most of its time on repeating the instrument, currency and source of the row
 * before. So each instrument's days and prices come as one text per currency and source ("2024-01-01 52.1,2024-01-02 52.4"), and
 * are put back in order here. A price is the very text stored, read as a Decimal, as everywhere.
 */
async function readAllPrices(db: Db): Promise<Price[]> {
  const groups = (await db.all(
    sql`SELECT ${prices.instrumentId}, ${prices.currency}, ${prices.source}, group_concat(${prices.date} || ' ' || ${prices.price}) FROM ${prices} GROUP BY ${prices.instrumentId}, ${prices.currency}, ${prices.source} ORDER BY ${prices.instrumentId}`,
  )) as [string, string, string, string][];
  const out: Price[] = [];
  for (let i = 0; i < groups.length; ) {
    const instrumentId = groups[i]![0];
    const own: Price[] = [];
    for (; i < groups.length && groups[i]![0] === instrumentId; i++) {
      const [, currency, source, days] = groups[i]!;
      for (const day of days.split(",")) {
        const at = day.indexOf(" ");
        own.push({ instrumentId, date: day.slice(0, at), price: D(day.slice(at + 1)), currency, source });
      }
    }
    own.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    for (const p of own) out.push(p);
  }
  return out;
}

export async function pricesFor(db: Db, instrumentId: string): Promise<Price[]> {
  return db.select().from(prices).where(eq(prices.instrumentId, instrumentId)).orderBy(desc(prices.date));
}

export async function upsertPrices(db: Db, rows: Price[]): Promise<void> {
  const CHUNK = 200;
  for (let i = 0; i < rows.length; i += CHUNK) {
    await pricesUpsert(db, rows.slice(i, i + CHUNK));
  }
}

/** The statement alone, to run or to put in a `db.batch`. */
export function pricesUpsert(db: Db, rows: Price[]) {
  return db
    .insert(prices)
    .values(rows)
    .onConflictDoUpdate({
      target: [prices.instrumentId, prices.date],
      set: { price: sql`excluded.price`, currency: sql`excluded.currency`, source: sql`excluded.source` },
    });
}

/** Every price of one source for an instrument (an accrual series about to be rebuilt). */
export async function deletePricesBySource(db: Db, instrumentId: string, source: string): Promise<void> {
  await db.delete(prices).where(and(eq(prices.instrumentId, instrumentId), eq(prices.source, source)));
}

export async function deletePrice(db: Db, instrumentId: string, date: IsoDate): Promise<void> {
  await db.delete(prices).where(and(eq(prices.instrumentId, instrumentId), eq(prices.date, date)));
}

/** The rates stored. */
export async function storedFxRates(db: Db): Promise<FxRate[]> {
  return db.select().from(fxRates).orderBy(asc(fxRates.base), asc(fxRates.date));
}

/** What `allFxRates` reads. */
export const FX_RATES_FROM: readonly ((db: Db) => Promise<FxRate[]>)[] = [storedFxRates];

/** Every rate the app converts money at. Every consumer (valuation, flows, realised, cohort, To settle, transfers) reads its rates from here. */
export async function allFxRates(db: Db): Promise<FxRate[]> {
  return (await Promise.all(FX_RATES_FROM.map((read) => read(db)))).flat();
}

export async function upsertFxRates(db: Db, rows: FxRate[]): Promise<void> {
  const CHUNK = 200;
  for (let i = 0; i < rows.length; i += CHUNK) {
    await db
      .insert(fxRates)
      .values(rows.slice(i, i + CHUNK))
      .onConflictDoUpdate({
        target: [fxRates.base, fxRates.quote, fxRates.date],
        set: { rate: sql`excluded.rate`, source: sql`excluded.source` },
      });
  }
}

export async function allValuations(db: Db): Promise<Valuation[]> {
  return db.select().from(valuations).orderBy(asc(valuations.date));
}

export async function addValuation(
  db: Db,
  v: { accountId: string; instrumentId?: string | null; date: IsoDate; value: Dec; currency: string; note?: string },
): Promise<Valuation> {
  const id = newId();
  await db.insert(valuations).values({
    id,
    accountId: v.accountId,
    instrumentId: v.instrumentId ?? null,
    date: v.date,
    value: v.value,
    currency: v.currency,
    note: v.note ?? null,
    createdAt: nowIso(),
  });
  return (await db.query.valuations.findFirst({ where: eq(valuations.id, id) }))!;
}

export async function deleteValuation(db: Db, id: string): Promise<void> {
  await db.delete(valuations).where(eq(valuations.id, id));
}

export async function allCheckpoints(db: Db): Promise<Checkpoint[]> {
  return db.select().from(checkpoints).orderBy(desc(checkpoints.date));
}

export async function addCheckpoint(
  db: Db,
  c: {
    accountId: string;
    date: IsoDate;
    kind: CheckpointKind;
    instrumentId?: string | null;
    quantity?: Dec | null;
    value?: Dec | null;
    currency: string;
    source: string;
    importBatchId?: string | null;
  },
): Promise<void> {
  await db.insert(checkpoints).values({
    id: newId(),
    accountId: c.accountId,
    date: c.date,
    kind: c.kind,
    instrumentId: c.instrumentId ?? null,
    quantity: c.quantity ?? null,
    value: c.value ?? null,
    currency: c.currency,
    source: c.source,
    importBatchId: c.importBatchId ?? null,
    createdAt: nowIso(),
  });
}

/** Removes the checkpoints an import batch wrote (compensation path of commitImport). */
/** Whether this closing balance is already recorded for the account (an overlapping or re-imported statement). */
export async function hasBalanceCheckpoint(db: Db, accountId: string, date: IsoDate, value: Dec): Promise<boolean> {
  const rows = await db.select({ value: checkpoints.value }).from(checkpoints).where(and(eq(checkpoints.accountId, accountId), eq(checkpoints.kind, "balance"), eq(checkpoints.date, date)));
  return rows.some((r) => r.value !== null && r.value.toFixed() === value.toFixed());
}

/** Removes an account's balance checkpoints from one source on one day (a statement balance entered again). */
export async function deleteBalanceCheckpoints(db: Db, accountId: string, date: IsoDate, source: string): Promise<void> {
  await db.delete(checkpoints).where(and(eq(checkpoints.accountId, accountId), eq(checkpoints.kind, "balance"), eq(checkpoints.date, date), eq(checkpoints.source, source)));
}

export async function deleteCheckpointsByAccount(db: Db, accountId: string): Promise<void> {
  await db.delete(checkpoints).where(eq(checkpoints.accountId, accountId));
}

export async function deleteValuationsByAccount(db: Db, accountId: string): Promise<void> {
  await db.delete(valuations).where(eq(valuations.accountId, accountId));
}

export async function deleteCheckpointsByBatch(db: Db, importBatchId: string): Promise<number> {
  const rows = await db.select({ id: checkpoints.id }).from(checkpoints).where(eq(checkpoints.importBatchId, importBatchId));
  for (const r of rows) await db.delete(checkpoints).where(eq(checkpoints.id, r.id));
  return rows.length;
}

/** Remove one source's prices of an instrument on the given dates (points a feed served in error). */
export async function deleteFeedPrices(db: Db, instrumentId: string, source: string, dates: readonly string[]): Promise<void> {
  for (const date of dates) await db.delete(prices).where(and(eq(prices.instrumentId, instrumentId), eq(prices.date, date), eq(prices.source, source)));
}
