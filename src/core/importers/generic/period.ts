// The period a statement prints above its table ("Statement of Account for the period of 01-JAN-2026 to 21-DEC-2026",
// "From : 01/04/2025 To : 31/03/2026"): the days it covers, rows or no rows. A quiet month is still a month the statement shows.

import type { CanonicalRow, Grid } from "@/core/importers/types";
import type { IsoDate } from "@/core/model/dates";
import { parseDate } from "./parse";

const DATE = String.raw`\d{1,2}[-/. ](?:\d{1,2}|[A-Za-z]{3,9})[-/., ]\s?\d{2,4}`;
/** "period … <date> to <date>" or "from <date> to <date>": the two dates no more than a few words apart. */
const PERIOD_RE = new RegExp(String.raw`\b(?:period|from)\b[^\d]{0,30}(${DATE})\s*(?:to|till|until|upto|-|–)\s*:?\s*(${DATE})`, "i");

/**
 * The period printed above the table, when it is one the rows bear out: every row falls inside it. Null when none is printed,
 * when it does not read as two dates in order, or when a row lies outside it (some other pair of dates, then).
 */
export function printedPeriod(grid: Pick<Grid, "preamble">, rows: readonly Pick<CanonicalRow, "tradeDate">[]): { from: IsoDate; to: IsoDate } | null {
  for (const line of grid.preamble ?? []) {
    const m = line.join(" ").replace(/\s+/g, " ").match(PERIOD_RE);
    if (!m) continue;
    const from = parseDate(m[1]!, "auto");
    const to = parseDate(m[2]!, "auto");
    if (!from || !to || from > to) continue;
    if (rows.some((r) => r.tradeDate < from || r.tradeDate > to)) continue;
    return { from, to };
  }
  return null;
}
