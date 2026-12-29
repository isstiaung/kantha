// Refresh orchestrator: FX first (gold needs it), then one instrument at a time, sequential with a
// pause between network calls so free endpoints do not rate-limit us. Every failure is recorded per
// instrument/pair and never aborts the run (best effort, degrade to the last known price).

import type { Db } from "@/core/db/drizzle";
import type { FxRate, Instrument, Price, Transaction } from "@/core/db/schema";
import { FxIndex } from "@/core/engine/market";
import { addDays, nowIso, type IsoDate, type IsoTimestamp } from "@/core/model/dates";
import { D, type Dec } from "@/core/model/decimal";
import { parseSplitRatio } from "@/core/model/splits";
import * as repo from "@/core/repo";
import { getText, isNotFound, realSleep, withRetry, type HttpGet, type RetryOptions, type Sleep } from "./http";
import { dayClosedAt } from "./closes";
import { feedKey, quietNoFeed } from "./noFeed";
import { createDefaultSources, createFxSources, resolveSources } from "./resolve";
import { AMFI_NAVALL_URL, fundsWithoutCode, parseNavAll, resolveAmfiCodes, type AmfiScheme } from "./sources/amfiCodes";
import { MFAPI_SOURCE_ID, mfapiSource } from "./sources/mfapi";
import { clearFeedPrices, currenciesInUse, earliestFxDate, earliestTransactionDate, latestFxDate, latestFeedPriceDate, latestFeedPriceSource, manualPriceDates, earliestFeedPriceDate } from "./store";
import { MANUAL_SOURCE, priceSourceLabel, type CorporateAction, type FetchResult, type FxSource, type PriceSource } from "./types";
import { errorMessage, glitchDates } from "./util";
import { t } from "@/strings";
import { day } from "@/strings/format";

/** Where backfill starts when an instrument has no transactions yet. */
export const DEFAULT_BACKFILL_START: IsoDate = "2014-01-01";
/** Days of prices before the first transaction, so the first day has a price to carry forward. */
export const BACKFILL_LEAD_DAYS = 7;
/** Pause between network calls (ms). */
export const DEFAULT_DELAY_MS = 300;
export const BASE_CURRENCY = "INR";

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
  /** Splits the feed reported that were not stored before. */
  splitsStored?: number;
  /** Stored splits the feed no longer lists in the window it served (a corrected date), removed. */
  splitsRemoved?: number;
  /** Only the latest price came through: the history from this date is still to be fetched. */
  incompleteFrom?: IsoDate;
  /** Every source tried answered that it does not list the instrument (an HTTP 404). */
  notFound?: true;
  /**
   * No feed listed it at its previous fetch either, with the same symbol and identifiers, and it is not held: its
   * `error` is kept here but left out of the report's `errors`, the saved errors and what keeps the day's prices provisional.
   */
  noFeed?: true;
}

/** An instrument whose price history is still to be fetched: its feed served only the latest price. */
export interface IncompleteHistory {
  instrumentId: string;
  name: string;
  /** The date the history should start from. */
  from: IsoDate;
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
  /** The source does not publish the pair: no refresh will fetch it. */
  unsupported?: true;
}

export interface RefreshReport {
  asOf: IsoDate;
  startedAt: IsoTimestamp;
  finishedAt: IsoTimestamp;
  instruments: InstrumentRefreshResult[];
  fx: FxRefreshResult[];
  /** Human-readable "<what>: <error>" lines, for the UI. */
  errors: string[];
  /** What the refresh settled on its own (scheme codes found from ISINs), for the UI. */
  notes: string[];
  /** Every instrument whose history is still incomplete after this run (this run's and earlier runs'), by name, for the UI. */
  incompleteHistory: IncompleteHistory[];
}

export interface RefreshOptions {
  /** Last date to fetch (default today). */
  asOf?: IsoDate;
  /** Restrict to these instruments; FX is skipped unless `fx: true`. */
  instrumentIds?: string[];
  /** Ignore what is stored and backfill from the beginning again. */
  force?: boolean;
  /**
   * Each instrument's feed prices go before it is fetched, so a date the feed does not serve keeps no other feed's close (a
   * symbol or code edited). Prices entered by hand or accrued from terms stay. Meant with `force`.
   */
  replaceFeedPrices?: boolean;
  onProgress?: (msg: string) => void;
  /** How many instruments are done, of all this refresh asks for. */
  onStep?: (done: number, total: number) => void;
  /** Refresh FX pairs (default: true for a full run, false when `instrumentIds` is given). */
  fx?: boolean;
  // Test seams.
  sleep?: Sleep;
  delayMs?: number;
  retry?: RetryOptions;
  sources?: PriceSource[];
  fxSources?: FxSource[];
  now?: () => IsoTimestamp;
}

// -- Settings -----------------------------------------------------------------

export const MARKET_SETTINGS_KEY = "market";

export interface MarketSettings {
  /** Per instrument, "<start date>|<source>" its history was last fetched in full from. */
  backfilled?: Record<string, string>;
  /** Per instrument, the date from which a split-reporting source has served its events without a gap. */
  eventsFrom?: Record<string, IsoDate>;
  /** Per instrument, the date its price history is still to be fetched from: the feed served only the latest price. */
  incompleteHistory?: Record<string, IsoDate>;
  /** Per FX pair ("USD/INR"), "<start date>|<source>" its history was last fetched back to (an earlier statement arrived). */
  fxBackfilled?: Record<string, string>;
  /** Per instrument, the feed (`feedKey`) every source of which answered "not found" at its last fetch. */
  notFound?: Record<string, string>;
  /** What failed in the last full refresh (instrument ids, and "fx" for any pair): its prices are not final yet. */
  lastFullRefreshFailed?: string[];
  lastRefreshAt: IsoTimestamp | null;
  lastFullRefreshAt: IsoTimestamp | null;
  lastErrors: string[];
  /**
   * What each line of `lastErrors` is about, in the same order: an instrument's id, `ERRORS_OF_FX` for a currency pair,
   * `ERRORS_OF_CODES` for the AMFI scheme codes. A run for a few instruments replaces the lines of what it covered by this,
   * never by reading the lines, which are written for the reader in the language of the day.
   */
  lastErrorsOf?: string[];
}

