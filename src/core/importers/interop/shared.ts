// What the files other tools write have in common with the owner's own record: they are no statement, they may name
// their accounts row by row, they date rows in UTC or in a day order of their own, and they may give each transaction a reference.
// Pure TS: no DB, no DOM.

import type { IsoDate } from "@/core/model/dates";
import { REFERENCE } from "@/core/model/reference";
import type { CanonicalRow } from "@/core/importers/types";
import { IST_OFFSET_MINUTES } from "../readerKit";

/** The owner's CSV template; kept here as text so modules that only need the id do not load the reader. */
export const TEMPLATE_SOURCE_ID = "manual_template";
/** Ghostfolio's activities (CSV or its JSON export), and Maybe's trades CSV. */
export const GHOSTFOLIO_SOURCE = "ghostfolio_activities";

/**
 * Readers whose files are no statement: the owner's record and other tools' exports. They do not say an account's
 * history is whole up to any day, so they never tell how far its statements reach (To settle's "statements end on").
 */
export const NOT_STATEMENT_SOURCES: ReadonlySet<string> = new Set([TEMPLATE_SOURCE_ID, GHOSTFOLIO_SOURCE]);

/** Readers whose files name their accounts row by row: each named account is a part of the file, placed by its name. */
export const NAMED_ACCOUNT_SOURCES: ReadonlySet<string> = new Set([TEMPLATE_SOURCE_ID, GHOSTFOLIO_SOURCE]);

/**
 * A row the source gives a reference of its own (model/reference.ts): kept with it, and identified by it with its type, asset and
 * units, under one key for every reader that does so. So two files listing the same transaction hold it once, whatever
 * note each adds; the engine pairs units moved out and in by it, and so does Transfers.
 */
export function withReference(row: CanonicalRow, reference: string): CanonicalRow {
  const id = reference.trim();
  if (!id) return row;
  return {
    ...row,
    raw: { ...row.raw, [REFERENCE.key]: id },
    identity: `${REFERENCE.prefix}:${id.toLowerCase()}|${row.type}|${row.instrumentRef?.symbol ?? row.currency}|${row.quantity?.toFixed() ?? row.amount.toFixed()}`,
    dedupeAs: REFERENCE.key,
  };
}

/**
 * A row of another app's export with no reference, identified by what it did (its instant, type, asset and units) rather than
 * its words: a note or description edited in that app before the next export does not make it a new row.
 */
export function withContentIdentity(row: CanonicalRow): CanonicalRow {
  if (row.identity) return row;
  return {
    ...row,
    identity: `at:${row.tradeAt ?? row.tradeDate}|${row.type}|${row.instrumentRef?.symbol ?? row.currency}|${row.quantity?.toFixed() ?? row.amount.toFixed()}`,
  };
}

// -- Dates --------------------------------------------------------------------------------------------------------------

/** How a file writes a numeric date: day first, month first, or either, as the file's own unambiguous dates show. */
export type DateOrder = "dmy" | "mdy" | "auto";

interface Parts {
  y: number;
  m: number;
  d: number;
  time: { h: number; mi: number; s: number } | null;
  /** Minutes east of UTC the cell itself names (Z, UTC, +05:30); null when it names none. */
  zone: number | null;
}

const TIME = String.raw`(?:[T ,]+(\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?\s*([AaPp][Mm])?)?\s*(Z|UTC|GMT|[+-]\d{2}:?\d{2})?`;
const ISO_RE = new RegExp(String.raw`^(\d{4})-(\d{1,2})-(\d{1,2})${TIME}$`);
const NUM_RE = new RegExp(
  String.raw`^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})${TIME}$`,
);

function zoneOf(z: string | undefined): number | null {
  if (!z) return null;
  const u = z.toUpperCase();
  if (u === "Z" || u === "UTC" || u === "GMT") return 0;
  const m = u.match(/^([+-])(\d{2}):?(\d{2})$/);
  return m
    ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3]))
    : null;
}

function timeOf(m: RegExpMatchArray, at: number): Parts["time"] {
  if (m[at] === undefined) return null;
  let h = Number(m[at]);
  const ampm = m[at + 3];
  if (ampm) {
    if (h < 1 || h > 12) return { h: 99, mi: 0, s: 0 };
    const pm = ampm.toLowerCase() === "pm";
    h = h === 12 ? (pm ? 12 : 0) : pm ? h + 12 : h;
  }
  return { h, mi: Number(m[at + 1]), s: m[at + 2] ? Number(m[at + 2]) : 0 };
}

