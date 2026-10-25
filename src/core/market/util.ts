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
 * 100.05000305175781). Four decimals at or above 1, eight significant digits below it so the
 * price of a penny share keeps its precision. Non-positive and non-finite values are treated as missing.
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
