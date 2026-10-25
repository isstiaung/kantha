// Refresh orchestrator: FX first (gold needs it), then one instrument at a time, sequential with a
// pause between network calls so free endpoints do not rate-limit us. Every failure is recorded per
// instrument/pair and never aborts the run (best effort, degrade to the last known price).

import type { Db } from "@/core/db/drizzle";
import type { FxRate, Instrument, Price } from "@/core/db/schema";
import { FxIndex } from "@/core/engine/market";
import { addDays, nowIso, type IsoDate, type IsoTimestamp } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { realSleep, withRetry, type HttpGet, type RetryOptions, type Sleep } from "./http";
import { createDefaultSources, resolveSources } from "./resolve";
import { frankfurterSource } from "./sources/frankfurter";
import { currenciesInUse, earliestTransactionDate, latestFxDate, latestFeedPriceDate, manualPriceDates } from "./store";
import type { CorporateAction, FetchResult, FxSource, PriceSource } from "./types";
import { errorMessage } from "./util";

/** Where backfill starts when an instrument has no transactions yet. */
export const DEFAULT_BACKFILL_START: IsoDate = "2014-01-01";
/** Days of prices before the first transaction, so the first day has a price to carry forward. */
export const BACKFILL_LEAD_DAYS = 7;
/** Pause between network calls (ms). */
export const DEFAULT_DELAY_MS = 300;
export const BASE_CURRENCY = "INR";
/** FX pairs always kept current, whatever the ledger holds. */
export const ALWAYS_FX_PAIRS: readonly (readonly [string, string])[] = [["USD", "INR"], ["SGD", "INR"], ["USD", "SGD"]];

export type SkipReason = "manual" | "no-source" | "up-to-date";

export interface InstrumentRefreshResult {
  instrumentId: string;
  name: string;
  /** Source that produced the rows, or the first candidate when all failed; null when none applies. */
  source: string | null;
  fetched: number;
  from: IsoDate;
  to: IsoDate;
  error?: string;
  skipped?: SkipReason;
  corporateActions?: CorporateAction[];
}

export interface FxRefreshResult {
  base: string;
  quote: string;
  source: string;
  fetched: number;
  from: IsoDate;
  to: IsoDate;
  error?: string;
  skipped?: SkipReason;
}

export interface RefreshReport {
  asOf: IsoDate;
  startedAt: IsoTimestamp;
  finishedAt: IsoTimestamp;
  instruments: InstrumentRefreshResult[];
  fx: FxRefreshResult[];
  /** Human-readable "<what>: <error>" lines, for the UI. */
  errors: string[];
}

export interface RefreshOptions {
  /** Last date to fetch (default today). */
  asOf?: IsoDate;
  /** Restrict to these instruments; FX is skipped unless `fx: true`. */
  instrumentIds?: string[];
  /** Ignore what is stored and backfill from the beginning again. */
  force?: boolean;
  onProgress?: (msg: string) => void;
  /** Refresh FX pairs (default: true for a full run, false when `instrumentIds` is given). */
  fx?: boolean;
  // Test seams.
  sleep?: Sleep;
  delayMs?: number;
  retry?: RetryOptions;
  sources?: PriceSource[];
  fxSource?: FxSource;
  now?: () => IsoTimestamp;
}

// -- Settings -----------------------------------------------------------------

export const MARKET_SETTINGS_KEY = "market";

export interface MarketSettings {
  lastRefreshAt: IsoTimestamp | null;
  lastFullRefreshAt: IsoTimestamp | null;
  lastErrors: string[];
}

export async function getMarketSettings(db: Db): Promise<MarketSettings> {
  const stored = (await repo.getSetting<Partial<MarketSettings>>(db, MARKET_SETTINGS_KEY)) ?? {};
  return { lastRefreshAt: null, lastFullRefreshAt: null, lastErrors: [], ...stored };
}

// -- Refresh -------------------------------------------------------------------