export const ERRORS_OF_FX = "fx";
export const ERRORS_OF_CODES = "codes";

export async function getMarketSettings(db: Db): Promise<MarketSettings> {
  const stored = (await repo.getSetting<Partial<MarketSettings>>(db, MARKET_SETTINGS_KEY)) ?? {};
  return { lastRefreshAt: null, lastFullRefreshAt: null, lastErrors: [], ...stored };
}

/**
 * Whether the prices dated `asOf` may still be provisional: no full refresh has run since every feed closed that day
 * (`dayClosedAt`). A refresh re-fetches from the latest stored day inclusive, so one after the close makes them final. A
 * run for a few instruments (a row's Refresh, prices fetched for a new instrument) leaves the others as they were. A full
 * run in which something failed made nothing final for what failed: a refresh is needed until a full run comes through clean.
 */
export function refreshNeededForFinalPrices(settings: Pick<MarketSettings, "lastFullRefreshAt" | "lastFullRefreshFailed">, asOf: IsoDate): boolean {
  if ((settings.lastFullRefreshFailed ?? []).length > 0) return true;
  return settings.lastFullRefreshAt === null || Date.parse(settings.lastFullRefreshAt) < dayClosedAt(asOf);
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
  const notes: string[] = [];
  const ctx: RunContext = { db, http, asOf, force, pace, progress, note: (m) => void (notes.includes(m) || notes.push(m)), replaceFeedPrices: opts.replaceFeedPrices ?? false, cleared: new Set() };

  const wantFx = opts.fx ?? opts.instrumentIds === undefined;
  const fxBackfilled = { ...((await getMarketSettings(db)).fxBackfilled ?? {}) };
  const fx = wantFx ? await refreshFx(ctx, opts.fxSources ?? (await createFxSources(db)), fxBackfilled) : [];

  // Gold needs USD/INR for every GC=F date; index what the FX step just stored.
  const fxIndex = new FxIndex(await repo.allFxRates(db));
  const sources = opts.sources ?? createDefaultSources({ usdInr: (date) => fxIndex.rate("USD", BASE_CURRENCY, date) });

  const ids = opts.instrumentIds ? new Set(opts.instrumentIds) : null;
  const codeErrors: string[] = [];
  // A fund that arrived with only an ISIN gets its AMFI scheme code first, so mfapi can price it.
  {
    const listed = await repo.listInstruments(db);
    const pending = ids ? listed.filter((i) => ids.has(i.id)) : listed;
    if (fundsWithoutCode(pending).length > 0) {
      try {
        await pace();
        const r = await resolveAmfiCodes(db, http, pending);
        if (r.resolved.length > 0) notes.push(t("market.refresh.codesFound", { count: r.resolved.length, list: r.resolved.map((x) => t("market.refresh.codeItem", { name: x.instrument.name, code: x.schemeCode })).join("; ") }));
        if (r.unlisted.length > 0) notes.push(t("market.refresh.codesUnlisted", { count: r.unlisted.length, list: r.unlisted.map((x) => x.name).join("; ") }));
      } catch (e) {
        codeErrors.push(t("market.refresh.codesFailed", { reason: errorMessage(e) }));
      }
    }
  }
  const all = await repo.listInstruments(db);
  const wanted = ids ? all.filter((i) => ids.has(i.id)) : all;
  const settings = await getMarketSettings(db);
  const memo: RefreshMemo = { backfilled: { ...(settings.backfilled ?? {}) }, eventsFrom: { ...(settings.eventsFrom ?? {}) }, incomplete: { ...(settings.incompleteHistory ?? {}) } };
  const instruments: InstrumentRefreshResult[] = [];
  opts.onStep?.(0, wanted.length);
  for (const instr of wanted) {
    instruments.push(await refreshInstrument(ctx, instr, sources, memo));
    await fillEarlyNav(ctx, instr, memo);
    opts.onStep?.(instruments.length, wanted.length);
  }
  // a feed that served only its latest price (the mirror stalled on the history) is asked once more, after all the others: it
  // is often fine minutes later. A plain error (a symbol the feed does not list) is not retried
  for (const [i, instr] of wanted.entries()) {
    if (instruments[i]!.incompleteFrom === undefined) continue;
    progress(t("market.refresh.askingAgain", { name: instr.name }));
    const again = await refreshInstrument(ctx, (await repo.getInstrument(db, instr.id)) ?? instr, sources, memo);
    // a retry that fails outright leaves the first attempt's latest price as the outcome
    if (!again.error) instruments[i] = again;
    if (instruments[i]!.incompleteFrom !== undefined) progress(t("market.refresh.stillIncomplete", { name: instr.name }));
  }
  // what a refresh can no longer fetch (deleted, valued by hand, no feed) leaves the list
  const byId = new Map(all.map((i) => [i.id, i]));
  // an instrument no feed lists: remembered with the feed asked; one not held that no feed listed last time either is not
  // listed among the failures again. A fetch that worked, or a feed changed since, starts afresh
  const notFound: Record<string, string> = Object.fromEntries(Object.entries(settings.notFound ?? {}).filter(([id]) => byId.has(id)));
  for (const [i, instr] of wanted.entries()) {
    const r = instruments[i]!;
    if (r.skipped) continue;
    if (!r.error) delete notFound[instr.id];
    else if (r.notFound) {
      const current = (await repo.getInstrument(db, instr.id)) ?? instr;
      if (await quietNoFeed(db, current, settings.notFound)) instruments[i] = { ...r, noFeed: true };
      notFound[instr.id] = feedKey(current);
    }
  }
  for (const id of Object.keys(memo.incomplete)) {
    const instr = byId.get(id);
    if (!instr || instr.manualValued || resolveSources(instr, sources).length === 0) delete memo.incomplete[id];
  }
  const incompleteHistory = Object.entries(memo.incomplete)
    .map(([instrumentId, from]) => ({ instrumentId, name: byId.get(instrumentId)!.name, from }))
    .sort((a, b) => a.name.localeCompare(b.name));

  const finishedAt = now();
  // a failed code lookup only matters when a fund that needed it went unpriced; otherwise the history portal served
  const uncodedFailed = instruments.some((r) => r.error && !r.noFeed && fundsWithoutCode(all.filter((i) => i.id === r.instrumentId)).length > 0);
  if (codeErrors.length > 0 && !uncodedFailed) notes.push(...codeErrors.map((error) => t("market.refresh.codesFailedButPriced", { error })));
  // each line with what it is about, so a later run knows whose line it replaces without reading it
  const failed: { of: string; line: string }[] = [
    ...(uncodedFailed ? codeErrors.map((line) => ({ of: ERRORS_OF_CODES, line })) : []),
    ...fx.filter((r) => r.error).map((r) => ({ of: ERRORS_OF_FX, line: t("market.refresh.rateFailed", { pair: `${r.base}/${r.quote}`, reason: r.error! }) })),
    ...instruments.filter((r) => r.error && !r.noFeed).map((r) => ({ of: r.instrumentId, line: t("market.refresh.instrumentFailed", { name: r.name, reason: r.error! }) })),
  ];
  const errors = failed.map((f) => f.line);
  const report: RefreshReport = { asOf, startedAt, finishedAt, instruments, fx, errors, notes, incompleteHistory };

  const prev = await getMarketSettings(db);
  // a run for a few instruments replaces only the error lines of what it covered. A line saved before each carried what
  // it is about is known by how it was written then
  const prevOf = prev.lastErrorsOf && prev.lastErrorsOf.length === prev.lastErrors.length ? prev.lastErrorsOf : [];
  const covered = (line: string, of: string | undefined): boolean => {
    if (ids === null || of === ERRORS_OF_CODES) return true;
    if (of === ERRORS_OF_FX) return wantFx;
    if (of) return ids.has(of);
    return wanted.some((i) => line.startsWith(`${i.name}: `)) || (wantFx && line.startsWith("FX ")) || line.startsWith("AMFI scheme codes: ");
  };
  const kept = prev.lastErrors.map((line, i) => ({ of: prevOf[i] ?? "", line })).filter((f) => !covered(f.line, f.of || undefined));
  const next: MarketSettings = {
    lastRefreshAt: finishedAt,
    lastFullRefreshAt: ids === null ? finishedAt : prev.lastFullRefreshAt,
    lastErrors: [...kept, ...failed].map((f) => f.line),
    lastErrorsOf: [...kept, ...failed].map((f) => f.of),
    backfilled: memo.backfilled,
    eventsFrom: memo.eventsFrom,
    incompleteHistory: memo.incomplete,
    notFound,
    fxBackfilled,
    // a full run decides what is final; a failed instrument or pair keeps the day provisional until a clean full run
    lastFullRefreshFailed:
      ids === null
        ? [...instruments.filter((r) => r.error && !r.noFeed).map((r) => r.instrumentId), ...(fx.some((r) => r.error && !r.unsupported) ? ["fx"] : [])]
        : (prev.lastFullRefreshFailed ?? []),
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
  /** A line for the report's notes. */
  note: (msg: string) => void;
  replaceFeedPrices: boolean;
  /** Instruments whose feed prices this run cleared already (a retry must not clear the first attempt's price). */
  cleared: Set<string>;
  /** AMFI's NAV list by ISIN, downloaded at most once in a run, when a listed fund's ticker has gone quiet. */
  schemes?: Promise<Map<string, AmfiScheme>>;
}

/** A feed whose latest close is this many days old has ended for that ticker: no market stays shut that long. */
export const FEED_ENDED_DAYS = 10;

/** A fund that trades on an exchange: AMFI publishes its NAV under the same ISIN a broker's reports carry. */
function listedFund(instr: Instrument): boolean {
  return instr.kind === "etf" && /^INF[A-Z0-9]{9}$/i.test(instr.isin?.trim() ?? "");
}

/**
 * A listed fund's NAV history, for when its exchange ticker gives nothing: the scheme AMFI lists under the fund's
 * ISIN, priced through mfapi from the start of the history the ledger needs. Null when AMFI does not list the ISIN.
 */
async function navOfListedFund(ctx: RunContext, instr: Instrument): Promise<{ result: FetchResult; from: IsoDate; scheme: AmfiScheme } | null> {
  if (!ctx.schemes) {
    await ctx.pace();
    ctx.schemes = getText(ctx.http, AMFI_NAVALL_URL).then(parseNavAll);
    // a failed download is asked again for the next fund, not remembered as the answer
    ctx.schemes.catch(() => delete ctx.schemes);
  }
  const scheme = (await ctx.schemes).get(instr.isin!.trim().toUpperCase());
  if (!scheme) return null;
  const from = await wantedHistoryStart(ctx.db, instr.id);
  await ctx.pace();
  const result = await mfapiSource.fetchDaily({ ...instr, identifiers: { ...instr.identifiers, amfi: scheme.schemeCode } }, from, ctx.asOf, ctx.http);
  return { result, from, scheme };
}

/**
 * A listed fund whose exchange feed begins after the units were first held: the feed answers for the whole range asked
 * and its first close is months later (a ticker listed, renamed or re-keyed since). Until that first close the fund is priced
 * at its NAV, which AMFI has published for every day of its life under the same ISIN, carried at the premium or discount the
 * ledger's own trades of it paid over that day's NAV (`scaleNavToTrades`); from the first close on, the traded
 * price stands as before. Without this the days before the first close are valued at what was paid, and a period that starts
 * in them counts the whole rise since the purchase as its own gain. A fund already priced at its NAV, one with a price source
 * set by hand, and one valued by hand are left alone. An ISIN AMFI does not list is remembered and not asked again.
 */
async function fillEarlyNav(ctx: RunContext, instr: Instrument, memo: RefreshMemo): Promise<void> {
  if (!listedFund(instr) || instr.manualValued || instr.identifiers["amfi"] !== undefined || instr.priceSource?.trim()) return;
  const wanted = await wantedHistoryStart(ctx.db, instr.id);
  const first = await earliestFeedPriceDate(ctx.db, instr.id);
  if (!first || first <= addDays(wanted, FEED_ENDED_DAYS)) return;
  const key = `${instr.id}|nav`;
  // the ISIN is part of what was asked: one corrected since is a new question
  const asked = `${wanted}|${first}|${instr.isin!.trim().toUpperCase()}`;
  if (memo.backfilled[key] === asked) return;
  try {
    const nav = await navOfListedFund(ctx, instr);
    const manual = await manualPriceDates(ctx.db, instr.id);
    // what a unit traded at on the ledger's own trade days before the first close: the NAV is carried at that day's premium or
    // discount
    const own = (await repo.listTransactions(ctx.db, { instrumentId: instr.id }, { limit: 1_000_000, offset: 0 })).rows;
    const navPoints = (nav?.result.points ?? []).map((p) => ({ date: p.date, price: p.price }));
    const scaled = scaleNavToTrades(navPoints, tradePricesBefore(own, first));
    const rows: Price[] = (nav?.result.points ?? [])
      .filter((p) => p.date < first && !manual.has(p.date))
      .map((p) => ({ instrumentId: instr.id, date: p.date, price: scaled.get(p.date) ?? p.price, currency: p.currency, source: MFAPI_SOURCE_ID }));
    if (rows.length > 0) {
      await repo.upsertPrices(ctx.db, rows);
      const from = rows.reduce((m, r) => (r.date < m ? r.date : m), rows[0]!.date);
      ctx.note(t("market.refresh.navFilled", { name: instr.name, fund: nav!.scheme.schemeName, code: nav!.scheme.schemeCode, from, first }));
    } else if (await answered(ctx, nav)) memo.backfilled[key] = asked;
    else ctx.note(t("market.refresh.navEmpty", { name: instr.name, first }));
  } catch (e) {
    // asked again at the next refresh
    ctx.note(t("market.refresh.navFailed", { name: instr.name, first, reason: errorMessage(e) }));
  }
}

/**
 * The price a unit traded at on each day the ledger bought or sold the fund before `before` (the feed's first close): the
 * day's trades' units weighted (their own price, else amount over units). Days with no units are left out.
 */
export function tradePricesBefore(rows: readonly Pick<Transaction, "type" | "tradeDate" | "quantity" | "price" | "amount">[], before: IsoDate): { date: IsoDate; price: Dec }[] {
  const days = new Map<IsoDate, { value: Dec; units: Dec }>();
  for (const t of rows) {
    if ((t.type !== "BUY" && t.type !== "SELL") || t.tradeDate >= before || !t.quantity || !t.quantity.abs().gt(0)) continue;
    const units = t.quantity.abs();
    const unitPrice = t.price && t.price.gt(0) ? t.price : t.amount.abs().div(units);
    if (!unitPrice.gt(0)) continue;
    const d = days.get(t.tradeDate) ?? { value: D(0), units: D(0) };
    days.set(t.tradeDate, { value: d.value.plus(unitPrice.times(units)), units: d.units.plus(units) });
  }
  return [...days].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)).map(([date, d]) => ({ date, price: d.value.div(d.units) }));
}

