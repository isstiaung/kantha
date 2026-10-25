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

export const AMFI_SOURCE_ID = "amfi";
export const AMFI_MAX_RANGE_DAYS = 90;

export function amfiHistoryUrl(from: IsoDate, to: IsoDate, mf = "0"): string {
  return `https://portal.amfiindia.com/DownloadNAVHistoryReport_Po.aspx?mf=${encodeURIComponent(mf)}&tp=1&frmdt=${formatDdMonYyyy(from)}&todt=${formatDdMonYyyy(to)}`;
}

/** Rows for one ISIN out of the semicolon-separated report. Header/category/AMC lines have fewer than 8 fields and are skipped. */
export function parseAmfiNavHistory(text: string, isin: string, from: IsoDate, to: IsoDate): DailyPoint[] {
  if (/<html|<!doctype/i.test(text.slice(0, 200))) throw new Error("AMFI: portal returned an HTML page instead of a report (range too wide or portal down)");
  const want = isin.trim().toUpperCase();
  const points: DailyPoint[] = [];
  for (const line of text.split(/\r?\n/)) {
    const f = line.split(";");
    if (f.length < 8) continue;
    const growthIsin = (f[2] ?? "").trim().toUpperCase();
    const reinvestIsin = (f[3] ?? "").trim().toUpperCase();
    if (growthIsin !== want && reinvestIsin !== want) continue;
    const nav = (f[4] ?? "").trim();
    const date = parseDdMonYyyy(f[7] ?? "");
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
      if (!isin) throw new Error(`No ISIN for ${instr.name}`);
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
