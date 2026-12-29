// Market-data lookups: prices, FX and manual valuations, each as "latest row on or before a date".
// Rows are grouped per key and sorted once; lookups are binary searches over the date column.
// Pure TS: no DB, no Tauri, no DOM.

import type { FxRate, Price, Valuation } from "@/core/db/schema";
import { ONE, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import type { InstrumentKind } from "@/core/model/enums";
import type { StringKey } from "@/strings";

export const DEFAULT_STALE_DAYS = 7;

/** What Reconcile says of a holding with no estimate yet ({name}), and of one whose estimate is old ({name}, {date}). */
export interface EstimateTexts {
  none: StringKey;
  noneDetail: StringKey;
  old: StringKey;
  oldDetail: StringKey;
}
/** Kinds valued by estimates the person enters now and then, never by a feed. None of the app's own; an add-on's (src/addons/property). */
export const ESTIMATED_KINDS: ReadonlyMap<InstrumentKind, EstimateTexts> = new Map();
/** An estimate stands for a year before it is old. */
export const ESTIMATE_STALE_DAYS = 365;

/** How old an instrument's latest price may be before it is stale: an estimate, a year; anything else, `fallback`. */
export function staleDaysFor(kind: InstrumentKind | undefined, fallback: number): number {
  return valuedByEstimates(kind) ? Math.max(ESTIMATE_STALE_DAYS, fallback) : fallback;
}

/** Index of the last element of `sorted` that is ≤ `value`, or -1 when none. */
export function lastIndexLE(sorted: readonly string[], value: string): number {
  let lo = 0;
  let hi = sorted.length - 1;
  let ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if ((sorted[mid] as string) <= value) {
      ans = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return ans;
}

/** Whole days since the epoch for an ISO date; no Date object allocated. */
export function dayNumber(iso: IsoDate): number {
  return Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10)) / 86_400_000;
}

// A date sweep asks about the same date hundreds of times in a row; cache its day number.
let lastIso = "";
let lastDay = 0;
function dayNumberCached(iso: IsoDate): number {
  if (iso !== lastIso) {
    lastIso = iso;
    lastDay = dayNumber(iso);
  }
  return lastDay;
}

function isStale(rowDay: number, asOf: IsoDate, staleDays: number): boolean {
  return dayNumberCached(asOf) - rowDay > staleDays;
}

class Series<T extends { date: IsoDate }> {
  readonly dates: string[];
  readonly rows: T[];
  constructor(rows: T[], compare: (a: T, b: T) => number) {
    rows.sort(compare);
    this.rows = rows;
    this.dates = rows.map((r) => r.date);
  }
  latest(date: IsoDate): T | null {
    const i = lastIndexLE(this.dates, date);
    return i < 0 ? null : (this.rows[i] ?? null);
  }
  first(): T | null {
    return this.rows[0] ?? null;
  }
  /** The first row after `date`. */
  after(date: IsoDate): T | null {
    return this.rows[lastIndexLE(this.dates, date) + 1] ?? null;
  }
}

function byDate<T extends { date: IsoDate }>(a: T, b: T): number {
  return a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
}

function groupBy<R, T>(rows: Iterable<R>, key: (r: R) => string, map: (r: R) => T): Map<string, T[]> {
  const groups = new Map<string, T[]>();
  for (const r of rows) {
    const k = key(r);
    let g = groups.get(k);
    if (!g) {
      g = [];
      groups.set(k, g);
    }
    g.push(map(r));
  }
  return groups;
}

// -- Prices -------------------------------------------------------------------

interface PriceRow {
  date: IsoDate;
  day: number;
  price: Dec;
  currency: string;
  source: string;
}

export interface PricePoint {
  price: Dec;
  currency: string;
  /** Where it came from: a feed, "manual" (entered by hand) or "accrual" (worked out from the terms). */
  source: string;
  date: IsoDate;
  /** True when the price is older than `staleDays` relative to the requested date. */
  stale: boolean;
}

export class PriceIndex {
  private readonly series = new Map<string, Series<PriceRow>>();

  constructor(
    prices: Iterable<Price>,
    readonly staleDays: number = DEFAULT_STALE_DAYS,
  ) {
    const groups = groupBy(
      prices,
      (p) => p.instrumentId,
      (p): PriceRow => ({ date: p.date, day: dayNumber(p.date), price: p.price, currency: p.currency, source: p.source }),
    );
    for (const [id, rows] of groups) this.series.set(id, new Series(rows, byDate));
  }

  has(instrumentId: string): boolean {
    return this.series.has(instrumentId);
  }

  /** Latest price on or before `date`. The returned `price` is the same Decimal object for the same row (safe to memoize by identity). */
  latest(instrumentId: string, date: IsoDate, staleDays: number = this.staleDays): PricePoint | null {
    const row = this.series.get(instrumentId)?.latest(date);
    if (!row) return null;
    return { price: row.price, currency: row.currency, source: row.source, date: row.date, stale: isStale(row.day, date, staleDays) };
  }

  /** The first price there is, whatever its date. */
  earliest(instrumentId: string): PricePoint | null {
    const row = this.series.get(instrumentId)?.first();
    return row ? { price: row.price, currency: row.currency, source: row.source, date: row.date, stale: false } : null;
  }

