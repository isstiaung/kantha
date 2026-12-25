// AMFI NAV history report (portal.amfiindia.com), keyed by ISIN. Fallback for funds that have an
// ISIN (from a CAS import) but no mfapi scheme code yet.
//
// Known limits of this endpoint:
//  - frmdt/todt are dd-MMM-yyyy and the window must be at most ~90 days, else the portal answers
//    with an HTML error page or an empty report.
//  - `mf=0` means every AMC: tens of thousands of lines per trading day, so one 90-day window is
//    tens of MB. `identifiers.amfi_mf` (AMFI's numeric AMC code) narrows it to one fund house and
//    unlocks the full chunked backfill; without it only the latest window is fetched.
//  - `tp=1` is open-ended schemes only (2 = close-ended, 3 = interval).
//  - Rows for a scheme appear once per trading day with NAV "N.A." on days without a NAV.
// Because one download covers every scheme, the source memoises responses per URL for the
// lifetime of the instance; the refresh creates one instance per run.

import type { Instrument } from "@/core/db/schema";
import { D } from "@/core/model/decimal";
import { addDays, maxDate, type IsoDate } from "@/core/model/dates";
import { getText, type HttpGet } from "../http";
import type { DailyPoint, FetchResult, PriceSource } from "../types";
import { chunkRange, dedupeByDate, formatDdMonYyyy, parseDdMonYyyy } from "../util";
import { t } from "@/strings";

export const AMFI_SOURCE_ID = "amfi";
export const AMFI_MAX_RANGE_DAYS = 90;

/**
 * The report for one fund house (its AMC code), or for every fund house: that one takes no fund-house parameter at all, and
 * the address with `mf=0` answers with a web page (seen 25 Dec 2026).
 */
export function amfiHistoryUrl(from: IsoDate, to: IsoDate, mf = "0"): string {
  const house = mf === "0" ? "" : `mf=${encodeURIComponent(mf)}&tp=1&`;
  return `https://portal.amfiindia.com/DownloadNAVHistoryReport_Po.aspx?${house}frmdt=${formatDdMonYyyy(from)}&todt=${formatDdMonYyyy(to)}`;
}

interface AmfiColumns {
  growth: number;
  reinvest: number;
  nav: number;
  date: number;
}

/** The report as it was before a plan and an option column were added: read so when a report carries no header line. */
const AMFI_COLUMNS_BEFORE: AmfiColumns = { growth: 2, reinvest: 3, nav: 4, date: 7 };

/** Where the report keeps what is read here, by its own header line: the columns have moved before and may again. */
function amfiColumns(text: string): AmfiColumns {
  for (const line of text.split(/\r?\n/, 20)) {
    const names = line.split(";").map((n) => n.trim().toLowerCase());
    const nav = names.findIndex((n) => n === "net asset value");
    if (nav < 0) continue;
    const growth = names.findIndex((n) => n.includes("isin") && n.includes("growth"));
    const reinvest = names.findIndex((n) => n.includes("isin") && n.includes("reinvest"));
    const date = names.findIndex((n) => n === "date");
    if (growth >= 0 && reinvest >= 0 && date >= 0) return { growth, reinvest, nav, date };
  }
  return AMFI_COLUMNS_BEFORE;
}

/** Rows for one ISIN out of the semicolon-separated report. Header, category and fund-house lines have too few fields and are skipped. */
export function parseAmfiNavHistory(text: string, isin: string, from: IsoDate, to: IsoDate): DailyPoint[] {
  if (/<html|<!doctype/i.test(text.slice(0, 200))) throw new Error(t("market.sourceError.webPage"));
  const want = isin.trim().toUpperCase();
  const col = amfiColumns(text);
  const width = Math.max(col.growth, col.reinvest, col.nav, col.date) + 1;
  const points: DailyPoint[] = [];
  for (const line of text.split(/\r?\n/)) {
    const f = line.split(";");
    if (f.length < width) continue;
    const growthIsin = (f[col.growth] ?? "").trim().toUpperCase();
    const reinvestIsin = (f[col.reinvest] ?? "").trim().toUpperCase();
    if (growthIsin !== want && reinvestIsin !== want) continue;
    const nav = (f[col.nav] ?? "").trim();
    const date = parseDdMonYyyy((f[col.date] ?? "").trim());
    if (!date || !/^\d+(\.\d+)?$/.test(nav)) continue;
    const price = D(nav);
    if (price.lte(0)) continue;
    points.push({ date, price, currency: "INR" });
  }
  return dedupeByDate(points, from, to);
}

export function createAmfiSource(): PriceSource {
  const cache = new Map<string, Promise<string>>();
  const download = (url: string, http: HttpGet): Promise<string> => {
    let p = cache.get(url);
    if (!p) {
      p = getText(http, url);
      cache.set(url, p);
    }
    return p;
  };
  return {
    id: AMFI_SOURCE_ID,
    supports: (instr) => instr.kind === "mf" && !!instr.isin?.trim(),
    async fetchDaily(instr: Instrument, from, to, http): Promise<FetchResult> {
      const isin = instr.isin?.trim();
      if (!isin) throw new Error(t("market.sourceError.noIsin"));
      const mf = instr.identifiers["amfi_mf"]?.trim() || "0";
      // Without an AMC code every window is an all-AMC dump (tens of MB), so a deep backfill would
      // pull gigabytes. Fetch only the most recent window in that case; set identifiers.amfi (mfapi)
      // or identifiers.amfi_mf for history.
      const start = mf === "0" ? maxDate(from, addDays(to, -(AMFI_MAX_RANGE_DAYS - 1))) : from;
      const points: DailyPoint[] = [];
      for (const win of chunkRange(start, to, AMFI_MAX_RANGE_DAYS)) {
        const text = await download(amfiHistoryUrl(win.from, win.to, mf), http);
        points.push(...parseAmfiNavHistory(text, isin, win.from, win.to));
      }
      return { points: dedupeByDate(points, from, to) };
    },
  };
}