/**
 * A listed fund's NAV carried at the premium or discount its units traded at: each NAV
 * day is scaled by trade price ÷ NAV of the nearest of the ledger's trade days on or before it, else the nearest after it. A
 * trade day's NAV is that day's, else the last before it, else the first after it. With no trade day, or no NAV to set one
 * against, the NAV stands as published. Returns the scaled price by date.
 */
export function scaleNavToTrades(nav: readonly { date: IsoDate; price: Dec }[], trades: readonly { date: IsoDate; price: Dec }[]): Map<IsoDate, Dec> {
  const points = [...nav].filter((p) => p.price.gt(0)).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const out = new Map<IsoDate, Dec>(points.map((p) => [p.date, p.price]));
  if (points.length === 0) return out;
  const navOn = (date: IsoDate): Dec => ([...points].reverse().find((p) => p.date <= date) ?? points[0]!).price;
  const ratios = trades.map((t) => ({ date: t.date, ratio: t.price.div(navOn(t.date)) }));
  if (ratios.length === 0) return out;
  for (const p of points) {
    const r = [...ratios].reverse().find((x) => x.date <= p.date) ?? ratios[0]!;
    out.set(p.date, p.price.times(r.ratio).toDecimalPlaces(6));
  }
  return out;
}

/**
 * Whether a NAV question that brought no rows before the first close was answered, and so is not asked again: AMFI's list was
 * read whole (it lists schemes) and does not carry the ISIN, or the scheme's NAV history came whole and has no day before the
 * first close. A list with no schemes, or a history with no rows at all, is a download cut short, not an answer.
 */
