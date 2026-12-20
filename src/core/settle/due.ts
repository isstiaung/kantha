// When each recurring statement is next out, and whether it is due (Sources page, dashboard). Pure: no DB, no DOM.
//
// A source's last covered day is the latest period end over its imported files (else the last day its rows cover). Each of
// its guides with a cadence comes due a set number of days after the first period end strictly after that day: a
// statement for the month ending 30 Sep is in hand, so October's is the next one, out on 15 Nov when a CAS takes 15 days.

import { addDays, type IsoDate } from "@/core/model/dates";
import type { DocumentGuide, StatementCadence } from "./types";

export type DueStatus = "up_to_date" | "due" | "overdue" | "not_started";

export const DUE_STATUS_LABELS: Record<DueStatus, string> = {
  up_to_date: "Up to date",
  due: "Due",
  overdue: "Overdue",
  not_started: "Not started",
};

/** Days past its due date after which a statement is overdue. */
export const OVERDUE_AFTER_DAYS = 30;

export interface GuideDue {
  guideId: string;
  /** The end of the period its next statement covers. */
  periodEnd: IsoDate;
  /** When that statement can be had. */
  nextDue: IsoDate;
}

export interface SourceDue {
  status: DueStatus;
  lastCovered: IsoDate | null;
  /** The soonest of its guides' due dates; null when nothing is imported. */
  nextDue: IsoDate | null;
  /** Its recurring guides, soonest due first (empty when nothing is imported). */
  guides: GuideDue[];
  /** Guide ids due by the day asked about: what to download now. */
  dueGuides: string[];
}

const lastDayOfMonth = (y: number, m: number): IsoDate => {
  const d = new Date(Date.UTC(y, m, 0));
  return `${String(d.getUTCFullYear()).padStart(4, "0")}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
};

/** The same day `n` months on, clamped to the month's last day (31 Jan + 1 month = 28 or 29 Feb). */
export function addMonths(iso: IsoDate, n: number): IsoDate {
  const y = Number(iso.slice(0, 4));
  const m = Number(iso.slice(5, 7)) - 1 + n;
  const day = Number(iso.slice(8, 10));
  const end = lastDayOfMonth(y + Math.floor(m / 12), (((m % 12) + 12) % 12) + 1);
  return Number(end.slice(8, 10)) < day ? end : `${end.slice(0, 8)}${String(day).padStart(2, "0")}`;
}

const MONTHS_IN: Record<StatementCadence["every"], number> = { month: 1, quarter: 3, year: 12 };

/** The first period end strictly after `after`: a calendar month, a quarter (Jun, Sep, Dec, Mar) or an FY (31 Mar); or, anchored to the statement, a period on from it. */
export function nextPeriodEnd(c: StatementCadence, after: IsoDate): IsoDate {
  if (c.anchor === "statement") return addMonths(after, MONTHS_IN[c.every]);
  let y = Number(after.slice(0, 4));
  let m = Number(after.slice(5, 7));
  for (;;) {
    const end = lastDayOfMonth(y, m);
    const ends = c.every === "month" || (c.every === "quarter" ? m % 3 === 0 : m === 3);
    if (ends && end > after) return end;
    if (m === 12) {
      y += 1;
      m = 1;
    } else m += 1;
  }
}

/**
 * Where a source's recurring statements stand on `asOf`. Null when none of its guides recurs or its accounts are all closed.
 * "Not started" when nothing is imported; "Up to date" before the next statement is out; "Due" from then; "Overdue" more
 * than OVERDUE_AFTER_DAYS after.
 */
export function sourceDue(
  input: {
    guides: readonly Pick<DocumentGuide, "id" | "cadence">[];
    lastCovered: IsoDate | null;
    /** The last day each guide's own files cover, where it has any: its next statement follows that day, not the source's. */
    coveredByGuide?: Readonly<Record<string, IsoDate>>;
    closed: boolean;
  },
  asOf: IsoDate,
): SourceDue | null {
  const recurring = input.guides.filter((g): g is { id: string; cadence: StatementCadence } => g.cadence !== undefined);
  if (input.closed || recurring.length === 0) return null;
  const last = input.lastCovered;
  if (last === null) return { status: "not_started", lastCovered: null, nextDue: null, guides: [], dueGuides: [] };
  const guides = recurring
    .map((g) => {
      const periodEnd = nextPeriodEnd(g.cadence, input.coveredByGuide?.[g.id] ?? last);
      return { guideId: g.id, periodEnd, nextDue: addDays(periodEnd, g.cadence.availableAfterDays) };
    })
    .sort((a, b) => a.nextDue.localeCompare(b.nextDue));
  const nextDue = guides[0]!.nextDue;
  const status: DueStatus = asOf < nextDue ? "up_to_date" : asOf > addDays(nextDue, OVERDUE_AFTER_DAYS) ? "overdue" : "due";
  return { status, lastCovered: last, nextDue, guides, dueGuides: guides.filter((g) => g.nextDue <= asOf).map((g) => g.guideId) };
}