export async function refreshMarketData(db: Db, rawHttp: HttpGet, opts: RefreshOptions = {}): Promise<RefreshReport> {
  const now = opts.now ?? nowIso;
  const startedAt = now();
  const asOf = opts.asOf ?? startedAt.slice(0, 10);
  const sleep = opts.sleep ?? realSleep;
  const http = withRetry(rawHttp, { ...opts.retry, sleep: opts.retry?.sleep ?? sleep });
  const delayMs = opts.delayMs ?? DEFAULT_DELAY_MS;
  const progress = opts.onProgress ?? (() => undefined);
  const force = opts.force ?? false;

  let calls = 0;
  const pace = async (): Promise<void> => {
    if (calls++ > 0 && delayMs > 0) await sleep(delayMs);
  };
  const ctx: RunContext = { db, http, asOf, force, pace, progress };

  const wantFx = opts.fx ?? opts.instrumentIds === undefined;
  const fx = wantFx ? await refreshFx(ctx, opts.fxSource ?? frankfurterSource) : [];

  // Gold needs USD/INR for every GC=F date; index what the FX step just stored.
  const fxIndex = new FxIndex(await repo.allFxRates(db));
  const sources = opts.sources ?? createDefaultSources({ usdInr: (date) => fxIndex.rate("USD", BASE_CURRENCY, date) });

  const ids = opts.instrumentIds ? new Set(opts.instrumentIds) : null;
  const all = await repo.listInstruments(db);
  const wanted = ids ? all.filter((i) => ids.has(i.id)) : all;
  const instruments: InstrumentRefreshResult[] = [];
  for (const instr of wanted) instruments.push(await refreshInstrument(ctx, instr, sources));

  const finishedAt = now();
  const errors = [
    ...fx.filter((r) => r.error).map((r) => `FX ${r.base}/${r.quote}: ${r.error}`),
    ...instruments.filter((r) => r.error).map((r) => `${r.name}: ${r.error}`),
  ];
  const report: RefreshReport = { asOf, startedAt, finishedAt, instruments, fx, errors };

  const prev = await getMarketSettings(db);
  const next: MarketSettings = {
    lastRefreshAt: finishedAt,
    lastFullRefreshAt: ids === null ? finishedAt : prev.lastFullRefreshAt,
    lastErrors: errors,
  };
  await repo.setSetting(db, MARKET_SETTINGS_KEY, next);
  return report;
}

interface RunContext {
  db: Db;
  http: HttpGet;
  asOf: IsoDate;
  force: boolean;
  pace: () => Promise<void>;
  progress: (msg: string) => void;
}

/**
 * Where to start fetching: the latest stored date (re-fetched on purpose, because a close captured
 * during market hours is only provisional), else a week before the first transaction, else 2014.
 */
async function instrumentStart(db: Db, instrumentId: string, force: boolean): Promise<IsoDate> {
  if (!force) {
    const latest = await latestFeedPriceDate(db, instrumentId);
    if (latest) return latest;
  }
  const first = await earliestTransactionDate(db, instrumentId);
  return first ? addDays(first, -BACKFILL_LEAD_DAYS) : DEFAULT_BACKFILL_START;
}