async function answered(ctx: RunContext, nav: Awaited<ReturnType<typeof navOfListedFund>>): Promise<boolean> {
  if (nav === null) return ctx.schemes !== undefined && (await ctx.schemes).size > 0;
  return !nav.result.partial && nav.result.points.length > 0;
}

interface RefreshMemo {
  backfilled: Record<string, string>;
  eventsFrom: Record<string, IsoDate>;
  incomplete: Record<string, IsoDate>;
}

/**
 * Where to start fetching: the latest stored date (re-fetched on purpose, because a close captured
 * during market hours is only provisional), else a week before the first transaction, else 2014.
 * When the ledger now reaches back before the stored series (an earlier tradebook arrived, a fund
 * got its scheme code after a few portal weeks), the whole history is fetched from that earlier
 * start once; `backfilled` remembers the start each instrument was last fetched from, so a
 * feed that simply has no older data is not asked again every day. A source that reports splits is
 * asked from the start once more when its events have not been served from there: a split
 * sits in the feed's events for the window fetched, and a window of recent days would never show
 * one from last year. A history a feed served only in part is asked for again from where it should have started.
 */
async function instrumentStart(db: Db, instrumentId: string, source: PriceSource, force: boolean, memo: RefreshMemo): Promise<Start> {
  const start = await storedStart(db, instrumentId, source, force, memo);
  const missing = memo.incomplete[instrumentId];
  return missing !== undefined && missing < start.from ? { ...start, from: missing, eventsOnly: false } : start;
}

