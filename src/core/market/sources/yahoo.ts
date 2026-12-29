// Yahoo Finance v8 chart endpoint: NSE/BSE and US equities, ETFs, SGBs, indices, futures.
// Undocumented but stable for years; needs a browser-like User-Agent or it answers 429/403.

import type { Instrument } from "@/core/db/schema";
import { D } from "@/core/model/decimal";
import { addDays, type IsoDate } from "@/core/model/dates";
import type { InstrumentKind } from "@/core/model/enums";
import { HttpError, getJson, type HttpGet } from "../http";
import type { CorporateAction, DailyPoint, FetchResult, PriceSource } from "../types";
import { dedupeByDate, isoFromUnix, normalizePrice, unixSeconds } from "../util";
import { asWritten, t } from "@/strings";

export const YAHOO_SOURCE_ID = "yahoo";

export const YAHOO_HEADERS: Record<string, string> = {
  "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) kantha/0.1",
  Accept: "application/json",
};

type Listed = Pick<Instrument, "geography" | "exchange">;
const listedShare = (symbol: string, i: Listed): string | null => {
  if (i.geography !== "india") return i.geography === "us" ? symbol : null;
  const exchange = (i.exchange ?? "NSE").toUpperCase();
  return exchange === "NSE" ? `${symbol}.NS` : exchange === "BSE" ? `${symbol}.BO` : null;
};
/** How Yahoo writes a holding's symbol, by its kind: `.NS`/`.BO` for Indian listings, bare for US and indices (^NSEI, ^GSPC); it prices no other kind. */
export const YAHOO_SYMBOLS: ReadonlyMap<InstrumentKind, (symbol: string, i: Listed) => string | null> = new Map<InstrumentKind, (symbol: string, i: Listed) => string | null>([
  ["index", (symbol) => symbol],
  ["equity", listedShare],
  ["etf", listedShare],
  ["sgb", listedShare],
]);

/** Yahoo ticker for an instrument. `identifiers.yahoo` always wins; otherwise from the symbol. */
export function yahooSymbolFor(instr: Instrument): string | null {
  const explicit = instr.identifiers["yahoo"]?.trim();
  if (explicit) return explicit;
  const sym = instr.symbol?.trim();
  return sym ? (YAHOO_SYMBOLS.get(instr.kind)?.(sym, instr) ?? null) : null;
}

export function yahooChartUrl(symbol: string, from: IsoDate, to: IsoDate): string {
  // period2 is exclusive, so ask for the day after `to`.
  const period1 = unixSeconds(from);
  const period2 = unixSeconds(addDays(to, 1));
  return `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?period1=${period1}&period2=${period2}&interval=1d&events=div%2Csplits`;
}

interface YahooResult {
  meta?: { currency?: string; symbol?: string; gmtoffset?: number };
  timestamp?: (number | null)[];
  events?: {
    dividends?: Record<string, { amount?: number; date?: number }>;
    splits?: Record<string, { date?: number; numerator?: number; denominator?: number; splitRatio?: string }>;
  };
  indicators?: { quote?: { close?: (number | null)[] }[] };
}

interface YahooChart {
  chart?: { result?: YahooResult[] | null; error?: { code?: string; description?: string } | null };
}

/** Yahoo quotes some listings in a currency's minor unit: GBp/GBX (pence), ZAc (cents), ILA (agorot). */
const MINOR_UNITS: Record<string, { currency: string; divisor: number }> = {
  GBp: { currency: "GBP", divisor: 100 },
  GBX: { currency: "GBP", divisor: 100 },
  ZAc: { currency: "ZAR", divisor: 100 },
  ZAC: { currency: "ZAR", divisor: 100 },
  ILA: { currency: "ILS", divisor: 100 },
};

export function minorUnit(code: string | undefined): { currency: string; divisor: number } | undefined {
  if (!code) return undefined;
  return MINOR_UNITS[code] ?? { currency: code.toUpperCase(), divisor: 1 };
}

