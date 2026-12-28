// Date and number plumbing shared by the source parsers.

import { Decimal, type Dec } from "@/core/model/decimal";
import { addDays, minDate, parseIsoDate, toIsoDate, type IsoDate } from "@/core/model/dates";

export function unixSeconds(date: IsoDate): number {
  return Math.floor(parseIsoDate(date).getTime() / 1000);
}

/** Calendar date of a unix timestamp, shifted by the exchange's UTC offset so a bar lands on its trading day. */
export function isoFromUnix(seconds: number, offsetSeconds = 0): IsoDate {
  return toIsoDate(new Date((seconds + offsetSeconds) * 1000));
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const MONTH_INDEX = new Map(MONTHS.map((m, i) => [m.toLowerCase(), i + 1]));

function iso(y: number, m: number, d: number): IsoDate | null {
  if (!Number.isInteger(y) || !Number.isInteger(m) || !Number.isInteger(d)) return null;
  const date = new Date(Date.UTC(y, m - 1, d));
  const s = toIsoDate(date);
  // Reject roll-overs such as 31-02-2024.
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? s : null;
}

/** "25-01-2024" (mfapi.in) -> "2024-01-25". */
export function parseDdMmYyyy(s: string): IsoDate | null {
  const m = /^(\d{1,2})-(\d{1,2})-(\d{4})$/.exec(s.trim());
  if (!m) return null;
  return iso(Number(m[3]), Number(m[2]), Number(m[1]));
}

/** "25-Jan-2024" (AMFI) -> "2024-01-25". */
export function parseDdMonYyyy(s: string): IsoDate | null {
  const m = /^(\d{1,2})-([A-Za-z]{3})-(\d{4})$/.exec(s.trim());
  if (!m) return null;
  const month = MONTH_INDEX.get((m[2] ?? "").toLowerCase());
  if (month === undefined) return null;
  return iso(Number(m[3]), month, Number(m[1]));
}

/** "2024-01-25" -> "25-Jan-2024" (what AMFI's report endpoint expects). */
export function formatDdMonYyyy(date: IsoDate): string {
  const d = parseIsoDate(date);
  const mon = MONTHS[d.getUTCMonth()] ?? "Jan";
  return `${String(d.getUTCDate()).padStart(2, "0")}-${mon}-${d.getUTCFullYear()}`;
}

/**
 * A float from a JSON feed, as a Decimal without binary noise (Yahoo serves float32 closes such as
 * 100.05000305175781). Four decimals at or above 1, eight significant digits below it, so
 * the price of a penny share keeps its precision. Non-positive and non-finite values are treated as missing.
 */
export function normalizePrice(n: unknown): Dec | null {
  if (typeof n !== "number" || !Number.isFinite(n) || n <= 0) return null;
  const d = new Decimal(n);
  return d.gte(1) ? d.toDecimalPlaces(4) : d.toSignificantDigits(8);
}

/** Split an inclusive [from, to] into inclusive windows of at most `maxDays` days each. */
export function chunkRange(from: IsoDate, to: IsoDate, maxDays: number): { from: IsoDate; to: IsoDate }[] {
  const out: { from: IsoDate; to: IsoDate }[] = [];
  let start = from;
  while (start <= to) {
    const end = minDate(addDays(start, maxDays - 1), to);
    out.push({ from: start, to: end });
    start = addDays(end, 1);
  }
  return out;
}

/** Keep points inside [from, to], one per date (the last one wins), sorted ascending. */
export function dedupeByDate<T extends { date: IsoDate }>(points: readonly T[], from: IsoDate, to: IsoDate): T[] {
  const byDate = new Map<IsoDate, T>();
  for (const p of points) if (p.date >= from && p.date <= to) byDate.set(p.date, p);
  return [...byDate.values()].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

export function errorMessage(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/** A move this large in a day is a split, a feed error or a crash; only one that reverts within a few points is an error. */
const GLITCH_FACTOR = 3;
const GLITCH_MAX_RUN = 5;

/**
 * Dates of points a feed served in error: a run of at most five consecutive closes that sits a factor of three or more
 * away from the close before it and is followed by a close back within 20% of that level (GOLDBEES read 0.3355 for two days in
 * December 2019 between 33.60 and 33.65). A real split or crash does not revert, so it is never flagged.
 */
export function glitchDates(points: readonly { date: string; price: Dec }[]): string[] {
  const out: string[] = [];
  const sorted = [...points].sort((a, b) => a.date.localeCompare(b.date));
  for (let i = 1; i < sorted.length; i++) {
    const before = sorted[i - 1]!.price;
    const r = sorted[i]!.price.div(before);
    if (r.lt(GLITCH_FACTOR) && r.gt(new Decimal(1).div(GLITCH_FACTOR))) continue;
    // every close of the run sits a factor of three away; the first one that does not either returns to the level before (an
    // error) or is an ordinary close after a real move (no error)
    for (let j = i + 1; j < Math.min(sorted.length, i + GLITCH_MAX_RUN + 1); j++) {
      const back = sorted[j]!.price.div(before);
      if (back.gte("0.8") && back.lte("1.25")) {
        for (let k = i; k < j; k++) out.push(sorted[k]!.date);
        i = j;
        break;
      }
      if (back.lt(GLITCH_FACTOR) && back.gt(new Decimal(1).div(GLITCH_FACTOR))) break;
    }
  }
  return out;
}