interface Start {
  from: IsoDate;
  backfill: boolean;
  eventsOnly: boolean;
  latest: IsoDate | null;
}

/** Where an instrument's price history should start: a week before its first transaction, else 2014. */
export async function wantedHistoryStart(db: Db, instrumentId: string): Promise<IsoDate> {
  const first = await earliestTransactionDate(db, instrumentId);
  if (first) return addDays(first, -BACKFILL_LEAD_DAYS);
  // an index the portfolio is compared with holds nothing: its history is wanted from the ledger's first day, so a comparison
  // over the whole history has a price on its first day
  if ((await repo.getInstrument(db, instrumentId))?.kind === "index") {
    const ledgerFirst = await earliestTransactionDate(db);
    if (ledgerFirst) return addDays(ledgerFirst, -BACKFILL_LEAD_DAYS);
  }
  return DEFAULT_BACKFILL_START;
}

/**
 * The stored feed series starts after the history the ledger now needs (an earlier tradebook arrived), and the leading source
 * has not already been asked for it from there (`backfilled`). The refresh and the fetch after an import share it.
 */
export function needsEarlierHistory(wanted: IsoDate, earliestFeedPrice: IsoDate | null, backfilled: string | undefined, sourceId: string): boolean {
  return earliestFeedPrice !== null && wanted < earliestFeedPrice && backfilled !== `${wanted}|${sourceId}`;
}

async function storedStart(db: Db, instrumentId: string, source: PriceSource, force: boolean, memo: RefreshMemo): Promise<Start> {
  const wanted = await wantedHistoryStart(db, instrumentId);
  if (force) return { from: wanted, backfill: true, eventsOnly: false, latest: null };
  const latest = await latestFeedPriceDate(db, instrumentId);
  if (!latest) return { from: wanted, backfill: true, eventsOnly: false, latest: null };
  const earliest = await earliestFeedPriceDate(db, instrumentId);
  // a new leading source (mfapi once the scheme code is known) gets to fill the history the old one could not
  if (needsEarlierHistory(wanted, earliest, memo.backfilled[instrumentId], source.id)) return { from: wanted, backfill: true, eventsOnly: false, latest };
  // a series another source stored (a source replaced: gold at the Indian rate) is fetched again in full, once
  const storedBy = await latestFeedPriceSource(db, instrumentId);
  if (storedBy !== null && storedBy !== source.id && memo.backfilled[instrumentId] !== `${wanted}|${source.id}`) return { from: wanted, backfill: true, eventsOnly: false, latest };
  // the prices are there; only the events are not known from the start: a source that reports none resumes from the latest price
  const eventsFrom = memo.eventsFrom[instrumentId];
  if (source.reportsCorporateActions && (eventsFrom === undefined || eventsFrom > wanted)) return { from: wanted, backfill: true, eventsOnly: true, latest };
  return { from: latest, backfill: false, eventsOnly: false, latest };
}