async function refreshInstrument(ctx: RunContext, instr: Instrument, sources: readonly PriceSource[]): Promise<InstrumentRefreshResult> {
  const base = { instrumentId: instr.id, name: instr.name, to: ctx.asOf };
  if (instr.manualValued) return { ...base, source: null, fetched: 0, from: ctx.asOf, skipped: "manual" };

  const candidates = resolveSources(instr, sources);
  if (candidates.length === 0) return { ...base, source: null, fetched: 0, from: ctx.asOf, skipped: "no-source" };

  const from = await instrumentStart(ctx.db, instr.id, ctx.force);
  if (from > ctx.asOf) return { ...base, source: candidates[0]?.id ?? null, fetched: 0, from, skipped: "up-to-date" };

  ctx.progress(`${instr.name}: fetching ${from} to ${ctx.asOf}`);
  let used: PriceSource | null = null;
  let result: FetchResult | null = null;
  const failures: string[] = [];
  for (const src of candidates) {
    await ctx.pace();
    try {
      const r = await src.fetchDaily(instr, from, ctx.asOf, ctx.http);
      if (r.points.length > 0) {
        used = src;
        result = r;
        break;
      }
      failures.push(`${src.id}: no data`);
    } catch (e) {
      failures.push(`${src.id}: ${errorMessage(e)}`);
    }
  }
  if (!used || !result) return { ...base, source: candidates[0]?.id ?? null, fetched: 0, from, error: failures.join("; ") };

  const manual = await manualPriceDates(ctx.db, instr.id);
  const sourceId = used.id;
  const rows: Price[] = result.points
    .filter((p) => !manual.has(p.date))
    .map((p) => ({ instrumentId: instr.id, date: p.date, price: p.price, currency: p.currency, source: sourceId }));
  await repo.upsertPrices(ctx.db, rows);
  ctx.progress(`${instr.name}: ${rows.length} prices from ${sourceId}`);
  return { ...base, source: sourceId, fetched: rows.length, from, corporateActions: result.corporateActions ?? [] };
}

/** Pairs to keep: every non-INR currency in use against INR, plus the always-on pairs. */
export function fxPairsFor(currencies: Iterable<string>): [string, string][] {
  const seen = new Set<string>();
  const pairs: [string, string][] = [];
  const add = (b: string, q: string): void => {
    const key = `${b}/${q}`;
    if (b === q || seen.has(key)) return;
    seen.add(key);
    pairs.push([b, q]);
  };
  for (const c of [...currencies].map((c) => c.toUpperCase()).sort()) {
    if (c === BASE_CURRENCY) continue;
    add(c, BASE_CURRENCY);
  }
  for (const [b, q] of ALWAYS_FX_PAIRS) add(b, q);
  return pairs;
}

async function refreshFx(ctx: RunContext, fxSource: FxSource): Promise<FxRefreshResult[]> {
  const { db, asOf, force } = ctx;
  const pairs = fxPairsFor(await currenciesInUse(db));
  const firstTxn = await earliestTransactionDate(db);
  const globalStart = firstTxn ? addDays(firstTxn, -BACKFILL_LEAD_DAYS) : DEFAULT_BACKFILL_START;
  // ECB rates are final once published, so no overlap is needed: resume the day after the last stored one.
  const startFor = async (base: string, quote: string): Promise<IsoDate> => {
    if (force) return globalStart;
    const latest = await latestFxDate(db, base, quote);
    return latest ? addDays(latest, 1) : globalStart;
  };

  const results: FxRefreshResult[] = [];
  for (const [base, quote] of pairs) {
    const result = { base, quote, source: fxSource.id, to: asOf };
    if (!fxSource.supports(base, quote)) {
      results.push({ ...result, fetched: 0, from: asOf, error: `${base}/${quote} is not published by ${fxSource.id}; enter rates manually` });
      continue;
    }
    const from = await startFor(base, quote);
    if (from > asOf) {
      results.push({ ...result, fetched: 0, from, skipped: "up-to-date" });
      continue;
    }
    try {
      await ctx.pace();
      ctx.progress(`FX ${base}/${quote}: fetching ${from} to ${asOf}`);
      const points = await fxSource.fetchRange(base, quote, from, asOf, ctx.http);
      const rows: FxRate[] = points.map((p) => ({ base, quote, date: p.date, rate: p.rate, source: fxSource.id }));
      await repo.upsertFxRates(db, rows);
      results.push({ ...result, fetched: rows.length, from });
    } catch (e) {
      results.push({ ...result, fetched: 0, from, error: errorMessage(e) });
    }
  }
  return results;
}