/** The day-first or month-first reading a numeric date allows: "dmy", "mdy", "both" (the two agree, or either could be), or null. */
export function numericOrder(cell: string): "dmy" | "mdy" | "both" | null {
  const m = cell.trim().match(NUM_RE);
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  if (a > 12 && b <= 12) return "dmy";
  if (b > 12 && a <= 12) return "mdy";
  return a <= 12 && b <= 12 ? "both" : null;
}

/**
 * The order a file's numeric dates are in, from the dates themselves: day first when some can only be day first and none can only
 * be month first, and the other way round; "auto" when nothing settles it (each row's date must then settle itself).
 */
export function orderOfFile(
  cells: readonly string[],
  fixed: DateOrder,
): DateOrder {
  if (fixed !== "auto") return fixed;
  const seen = new Set(
    cells.map(numericOrder).filter((o) => o === "dmy" || o === "mdy"),
  );
  return seen.size === 1 ? ([...seen][0] as DateOrder) : "auto";
}

/** A date cell read: its parts, "ambiguous" (a numeric date the file's order does not settle), or null (no date). */
function partsOf(cell: string, order: DateOrder): Parts | "ambiguous" | null {
  const t = cell.trim();
  let m = t.match(ISO_RE);
  if (m)
    return {
      y: Number(m[1]),
      m: Number(m[2]),
      d: Number(m[3]),
      time: timeOf(m, 4),
      zone: zoneOf(m[8]),
    };
  m = t.match(NUM_RE);
  if (!m) return null;
  const a = Number(m[1]);
  const b = Number(m[2]);
  let dayFirst: boolean;
  if (order === "dmy") dayFirst = true;
  else if (order === "mdy") dayFirst = false;
  else {
    const o = numericOrder(t);
    if (o === "dmy") dayFirst = true;
    else if (o === "mdy") dayFirst = false;
    else if (a === b) dayFirst = true;
    else return "ambiguous";
  }
  return {
    y: Number(m[3]),
    m: dayFirst ? b : a,
    d: dayFirst ? a : b,
    time: timeOf(m, 4),
    zone: zoneOf(m[8]),
  };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** A moment a file names: the day it is in India (the app's day, Asia/Kolkata) and, when the cell has a time, the UTC instant. */
export interface Moment {
  tradeDate: IsoDate;
  tradeAt?: string;
}

/**
 * Read a date cell. A cell with a time is an instant in the zone it names, else in `defaultOffset` minutes east of UTC (0 for a
 * file in UTC, 330 for the owner's own record), and is dated by the day it was in India; a date alone is that day.
 * "ambiguous": a numeric date whose day and month could be either way round and that the file's order does not settle.
 */
export function momentOf(
  cell: string,
  order: DateOrder,
  defaultOffset: number,
): Moment | "ambiguous" | null {
  const p = partsOf(cell, order);
  if (p === null || p === "ambiguous") return p;
  const day = new Date(Date.UTC(p.y, p.m - 1, p.d));
  if (
    day.getUTCFullYear() !== p.y ||
    day.getUTCMonth() !== p.m - 1 ||
    day.getUTCDate() !== p.d
  )
    return null;
  if (!p.time) return { tradeDate: `${p.y}-${pad(p.m)}-${pad(p.d)}` };
  const { h, mi, s } = p.time;
  if (h > 23 || mi > 59 || s > 59) return null;
  const utc =
    Date.UTC(p.y, p.m - 1, p.d, h, mi, s) - (p.zone ?? defaultOffset) * 60_000;
  return {
    tradeDate: new Date(utc + IST_OFFSET_MINUTES * 60_000)
      .toISOString()
      .slice(0, 10),
    tradeAt: new Date(utc).toISOString().replace(/\.000Z$/, "Z"),
  };
}

/** A time of day as the owner writes it, HH:MM or HH:MM:SS: the cell's text for `momentOf`, or null when it is not one. */
export function timeCell(text: string): string | null {
  const m = text.trim().match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (
    !m ||
    Number(m[1]) > 23 ||
    Number(m[2]) > 59 ||
    (m[3] !== undefined && Number(m[3]) > 59)
  )
    return null;
  return `${pad(Number(m[1]))}:${m[2]}:${m[3] ?? "00"}`;
}

/** Readers' listed rows ("row N (…): what"), in file order. */
export function byRow(lines: string[]): string[] {
  return lines.sort(
    (a, b) =>
      Number(a.match(/^row (\d+)/)?.[1] ?? 0) -
      Number(b.match(/^row (\d+)/)?.[1] ?? 0),
  );
}