async function refreshInstrument(ctx: RunContext, instr: Instrument, sources: readonly PriceSource[], memo: RefreshMemo): Promise<InstrumentRefreshResult> {
  const base = { instrumentId: instr.id, name: instr.name, to: ctx.asOf };
  if (instr.manualValued) return { ...base, source: null, fetched: 0, from: ctx.asOf, skipped: "manual" };

  const candidates = resolveSources(instr, sources);
  if (candidates.length === 0) return { ...base, source: null, fetched: 0, from: ctx.asOf, skipped: "no-source" };
  if (ctx.replaceFeedPrices && !ctx.cleared.has(instr.id)) {
    ctx.cleared.add(instr.id);
    await clearFeedPrices(ctx.db, instr.id);
  }

  const start = await instrumentStart(ctx.db, instr.id, candidates[0]!, ctx.force, memo);
  const { from } = start;
  const fromFor = (src: PriceSource): IsoDate => (start.eventsOnly && !src.reportsCorporateActions && start.latest ? start.latest : from);
  if (from > ctx.asOf) return { ...base, source: candidates[0]?.id ?? null, fetched: 0, from, skipped: "up-to-date" };

  ctx.progress(t("market.refresh.fetching", { name: instr.name, from, to: ctx.asOf }));
  let used: PriceSource | null = null;
  let result: FetchResult | null = null;
  let usedFrom = from;
  const failures: string[] = [];
  let unknownTicker = false;
  // every source answered that it does not list the instrument; an empty answer or a failed request is not that
  let notFound = true;
  for (const src of candidates) {
    await ctx.pace();
    try {
      const srcFrom = fromFor(src);
      const r = await src.fetchDaily(instr, srcFrom, ctx.asOf, ctx.http);
      if (r.points.length > 0) {
        used = src;
        result = r;
        usedFrom = srcFrom;
        break;
      }
      failures.push(t("market.refresh.sourceFailed", { source: priceSourceLabel(src.id), reason: t("market.refresh.noPrices") }));
      notFound = false;
    } catch (e) {
      if (isNotFound(e)) unknownTicker = true;
      else notFound = false;
      failures.push(t("market.refresh.sourceFailed", { source: priceSourceLabel(src.id), reason: errorMessage(e) }));
    }
  }
  // A listed fund whose ticker the feed no longer knows, or whose closes stopped well short of today (a renamed ticker keeps
  // serving its old history and nothing since), is priced at its NAV, found from its ISIN. A short quiet window
  // (a holiday) or a failed request is neither.
  let nowAtNav: AmfiScheme | null = null;
  if (listedFund(instr) && instr.identifiers["amfi"] === undefined && !instr.priceSource?.trim()) {
    const lastClose = result ? result.points.reduce((m, p) => (p.date > m ? p.date : m), "") : "";
    const endedBefore = addDays(ctx.asOf, -FEED_ENDED_DAYS);
    const ended = result ? lastClose < endedBefore : unknownTicker || from <= endedBefore;
    if (ended) {
      try {
        const nav = await navOfListedFund(ctx, instr);
        if (!nav) failures.push(t("market.refresh.navNotTaken", { reason: t("market.refresh.navNotListed") }));
        else if (nav.result.points.some((p) => p.date > lastClose)) {
          used = mfapiSource;
          result = { ...nav.result, resolved: { amfi: nav.scheme.schemeCode, amfi_name: nav.scheme.schemeName } };
          usedFrom = nav.from;
          nowAtNav = nav.scheme;
        } else {
          failures.push(t("market.refresh.navNotTaken", { reason: t("market.refresh.navNothingLater") }));
          notFound = false;
        }
      } catch (e) {
        failures.push(t("market.refresh.navNotTaken", { reason: errorMessage(e) }));
        notFound = false;
      }
    }
  }
  if (!used || !result) return { ...base, source: candidates[0]?.id ?? null, fetched: 0, from, error: failures.join("; "), ...(notFound ? { notFound: true as const } : {}) };

  for (const n of result.notes ?? []) ctx.note(n);
  const manual = await manualPriceDates(ctx.db, instr.id);
  const sourceId = used.id;
  // the feed's split events are kept, so holdings that span a split can be adjusted. Within the window it served, the
  // feed's list is the truth: a split it no longer lists there (a corrected date) goes, so no split is ever applied twice
  let splitsStored = 0;
  let splitsRemoved = 0;
  if (used.reportsCorporateActions) {
    const splits = (result.corporateActions ?? []).filter((a) => a.kind === "split" && a.ratio && parseSplitRatio(a.ratio)).map((a) => ({ date: a.date, ratio: a.ratio! }));
    // a response without any event (no dividend, no split) may be one whose events block was left out: it removes nothing
    const synced = await repo.syncCorporateActions(ctx.db, instr.id, sourceId, usedFrom, ctx.asOf, splits, (result.corporateActions ?? []).length > 0);
    splitsStored = synced.added;
    splitsRemoved = synced.removed.length;
    if (splitsStored > 0) ctx.note(t("market.refresh.splits", { name: instr.name, count: splitsStored, source: priceSourceLabel(sourceId), list: splits.map((s) => t("market.refresh.splitItem", { ratio: s.ratio, date: s.date })).join("; ") }));
    if (splitsRemoved > 0) ctx.note(t("market.refresh.splitsRemoved", { name: instr.name, source: priceSourceLabel(sourceId), list: synced.removed.map((s) => t("market.refresh.splitItem", { ratio: s.ratio, date: s.date })).join("; ") }));
    if (!result.partial) {
      const known = memo.eventsFrom[instr.id];
      memo.eventsFrom[instr.id] = known === undefined || usedFrom < known ? usedFrom : known;
    }
  }
  // such a feed's close is the traded price divided by every split since: put them back, so the stored price is what the units
  // held that day traded at. The splits are the stored ones: this response's, and any after its window
  // only the source's own splits: one inferred from a broker's lots is not something this feed adjusted for
  const splitsKnown: { date: IsoDate; ratio: Dec }[] = [];
  if (used.reportsCorporateActions) for (const c of await repo.corporateActionsFor(ctx.db, instr.id)) if (c.source === sourceId) splitsKnown.push({ date: c.date, ratio: parseSplitRatio(c.ratio) ?? D(1) });
  const traded = (date: IsoDate, price: Dec): Dec => {
    let p = price;
    for (const s of splitsKnown) if (s.date > date) p = p.times(s.ratio);
    return p.eq(price) ? price : p.gte(1) ? p.toDecimalPlaces(4) : p.toSignificantDigits(8);
  };
  // a provisional point (an opening rate) does not replace a price this source stored for its day
  const storedBySource = result.points.some((p) => p.keepStored) ? new Set((await repo.pricesFor(ctx.db, instr.id)).filter((p) => p.source === sourceId).map((p) => p.date)) : new Set<IsoDate>();
  let rows: Price[] = result.points
    .filter((p) => !manual.has(p.date) && !(p.keepStored && storedBySource.has(p.date)))
    .map((p) => ({ instrumentId: instr.id, date: p.date, price: traded(p.date, p.price), currency: p.currency, source: sourceId }));
  // a short run of closes far from both neighbours is the feed's error, not a market: it is not stored, and a copy stored
  // earlier goes
  const merged = new Map<IsoDate, Dec>();
  for (const p of await repo.pricesFor(ctx.db, instr.id)) if (p.source === sourceId) merged.set(p.date, p.price);
  for (const r of rows) merged.set(r.date, r.price);
  const glitches = new Set(glitchDates([...merged].map(([date, price]) => ({ date, price }))));
  if (glitches.size > 0) {
    rows = rows.filter((r) => !glitches.has(r.date));
    await repo.deleteFeedPrices(ctx.db, instr.id, sourceId, [...glitches]);
    ctx.note(t("market.refresh.pricesLeftOut", { name: instr.name, count: glitches.size, source: priceSourceLabel(sourceId), dates: [...glitches].sort().map((d) => day(d)).join(", ") }));
  }
  await repo.upsertPrices(ctx.db, rows);
  // a holding whose leading feed begins after the range asked has the days before its
  // first close filled by a later source that serves them (`fillsEarlierDays`), never over a day the leading feed served or stored
  const firstServed = result.points.reduce((m, p) => (p.date < m ? p.date : m), result.points[0]!.date);
  if (!nowAtNav && !result.partial && firstServed > usedFrom) {
    for (const filler of candidates.slice(candidates.indexOf(used) + 1).filter((s) => s.fillsEarlierDays)) {
      if ((await fillEarlierDays(ctx, instr, filler, usedFrom, addDays(firstServed, -1), memo, manual)) > 0) break;
    }
  }
  // a backfill counts as done only once a source served the whole range; a failed or partial attempt is tried again next time
  if (nowAtNav) {
    // the whole history came from the NAV source, which leads from the next refresh on
    if (!result.partial) memo.backfilled[instr.id] = `${usedFrom}|${MFAPI_SOURCE_ID}`;
  } else if (start.backfill && !start.eventsOnly && !result.partial) memo.backfilled[instr.id] = `${from}|${candidates[0]!.id}`;
  // a feed that served only its latest price leaves a gap, fetched again from where this fetch began; a full fetch from there
  // closes it. The stored prices reach the latest stored day, except on a backfill
  const gap = memo.incomplete[instr.id];
  if (result.partial) {
    const storedTo = start.backfill && !start.eventsOnly ? null : start.latest;
    const firstServed = result.points.reduce((m, p) => (p.date < m ? p.date : m), result.points[0]!.date);
    // a gap is a weekday with no price between what is stored and what came: a weekend has no NAV or close to miss
    if (weekdayBetween(storedTo ?? addDays(usedFrom, -1), firstServed)) memo.incomplete[instr.id] = gap !== undefined && gap < usedFrom ? gap : usedFrom;
  } else if (gap !== undefined && usedFrom <= gap) delete memo.incomplete[instr.id];
  // what the source settled on the way (a Yahoo symbol found from the ISIN) is kept, and said
  if (result.resolved) {
    await repo.updateInstrument(ctx.db, instr.id, { identifiers: { ...instr.identifiers, ...result.resolved } });
    ctx.note(
      nowAtNav
        ? t("market.refresh.nowAtNav", { name: instr.name, fund: nowAtNav.schemeName, code: nowAtNav.schemeCode })
        : t("market.refresh.nowPricedAs", { name: instr.name, identifiers: Object.values(result.resolved).join(", ") }),
    );
  }
  const incompleteFrom = result.partial ? memo.incomplete[instr.id] : undefined;
  ctx.progress(result.partial ? t("market.refresh.onlyLatest", { name: instr.name, source: priceSourceLabel(sourceId) }) : t("market.refresh.pricesFrom", { name: instr.name, count: rows.length, source: priceSourceLabel(sourceId) }));
  return { ...base, source: sourceId, fetched: rows.length, from: usedFrom, corporateActions: result.corporateActions ?? [], splitsStored, splitsRemoved, ...(incompleteFrom ? { incompleteFrom } : {}) };
}