  /**
   * An asset's value on `date` from its estimates: between two it grows (or falls) at the steady yearly rate that joins them;
   * before the first it is the first; after the last, the last until a new one is entered. Held flat between
   * estimates years apart, the value jumped on the later estimate's date.
   */
  estimate(instrumentId: string, date: IsoDate, staleDays: number = this.staleDays): PricePoint | null {
    const s = this.series.get(instrumentId);
    if (!s) return null;
    const before = s.latest(date);
    if (!before) return this.earliest(instrumentId);
    const next = s.after(date);
    const point = { price: before.price, currency: before.currency, source: before.source, date: before.date, stale: isStale(before.day, date, staleDays) };
    if (!next || next.currency !== before.currency || before.price.lte(0) || next.price.lte(0) || next.day === before.day) return point;
    const t = (dayNumber(date) - before.day) / (next.day - before.day);
    return { ...point, price: before.price.times(next.price.div(before.price).pow(t)).toDecimalPlaces(2), stale: false };
  }
}

/**
 * Whether a kind is valued by estimates. Before the first one it is worth that estimate: the best figure there is. Valued at what
 * it cost until then, entering the estimate read as a gain made on the day it was dated, whatever the years before it
 * had brought.
 */
export function valuedByEstimates(kind: InstrumentKind | undefined): boolean {
  return kind !== undefined && ESTIMATED_KINDS.has(kind);
}

// -- FX ----------------------------------------------------------------------

interface FxRow {
  date: IsoDate;
  rate: Dec;
  /** 1/rate, computed on first use. */
  inverse: Dec | null;
}

export interface FxPoint {
  rate: Dec;
  date: IsoDate;
  /** True when derived from the quote→base rate. */
  inverted: boolean;
}

export class FxIndex {
  private readonly series = new Map<string, Series<FxRow>>();

  constructor(rates: Iterable<FxRate>) {
    const groups = groupBy(
      rates,
      (r) => `${r.base}|${r.quote}`,
      (r): FxRow => ({ date: r.date, rate: r.rate, inverse: null }),
    );
    for (const [k, rows] of groups) this.series.set(k, new Series(rows, byDate));
  }

  /** Latest `base`→`quote` rate on or before `date`: identity when equal, else direct, else inverted, else null. */
  latest(base: string, quote: string, date: IsoDate): FxPoint | null {
    if (base === quote) return { rate: ONE, date, inverted: false };
    const direct = this.series.get(`${base}|${quote}`)?.latest(date);
    if (direct) return { rate: direct.rate, date: direct.date, inverted: false };
    const inv = this.series.get(`${quote}|${base}`)?.latest(date);
    if (inv) {
      inv.inverse ??= ONE.div(inv.rate);
      return { rate: inv.inverse, date: inv.date, inverted: true };
    }
    return null;
  }

  /**
   * Whether the `base`→`quote` rate used on `date` is older than `staleDays`: a value converted at it is not a current value
   * (a failed fetch degrades to the last known rate with a staleness indicator). False for one currency to itself and
   * when there is no rate at all (that value is unpriced instead).
   */
  stale(base: string, quote: string, date: IsoDate, staleDays: number): boolean {
    if (base === quote) return false;
    const p = this.latest(base, quote, date);
    return p !== null && isStale(dayNumber(p.date), date, staleDays);
  }

  /** `1 base = rate quote`. Same Decimal object for the same underlying row (safe to memoize by identity). */
  rate(base: string, quote: string, date: IsoDate): Dec | null {
    if (base === quote) return ONE;
    const direct = this.series.get(`${base}|${quote}`)?.latest(date);
    if (direct) return direct.rate;
    const inv = this.series.get(`${quote}|${base}`)?.latest(date);
    if (inv) {
      inv.inverse ??= ONE.div(inv.rate);
      return inv.inverse;
    }
    return null;
  }
}

// -- Valuations ---------------------------------------------------------------

interface ValuationRow {
  id: string;
  date: IsoDate;
  day: number;
  value: Dec;
  currency: string;
  createdAt: string;
}

export interface ValuationPoint {
  id: string;
  value: Dec;
  currency: string;
  date: IsoDate;
  stale: boolean;
}

function byDateThenCreated(a: ValuationRow, b: ValuationRow): number {
  if (a.date !== b.date) return a.date < b.date ? -1 : 1;
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function valuationKey(accountId: string, instrumentId: string | null): string {
  return `${accountId}|${instrumentId ?? ""}`;
}

export class ValuationIndex {
  private readonly series = new Map<string, Series<ValuationRow>>();
  private readonly accountLevel: string[] = [];

  constructor(
    valuations: Iterable<Valuation>,
    readonly staleDays: number = DEFAULT_STALE_DAYS,
  ) {
    const groups = groupBy(
      valuations,
      (v) => valuationKey(v.accountId, v.instrumentId),
      (v): ValuationRow => ({
        id: v.id,
        date: v.date,
        day: dayNumber(v.date),
        value: v.value,
        currency: v.currency,
        createdAt: v.createdAt,
      }),
    );
    const accountLevel = new Set<string>();
    for (const [k, rows] of groups) {
      this.series.set(k, new Series(rows, byDateThenCreated));
      if (k.endsWith("|")) accountLevel.add(k.slice(0, -1));
    }
    this.accountLevel = [...accountLevel];
  }

  /** Latest valuation on or before `date` for a position (`instrumentId`) or the whole account (`null`). Same-day duplicates: most recently created wins. */
  latest(
    accountId: string,
    instrumentId: string | null,
    date: IsoDate,
    staleDays: number = this.staleDays,
  ): ValuationPoint | null {
    const row = this.series.get(valuationKey(accountId, instrumentId))?.latest(date);
    if (!row) return null;
    return { id: row.id, value: row.value, currency: row.currency, date: row.date, stale: isStale(row.day, date, staleDays) };
  }

  /** Whether any account-level (instrumentId = null) valuation exists for the account, on any date. */
  hasAccountLevel(accountId: string): boolean {
    return this.series.has(valuationKey(accountId, null));
  }

  /** Accounts that have at least one account-level valuation. */
  accountLevelAccounts(): readonly string[] {
    return this.accountLevel;
  }
}
