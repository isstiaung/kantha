// IBJA's published Indian gold rates. The India Bullion and Jewellers Association publishes an opening (AM) and a
// closing (PM) rate per 10 grams for 999, 995, 916, 750 and 585 gold every trading day; RBI redeems Sovereign Gold Bonds at
// the average of its 999 closing rates. Its site carries the last 30 days as a one-page PDF linked from the home page, and the
// last few days in a table on the page itself. Both are read; the PDF first.

import { D, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import { extractPdfPages } from "@/core/importers/pdf/extract";
import { pdfPageLines } from "@/core/importers/pdf/table";
import type { HttpGet } from "../http";

export const IBJA_HOME = "https://ibjarates.com/";
/** The purities IBJA quotes, in the order its tables print them. */
export const IBJA_PURITIES = ["999", "995", "916", "750", "585"] as const;
export type IbjaPurity = (typeof IBJA_PURITIES)[number];

/** One day's rates, rupees per gram: the closing (PM) rate where published, else the opening (AM). */
export type IbjaDay = Partial<Record<IbjaPurity, Dec>>;

const MONTHS: Record<string, string> = { jan: "01", feb: "02", mar: "03", apr: "04", may: "05", jun: "06", jul: "07", aug: "08", sep: "09", oct: "10", nov: "11", dec: "12" };

/** "29-Oct-26" → "2026-10-29"; "28/10/2026" → "2026-10-28". */
export function ibjaDate(s: string): IsoDate | null {
  const a = s.match(/^(\d{1,2})-([A-Za-z]{3})-(\d{2,4})$/);
  if (a) {
    const m = MONTHS[a[2]!.toLowerCase()];
    if (!m) return null;
    const y = a[3]!.length === 2 ? `20${a[3]}` : a[3]!;
    return `${y}-${m}-${a[1]!.padStart(2, "0")}`;
  }
  const b = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})$/);
  return b ? `${b[3]}-${b[2]!.padStart(2, "0")}-${b[1]!.padStart(2, "0")}` : null;
}

/**
 * Rows of the 30-day PDF, one line each: a date, then for a full day twelve figures (999 AM, 999 PM, 995 AM, 995 PM, 916 AM,
 * 916 PM, 750 AM, 750 PM, 585 AM, 585 PM, silver AM, silver PM), or for today before the close six (the AM figures). Prices
 * are per 10 grams. Weekends and holidays carry no figures and are skipped.
 */
export function parseIbjaPdfLines(lines: readonly string[]): Map<IsoDate, IbjaDay> {
  const out = new Map<IsoDate, IbjaDay>();
  for (const line of lines) {
    const tokens = line.trim().split(/\s+/);
    const date = tokens[0] ? ibjaDate(tokens[0]) : null;
    if (!date) continue;
    const nums = tokens.slice(1).filter((t) => /^\d+(\.\d+)?$/.test(t)).map((t) => D(t));
    const day: IbjaDay = {};
    if (nums.length >= 12) IBJA_PURITIES.forEach((p, i) => (day[p] = nums[i * 2 + 1]!.div(10)));
    else if (nums.length >= 5) IBJA_PURITIES.forEach((p, i) => (day[p] = nums[i]!.div(10)));
    else continue;
    out.set(date, day);
  }
  return out;
}

/** The home page's "Previous Dates Rate" table (AM, per 10 g) and today's per-gram cards: the fallback when the PDF cannot be read. */
export function parseIbjaHome(html: string, today: IsoDate): Map<IsoDate, IbjaDay> {
  const text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ");
  const out = new Map<IsoDate, IbjaDay>();
  for (const m of text.matchAll(/(\d{2}\/\d{2}\/\d{4})((?:\s+\d{4,7}){5,7})/g)) {
    const date = ibjaDate(m[1]!);
    const nums = m[2]!.trim().split(/\s+/).map((t) => D(t));
    if (!date || nums.length < 5) continue;
    const day: IbjaDay = {};
    IBJA_PURITIES.forEach((p, i) => (day[p] = nums[i]!.div(10)));
    out.set(date, day);
  }
  const cards: IbjaDay = {};
  for (const p of IBJA_PURITIES) {
    const m = text.match(new RegExp(`${p} Purity (\\d{3,6}(?:\\.\\d+)?) \\(1 Gram\\)`));
    if (m) cards[p] = D(m[1]!);
  }
  if (Object.keys(cards).length > 0 && !out.has(today)) out.set(today, cards);
  return out;
}

/** The PDF's address on the home page ("../UploadedFiles/30DaysPdf/Pdf_….pdf"), absolute and URL-encoded. */
export function ibjaPdfUrl(html: string): string | null {
  const m = html.match(/href="([^"]*30DaysPdf[^"]*\.pdf)"/i);
  if (!m) return null;
  const path = m[1]!.replace(/^(\.\.\/)+/, "").replace(/^\//, "");
  return new URL(encodeURI(path), IBJA_HOME).toString();
}

/** Every rate IBJA's site carries now: the 30-day PDF, with the home page filling any day it lacks. */
export async function fetchIbjaRates(http: HttpGet, today: IsoDate): Promise<Map<IsoDate, IbjaDay>> {
  const home = await http(IBJA_HOME);
  if (home.status < 200 || home.status >= 300) throw new Error(`IBJA: HTTP ${home.status}`);
  const html = await home.text();
  const rates = parseIbjaHome(html, today);
  const pdf = ibjaPdfUrl(html);
  if (pdf) {
    try {
      const res = await http(pdf);
      if (res.status >= 200 && res.status < 300 && res.bytes) {
        const lines = pdfPageLines(await extractPdfPages(await res.bytes())).flat();
        for (const [date, day] of parseIbjaPdfLines(lines)) rates.set(date, day);
      }
    } catch {
      // the page's own table still holds the last few days
    }
  }
  return rates;
}