/**
 * The days in [from, to] without a price from another source, asked of `src` and stored as its own. Asked once for the
 * same window and the same stored series: `backfilled` keeps "<from>|<to>|<its earliest stored day>", so prices cleared since
 * (a feed edited) or a Re-fetch full history ask again, and a source with nothing for the window is not asked every refresh.
 * Returns the number of days stored.
 */
async function fillEarlierDays(ctx: RunContext, instr: Instrument, src: PriceSource, from: IsoDate, to: IsoDate, memo: RefreshMemo, manual: Set<IsoDate>): Promise<number> {
  const stored = await repo.pricesFor(ctx.db, instr.id);
  const taken = new Set([...stored.filter((p) => p.source !== src.id).map((p) => p.date), ...manual]);
  const own = stored.filter((p) => p.source === src.id);
  const earliestOwn = (): IsoDate | "-" => own.reduce<IsoDate | "-">((m, p) => (m === "-" || p.date < m ? p.date : m), "-");
  const key = `${instr.id}|${src.id}`;
  if (!ctx.force && memo.backfilled[key] === `${from}|${to}|${earliestOwn()}`) return 0;
  let open = false;
  for (let d = from; d <= to && !open; d = addDays(d, 1)) open = !taken.has(d);
  if (!open) return 0;
  let result: FetchResult;
  try {
    await ctx.pace();
    result = await src.fetchDaily(instr, from, to, ctx.http);
  } catch (e) {
    // that the source does not list it is an answer; any other failure is asked again at the next refresh
    if (isNotFound(e)) memo.backfilled[key] = `${from}|${to}|${earliestOwn()}`;
    else ctx.note(t("market.refresh.earlierFailed", { name: instr.name, date: addDays(to, 1), source: priceSourceLabel(src.id), reason: errorMessage(e) }));
    return 0;
  }
  let rows: Price[] = result.points
    .filter((p) => p.date >= from && p.date <= to && !taken.has(p.date))
    .map((p) => ({ instrumentId: instr.id, date: p.date, price: p.price, currency: p.currency, source: src.id }));
  const merged = new Map<IsoDate, Dec>(own.map((p) => [p.date, p.price]));
  for (const r of rows) merged.set(r.date, r.price);
  const glitches = new Set(glitchDates([...merged].map(([date, price]) => ({ date, price }))));
  if (glitches.size > 0) {
    rows = rows.filter((r) => !glitches.has(r.date));
    await repo.deleteFeedPrices(ctx.db, instr.id, src.id, [...glitches]);
  }
  await repo.upsertPrices(ctx.db, rows);
  for (const r of rows) own.push(r);
  if (!result.partial) memo.backfilled[key] = `${from}|${to}|${earliestOwn()}`;
  if (rows.length > 0) ctx.note(t("market.refresh.earlierFilled", { name: instr.name, count: rows.length, date: addDays(to, 1), source: priceSourceLabel(src.id) }));
  return rows.length;
}

