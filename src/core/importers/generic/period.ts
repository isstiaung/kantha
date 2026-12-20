// The period a statement prints above its table ("Statement of Account for the period of 01-JAN-2026 to 21-DEC-2026",
// "From : 01/04/2025 To : 31/03/2026"): the days it covers, rows or no rows. A quiet month is still a month the statement shows.

import type { CanonicalRow, Grid } from "@/core/importers/types";
import type { IsoDate } from "@/core/model/dates";
import { parseDate, type DateFormat } from "./parse";

const DATE = String.raw`\d{1,2}[-/. ](?:\d{1,2}|[A-Za-z]{3,9})[-/., ]\s?\d{2,4}`;
/** "period … <date> to <date>" or "from <date> to <date>": the two dates no more than a few words apart. */
const PERIOD_RE = new RegExp(String.raw`\b(period|from)\b[^\d]{0,30}(${DATE})\s*(?:to|till|until|upto|-|–)\s*:?\s*(${DATE})`, "gi");
/** What a line says before "from" when the two dates are the statement's own period. */
const STATEMENT_WORDS_RE = /\b(?:statement|period|transactions?)\b/i;
/** A date written in figures only: its first two could each be the day or the month ("03/01/2025"). */
const FIGURES_RE = /^\d{1,2}[-/.]\d{1,2}[-/.](\d{2,4})$/;

type Span = { from: IsoDate; to: IsoDate };

/** A printed date read day first and month first: the same day both ways when its month is a word, null where it is no date that way. */
function bothWays(text: string): { dayFirst: IsoDate | null; monthFirst: IsoDate | null } {
  const t = text.trim();
  const m = t.match(FIGURES_RE);
  if (!m) {
    const d = parseDate(t, "auto");
    return { dayFirst: d, monthFirst: d };
  }
  const slashed = t.replace(/[-.]/g, "/");
  const short = m[1]!.length === 2;
  return { dayFirst: parseDate(slashed, short ? "DD/MM/YY" : "DD/MM/YYYY"), monthFirst: parseDate(slashed, short ? "MM/DD/YY" : "MM/DD/YYYY") };
}

/**
 * The period printed above the table, when it is one the rows bear out: every row falls inside it. Only a line that says it
 * is the statement's ("period", or "from" opening the line or after "statement" or "transactions"): "limit valid from … to …"
 * is some other pair of dates. Dates in figures are read in the order the table's own dates are (`dateFormat`, from the
 * mapping; "auto" is day first, as `parseDate` reads it); with no order known, a pair that reads two ways is taken only when the rows fit one of them alone. Of several
 * that hold, the shortest. Null when none is printed, when it does not read as two dates in order, or when a row lies outside it.
 */
export function printedPeriod(grid: Pick<Grid, "preamble">, rows: readonly Pick<CanonicalRow, "tradeDate">[], dateFormat?: DateFormat): Span | null {
  const holds = (s: Span) => s.from <= s.to && !rows.some((r) => r.tradeDate < s.from || r.tradeDate > s.to);
  const found: Span[] = [];
  for (const line of grid.preamble ?? []) {
    const text = line.join(" ").replace(/\s+/g, " ").trim();
    for (const m of text.matchAll(PERIOD_RE)) {
      const before = text.slice(0, m.index).trim();
      if (m[1]!.toLowerCase() === "from" && before !== "" && !STATEMENT_WORDS_RE.test(before)) continue;
      const [from, to] = [bothWays(m[2]!), bothWays(m[3]!)];
      // both dates in the same order, day first or month first: the table's own order when the mapping gives one
      const spans: Span[] = [];
      if (!dateFormat?.startsWith("MM/") && from.dayFirst && to.dayFirst) spans.push({ from: from.dayFirst, to: to.dayFirst });
      // "auto" reads a figures-only date day first, month first only where day first is no date (parse.ts parseDate): the
      // rows were read that way, so the period is too
      const monthFirstToo = dateFormat === "auto" ? spans.length === 0 : !dateFormat?.startsWith("DD");
      if (monthFirstToo && from.monthFirst && to.monthFirst && !spans.some((x) => x.from === from.monthFirst && x.to === to.monthFirst)) spans.push({ from: from.monthFirst, to: to.monthFirst });
      // two readings the rows both fit (or no rows to tell them apart) are not chosen between
      const fitting = spans.filter(holds);
      if (fitting.length === 1) found.push(fitting[0]!);
    }
  }
  const length = (s: Span) => Date.parse(s.to) - Date.parse(s.from);
  return found.sort((a, b) => length(a) - length(b) || a.from.localeCompare(b.from))[0] ?? null;
}
