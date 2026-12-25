// IBJA's published Indian gold rates. The India Bullion and Jewellers Association publishes an opening (AM) and a
// closing (PM) rate per 10 grams for 999, 995, 916, 750 and 585 gold every trading day; RBI redeems Sovereign Gold Bonds at
// the average of its 999 closing rates. Its site carries the last 30 days as a one-page PDF linked from the home page, and the
// last few days in a table on the page itself. Both are read; the PDF first.

import { D, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import { extractPdfPages } from "@/core/importers/pdf/extract";
import { pdfPageLines } from "@/core/importers/pdf/table";
import type { HttpGet } from "../http";
import { t } from "@/strings";
import { money, percent } from "@/strings/format";

export const IBJA_HOME = "https://ibjarates.com/";
/** The purities IBJA quotes, in the order its tables print them. */
export const IBJA_PURITIES = ["999", "995", "916", "750", "585"] as const;
export type IbjaPurity = (typeof IBJA_PURITIES)[number];

/**
 * One day's rates, rupees per gram: the closing (PM) rate where published, else the opening (AM). `session` says which; a day
 * read without it is the closing rate when the PDF was read, else the home page's opening rate.
 */
export type IbjaDay = Partial<Record<IbjaPurity, Dec>> & { session?: IbjaSession };
export type IbjaSession = "am" | "pm";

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
 * Rows of the 30-day PDF, one line each: a date, then the figures per 10 grams. A full day prints AM and PM pairs for 999, 995,
 * 916, 750 and 585, with or without a silver pair after them (twelve or ten figures); today before the close prints the AM
 * figures only, with or without silver (six or five). Weekends and holidays carry no figures. Any other count is a layout this
 * reader does not know: the row is skipped and said, rather than read with its columns shifted. So is a day whose rates do not
 * stand in the order of their purities (`saneIbjaDay`). A skipped day keeps the estimate.
 */
export function parseIbjaPdfLines(lines: readonly string[], skipped: string[] = []): Map<IsoDate, IbjaDay> {
  const days: SkippedDay[] = [];
  const out = readPdfLines(lines, days);
  skipped.push(...days.map((d) => d.text));
  return out;
}

/** A day whose row was not trusted: the day itself, for the code, and what the reader is told about it. */
interface SkippedDay {
  date: IsoDate;
  text: string;
}

function readPdfLines(lines: readonly string[], skipped: SkippedDay[]): Map<IsoDate, IbjaDay> {
  const out = new Map<IsoDate, IbjaDay>();
  for (const line of lines) {
    const tokens = line.trim().split(/\s+/);
    const date = tokens[0] ? ibjaDate(tokens[0]) : null;
    if (!date) continue;
    const nums = tokens.slice(1).filter((t) => /^\d+(\.\d+)?$/.test(t)).map((t) => D(t));
    if (nums.length === 0) continue;
    const day: IbjaDay = {};
    if (nums.length === 12 || nums.length === 10) {
      IBJA_PURITIES.forEach((p, i) => (day[p] = nums[i * 2 + 1]!.div(10)));
      day.session = "pm";
    } else if (nums.length === 6 || nums.length === 5) {
      IBJA_PURITIES.forEach((p, i) => (day[p] = nums[i]!.div(10)));
      day.session = "am";
    }
    else {
      skipped.push({ date, text: t("market.gold.unknownLayout", { date, count: nums.length }) });
      continue;
    }
    if (nums.length >= 10 && !amAndPmAgree(nums)) {
      skipped.push({ date, text: t("market.gold.openCloseApart", { date, percent: percent(IBJA_MAX_DAY_MOVE.times(100), 0) }) });
      continue;
    }
    const why = saneIbjaDay(day);
    if (why) {
      skipped.push({ date, text: t("market.gold.dayProblem", { date, problem: why }) });
      continue;
    }
    out.set(date, day);
  }
  return out;
}

/** The fineness each IBJA column is quoted at, as a share of 999's: 995 → 0.995 / 0.999, and so on. */
const FINENESS: Record<IbjaPurity, Dec> = { "999": D("0.999"), "995": D("0.995"), "916": D("0.916"), "750": D("0.750"), "585": D("0.585") };
/** How far a column may stand from its fineness share of 999 (IBJA's own ratios sit within a few tenths of a percent). */
export const IBJA_RATIO_TOLERANCE = D("0.03");
/** How far a day's closing rate may stand from its opening rate (the July 2024 duty cut moved gold about 6% in a day). */
export const IBJA_MAX_DAY_MOVE = D("0.12");

function amAndPmAgree(nums: readonly Dec[]): boolean {
  for (let i = 0; i < IBJA_PURITIES.length; i++) {
    const am = nums[i * 2]!;
    const pm = nums[i * 2 + 1]!;
    if (am.lte(0) || pm.minus(am).abs().gt(am.times(IBJA_MAX_DAY_MOVE))) return false;
  }
  return true;
}

/** Why a day's rates cannot be IBJA's (999 missing, or a purity not at its fineness share of 999), or null when they can. */
export function saneIbjaDay(day: IbjaDay): string | null {
  const fine = day["999"];
  if (!fine || fine.lte(0)) return t("market.gold.no999");
  for (const p of IBJA_PURITIES) {
    const v = day[p];
    if (!v || p === "999") continue;
    const expected = fine.times(FINENESS[p]).div(FINENESS["999"]);
    if (v.minus(expected).abs().gt(expected.times(IBJA_RATIO_TOLERANCE))) return t("market.gold.purityOff", { purity: p, price: money(v, "INR"), fine: money(fine, "INR") });
  }
  return null;
}

/** The home page's "Previous Dates Rate" table (AM, per 10 g) and today's per-gram cards: the fallback when the PDF cannot be read. */
export function parseIbjaHome(html: string, today: IsoDate, skipped: string[] = []): Map<IsoDate, IbjaDay> {
  const days: SkippedDay[] = [];
  const out = readHome(html, today, days);
  skipped.push(...days.map((d) => d.text));
  return out;
}

function readHome(html: string, today: IsoDate, skipped: SkippedDay[]): Map<IsoDate, IbjaDay> {
  const text = html.replace(/<script[\s\S]*?<\/script>|<style[\s\S]*?<\/style>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ");
  const out = new Map<IsoDate, IbjaDay>();
  for (const m of text.matchAll(/(\d{2}\/\d{2}\/\d{4})((?:\s+\d{4,7}){5,7})/g)) {
    const date = ibjaDate(m[1]!);
    const nums = m[2]!.trim().split(/\s+/).map((t) => D(t));
    if (!date || nums.length < 5) continue;
    const day: IbjaDay = { session: "am" };
    IBJA_PURITIES.forEach((p, i) => (day[p] = nums[i]!.div(10)));
    const why = saneIbjaDay(day);
    if (why) skipped.push({ date, text: t("market.gold.dayProblem", { date, problem: why }) });
    else out.set(date, day);
  }
  const cards: IbjaDay = { session: "am" };
  for (const p of IBJA_PURITIES) {
    const m = text.match(new RegExp(`${p} Purity (\\d{3,6}(?:\\.\\d+)?) \\(1 Gram\\)`));
    if (m) cards[p] = D(m[1]!);
  }
  if (IBJA_PURITIES.some((p) => cards[p]) && !out.has(today)) {
    const why = saneIbjaDay(cards);
    if (why) skipped.push({ date: today, text: t("market.gold.dayProblem", { date: today, problem: why }) });
    else out.set(today, cards);
  }
  return out;
}

/** The PDF's address on the home page ("../UploadedFiles/30DaysPdf/Pdf_….pdf"), absolute and URL-encoded. */
export function ibjaPdfUrl(html: string): string | null {
  const m = html.match(/href="([^"]*30DaysPdf[^"]*\.pdf)"/i);
  if (!m) return null;
  const path = m[1]!.replace(/^(\.\.\/)+/, "").replace(/^\//, "");
  return new URL(encodeURI(path), IBJA_HOME).toString();
}

const linesOfPdf = async (bytes: Uint8Array): Promise<string[]> => pdfPageLines(await extractPdfPages(bytes)).flat();

/** Every rate IBJA's site carries now: the 30-day PDF, with the home page filling any day it lacks. Rows that could not be read are listed in `skipped`. */
export async function fetchIbjaRates(http: HttpGet, today: IsoDate, pdfLines: (bytes: Uint8Array) => Promise<string[]> = linesOfPdf): Promise<IbjaRates> {
  const home = await http(IBJA_HOME);
  if (home.status < 200 || home.status >= 300) throw new Error(t("market.sourceError.httpStatus", { status: home.status }));
  const html = await home.text();
  const skipped: SkippedDay[] = [];
  const rates = readHome(html, today, skipped);
  // the page's own table still holds the last few days when the PDF cannot be read; that is said, not passed over
  let pdfProblem: string | undefined;
  const pdf = ibjaPdfUrl(html);
  if (!pdf) pdfProblem = t("market.gold.pdfNotLinked");
  else {
    try {
      const res = await http(pdf);
      if (res.status < 200 || res.status >= 300) pdfProblem = t("market.sourceError.httpStatus", { status: res.status });
      else if (!res.bytes) pdfProblem = t("market.gold.pdfNoBytes");
      else {
        const lines = await pdfLines(await res.bytes());
        const before = rates.size;
        for (const [date, day] of readPdfLines(lines, skipped)) rates.set(date, day);
        if (rates.size === before && lines.length > 0 && !lines.some((l) => ibjaDate(l.trim().split(/\s+/)[0] ?? ""))) pdfProblem = t("market.gold.pdfNoRows");
      }
    } catch (e) {
      pdfProblem = e instanceof Error ? e.message : String(e);
    }
  }
  // a day the PDF read is not also listed as skipped from the page's table: known by its day, never by reading the line
  const out: IbjaRates = { rates, skipped: skipped.filter((s) => !rates.has(s.date)).map((s) => s.text) };
  if (pdfProblem) out.pdfProblem = pdfProblem;
  return out;
}

export interface IbjaRates {
  rates: Map<IsoDate, IbjaDay>;
  /** Days whose row could not be trusted, as the reader is told ("28 Oct 2026: 9 figures, a layout not known"); they keep the estimate. */
  skipped: string[];
  /** Why the 30-day PDF was not read, when it was not: only the home page's last few days were. */
  pdfProblem?: string;
}
