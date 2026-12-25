// Frankfurter: ECB reference rates, weekdays only (the engine carries the last rate forward).
// The documented host is api.frankfurter.app; api.frankfurter.dev/v1 is the newer alias and is
// allow-listed too in case the old one is retired.

import { D } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import { getJson, type HttpGet } from "../http";
import type { FxPoint, FxSource } from "../types";
import { chunkRange } from "../util";
import { t } from "@/strings";

export const FRANKFURTER_SOURCE_ID = "frankfurter";

/** Yearly windows: ECB data is daily, and a 12-year payload in one response is needlessly large. */
export const FRANKFURTER_MAX_RANGE_DAYS = 365;

/** Currencies the ECB publishes (and therefore Frankfurter serves). Anything else needs manual rates. */
export const FRANKFURTER_CURRENCIES: ReadonlySet<string> = new Set([
  "AUD", "BGN", "BRL", "CAD", "CHF", "CNY", "CZK", "DKK", "EUR", "GBP", "HKD", "HUF", "IDR", "ILS", "INR", "ISK",
  "JPY", "KRW", "MXN", "MYR", "NOK", "NZD", "PHP", "PLN", "RON", "SEK", "SGD", "THB", "TRY", "USD", "ZAR",
]);

export function frankfurterUrl(base: string, quote: string, from: IsoDate, to: IsoDate): string {
  return `https://api.frankfurter.app/${from}..${to}?from=${encodeURIComponent(base)}&to=${encodeURIComponent(quote)}`;
}

interface FrankfurterResponse {
  base?: string;
  rates?: Record<string, Record<string, number>>;
}

export function parseFrankfurter(raw: unknown, quote: string, from: IsoDate, to: IsoDate): FxPoint[] {
  const res = raw as FrankfurterResponse | null;
  if (!res || typeof res !== "object") throw new Error(t("market.sourceError.unexpected"));
  const out: FxPoint[] = [];
  for (const [date, rates] of Object.entries(res.rates ?? {})) {
    const rate = rates?.[quote];
    if (typeof rate !== "number" || !Number.isFinite(rate) || rate <= 0) continue;
    // A weekend range snaps to the previous business day; keep only what we asked for.
    if (date < from || date > to) continue;
    out.push({ date, rate: D(rate) });
  }
  return out.sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

export const frankfurterSource: FxSource = {
  id: FRANKFURTER_SOURCE_ID,
  supports: (base, quote) => base !== quote && FRANKFURTER_CURRENCIES.has(base) && FRANKFURTER_CURRENCIES.has(quote),
  async fetchRange(base, quote, from, to, http: HttpGet) {
    const out: FxPoint[] = [];
    for (const win of chunkRange(from, to, FRANKFURTER_MAX_RANGE_DAYS)) {
      out.push(...parseFrankfurter(await getJson(http, frankfurterUrl(base, quote, win.from, win.to)), quote, win.from, win.to));
    }
    return out;
  },
};