/** Parse a chart response into daily closes (nulls skipped) plus split/dividend events, limited to [from, to]. */
export function parseYahooChart(raw: unknown, from: IsoDate, to: IsoDate): FetchResult {
  const chart = (raw as YahooChart | null)?.chart;
  if (!chart) throw new Error(t("market.sourceError.unexpected"));
  // what Yahoo says is wrong, in its own words
  if (chart.error) {
    const code = asWritten(chart.error.code ?? "error");
    const description = chart.error.description?.trim();
    throw new Error(description ? t("market.sourceError.remote", { code, description: asWritten(description) }) : t("market.sourceError.remoteCode", { code }));
  }
  const result = chart.result?.[0];
  if (!result) throw new Error(t("market.sourceError.empty"));

  // a minor unit (pence, cents) is mapped before upper-casing: "GBp" upper-cased would read as pounds
  const unit = minorUnit(result.meta?.currency);
  const currency = unit?.currency;
  const offset = result.meta?.gmtoffset ?? 0;
  const timestamps = result.timestamp ?? [];
  const closes = result.indicators?.quote?.[0]?.close ?? [];
  if (!currency && timestamps.length > 0) throw new Error(t("market.sourceError.noCurrency"));

  const points: DailyPoint[] = [];
  for (let i = 0; i < timestamps.length; i++) {
    const ts = timestamps[i];
    const close = normalizePrice(closes[i]);
    const price = close === null || !unit ? close : unit.divisor === 1 ? close : close.div(unit.divisor);
    if (ts === null || ts === undefined || price === null || !currency) continue;
    points.push({ date: isoFromUnix(ts, offset), price, currency });
  }

  const corporateActions: CorporateAction[] = [];
  for (const ev of Object.values(result.events?.splits ?? {})) {
    if (ev.date === undefined) continue;
    const ratio = ev.splitRatio ?? (ev.numerator !== undefined && ev.denominator !== undefined ? `${ev.numerator}:${ev.denominator}` : undefined);
    corporateActions.push(ratio === undefined ? { date: isoFromUnix(ev.date, offset), kind: "split" } : { date: isoFromUnix(ev.date, offset), kind: "split", ratio });
  }
  for (const ev of Object.values(result.events?.dividends ?? {})) {
    if (ev.date === undefined || typeof ev.amount !== "number") continue;
    corporateActions.push({ date: isoFromUnix(ev.date, offset), kind: "dividend", amount: unit && unit.divisor !== 1 ? D(ev.amount).div(unit.divisor) : D(ev.amount) });
  }
  corporateActions.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));

  return { points: dedupeByDate(points, from, to), corporateActions };
}

export async function fetchYahooDaily(symbol: string, from: IsoDate, to: IsoDate, http: HttpGet): Promise<FetchResult> {
  const raw = await getJson(http, yahooChartUrl(symbol, from, to), YAHOO_HEADERS);
  return parseYahooChart(raw, from, to);
}

/** Yahoo's symbol search, which also answers to an ISIN. */
export function yahooSearchUrl(query: string): string {
  return `https://query2.finance.yahoo.com/v1/finance/search?q=${encodeURIComponent(query)}&quotesCount=8&newsCount=0&listsCount=0`;
}

interface YahooSearch {
  quotes?: { symbol?: string; exchange?: string; quoteType?: string }[];
}

/**
 * The symbol Yahoo lists an ISIN under, NSE first, then BSE, then whatever it has: a ticker that was
 * renamed (TATAMOTORS → TMPV) or that trades elsewhere than the tradebook said.
 */
export async function yahooSymbolForIsin(isin: string, http: HttpGet): Promise<string | null> {
  const raw = (await getJson(http, yahooSearchUrl(isin), YAHOO_HEADERS)) as YahooSearch | null;
  const quotes = (raw?.quotes ?? []).filter((q) => typeof q.symbol === "string" && q.symbol !== "");
  const by = (ex: string) => quotes.find((q) => q.exchange === ex)?.symbol ?? null;
  // an Indian ISIN is its NSE or BSE listing, never the depositary receipt abroad that trades at a ratio to it
  if (/^IN/i.test(isin)) return by("NSI") ?? by("BSE");
  return by("NSI") ?? by("BSE") ?? quotes[0]?.symbol ?? null;
}

export const yahooSource: PriceSource = {
  id: YAHOO_SOURCE_ID,
  reportsCorporateActions: true,
  supports: (instr) => yahooSymbolFor(instr) !== null,
  async fetchDaily(instr, from, to, http) {
    const symbol = yahooSymbolFor(instr);
    if (!symbol) throw new Error(t("market.sourceError.noSymbol"));
    try {
      return await fetchYahooDaily(symbol, from, to, http);
    } catch (e) {
      // "symbol may be delisted": a renamed ticker. The ISIN does not change; ask Yahoo which symbol it lists it under now.
      const isin = instr.isin?.trim();
      if (!(e instanceof HttpError && e.status === 404) || !isin || instr.identifiers["yahoo"]?.trim()) throw e;
      const found = await yahooSymbolForIsin(isin, http);
      if (!found || found === symbol) throw e;
      const r = await fetchYahooDaily(found, from, to, http);
      return { ...r, resolved: { yahoo: found } };
    }
  },
};