/** Whether a weekday (Monday to Friday) lies strictly between two dates. */
export function weekdayBetween(after: IsoDate, before: IsoDate): boolean {
  for (let d = addDays(after, 1); d < before; d = addDays(d, 1)) {
    const wd = new Date(`${d}T00:00:00Z`).getUTCDay();
    if (wd !== 0 && wd !== 6) return true;
  }
  return false;
}

/**
 * Pairs to keep: the US dollar's, whatever the ledger holds, and every other currency in use, against INR; and the dollar
 * against each other currency an account is kept in, for money that goes from one such account to another.
 */
export function fxPairsFor(inUse: Iterable<string>, ofAccounts: Iterable<string> = []): [string, string][] {
  const foreign = (codes: Iterable<string>): string[] => [...new Set([...codes].map((c) => c.toUpperCase()))].filter((c) => c !== BASE_CURRENCY && c !== "USD").sort();
  return [["USD", BASE_CURRENCY], ...foreign(inUse).map((c): [string, string] => [c, BASE_CURRENCY]), ...foreign(ofAccounts).map((c): [string, string] => ["USD", c])];
}

async function refreshFx(ctx: RunContext, sources: readonly FxSource[], backfilled: Record<string, string>): Promise<FxRefreshResult[]> {
  const { db, asOf, force } = ctx;
  const firstTxn = await earliestTransactionDate(db);
  const since = firstTxn ? addDays(firstTxn, -BACKFILL_LEAD_DAYS) : DEFAULT_BACKFILL_START;
  // the ledger now reaches back before the stored rates (an earlier statement arrived): the missing years are fetched once
  const earlierGap = async (base: string, quote: string): Promise<{ from: IsoDate; to: IsoDate } | null> => {
    if (force) return null;
    const earliest = await earliestFxDate(db, base, quote);
    if (earliest === null || earliest <= since) return null;
    return { from: since, to: addDays(earliest, -1) };
  };

  const results: FxRefreshResult[] = [];
  for (const [base, quote] of fxPairsFor(await currenciesInUse(db), (await repo.listAccounts(db)).map((a) => a.currency))) {
    const fxSource = sources.find((s) => s.supports(base, quote));
    if (!fxSource) {
      // a currency no source has against INR is said once
      const source = sources[0]?.id ?? MANUAL_SOURCE;
      if (quote === BASE_CURRENCY) results.push({ base, quote, source, fetched: 0, from: asOf, to: asOf, unsupported: true, error: t("market.refresh.pairNotPublished", { pair: `${base}/${quote}`, source: priceSourceLabel(source) }) });
      continue;
    }
    const result = { base, quote, source: fxSource.id, to: asOf };
    const key = `${base}/${quote}`;
    const memo = `${since}|${fxSource.id}`;
    const gap = backfilled[key] === memo ? null : await earlierGap(base, quote);
    // rates are final once published, so no overlap is needed: the day after the last stored one
    const latest = force ? null : await latestFxDate(db, base, quote);
    const from = latest ? addDays(latest, 1) : since;
    if (from > asOf && gap === null) {
      results.push({ ...result, fetched: 0, from, skipped: "up-to-date" });
      continue;
    }
    let fetched = 0;
    const errors: string[] = [];
    if (gap !== null) {
      try {
        await ctx.pace();
        ctx.progress(t("market.refresh.rates", { pair: `${base}/${quote}`, from: gap.from, to: gap.to }));
        const points = await fxSource.fetchRange(base, quote, gap.from, gap.to, ctx.http);
        await repo.upsertFxRates(db, points.map((p) => ({ base, quote, date: p.date, rate: p.rate, source: fxSource.id })));
        fetched += points.length;
        backfilled[key] = memo;
      } catch (e) {
        // the error says what went wrong, never who answered: the exchange rate source is named here, once
        errors.push(t("market.refresh.sourceFailed", { source: priceSourceLabel(fxSource.id), reason: errorMessage(e) }));
      }
    }
    if (from <= asOf) {
      try {
        await ctx.pace();
        ctx.progress(t("market.refresh.rates", { pair: `${base}/${quote}`, from, to: asOf }));
        const points = await fxSource.fetchRange(base, quote, from, asOf, ctx.http);
        const rows: FxRate[] = points.map((p) => ({ base, quote, date: p.date, rate: p.rate, source: fxSource.id }));
        await repo.upsertFxRates(db, rows);
        fetched += rows.length;
        // a fetch from the start is the whole history: a first rate after it (a holiday) is not a gap
        if (from <= since) backfilled[key] = memo;
      } catch (e) {
        // the error says what went wrong, never who answered: the exchange rate source is named here, once
        errors.push(t("market.refresh.sourceFailed", { source: priceSourceLabel(fxSource.id), reason: errorMessage(e) }));
      }
    }
    results.push({ ...result, fetched, from: gap?.from ?? from, ...(errors.length > 0 ? { error: errors.join("; ") } : {}) });
  }
  return results;
}
