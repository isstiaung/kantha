// When each recurring statement is next out, and whether it is due (Sources page, dashboard). Pure: no DB, no DOM.
//
// A source's last covered day is the latest period end over its imported files (else the last day its rows cover). Each of
// its guides with a cadence comes due a set number of days after the first period end strictly after that day: a
// statement for the month ending 30 Sep is in hand, so October's is the next one, out on 15 Nov when a CAS takes 15 days.

import { addDays, type IsoDate } from "@/core/model/dates";
import type { DocumentGuide, StatementCadence } from "./types";
import { labelsOf } from "./lazyText";
import { t, type StringKey } from "@/strings";

export type DueStatus = "up_to_date" | "due" | "overdue" | "not_started";

const DUE_STATUS_KEY: Record<DueStatus, StringKey> = {
  up_to_date: "reconcile.due.upToDate",
  due: "reconcile.due.due",
  overdue: "reconcile.due.overdue",
  not_started: "reconcile.due.notStarted",
};

/** Where a source's statements stand, as the pages say it. */
export const dueStatusLabel = (status: DueStatus): string => t(DUE_STATUS_KEY[status]);

/** The same as a map, for code that reads it as one: each label is asked for when it is read. */
export const DUE_STATUS_LABELS: Record<DueStatus, string> = labelsOf(DUE_STATUS_KEY);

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
  /** The soonest of its guides' due dates; null when nothing is imported, or none is issued until something happens. */
  nextDue: IsoDate | null;
  /** Its recurring guides, soonest due first (empty when nothing is imported; one issued only on activity, with none, is left out). */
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

const MONTHS_IN: Record<StatementCadence["every"], number> = { month: 1, quarter: 3, half: 6, year: 12 };

/** The first period end strictly after `after`: a calendar month, a quarter (Jun, Sep, Dec, Mar), a half (Sep, Mar) or an FY (31 Mar); or, anchored to the statement, a period on from it. */
export function nextPeriodEnd(c: StatementCadence, after: IsoDate): IsoDate {
  if (c.anchor === "statement") return addMonths(after, MONTHS_IN[c.every]);
  let y = Number(after.slice(0, 4));
  let m = Number(after.slice(5, 7));
  for (;;) {
    const end = lastDayOfMonth(y, m);
    const ends = c.every === "month" || (c.every === "quarter" ? m % 3 === 0 : c.every === "half" ? m % 6 === 3 : m === 3);
    if (ends && end > after) return end;
    if (m === 12) {
      y += 1;
      m = 1;
    } else m += 1;
  }
}

/** The end of the period, after the one ending `covered`, that holds `day` (after `covered`): the period its statement covers. */
function periodEndHolding(c: StatementCadence, covered: IsoDate, day: IsoDate): IsoDate {
  // a period anchored to the statement runs whole months on from `covered` itself (31 Jan, 28 Feb, 31 Mar: not 28 Mar)
  if (c.anchor === "statement") {
    let k = 1;
    while (addMonths(covered, k * MONTHS_IN[c.every]) < day) k++;
    return addMonths(covered, k * MONTHS_IN[c.every]);
  }
  let end = nextPeriodEnd(c, covered);
  while (end < day) end = nextPeriodEnd(c, end);
  return end;
}

/** The statement after one covering to `covered`: the end of the period it covers, and the day it can be had. */
export interface NextStatement {
  periodEnd: IsoDate;
  nextDue: IsoDate;
}

/**
 * When the statement after one covering to `covered` is out. A document issued every period: the next period's end,
 * plus the days it takes. One issued only for a period something happened in (`activityOnly`): the period holding
 * `activity`, the first day after `covered` something happened; with nothing since, the end of the first whole quiet period
 * after `covered` for a document that still comes then (the depository's half-yearly statement: a half-year that began
 * after `covered`, since a statement ending inside a half-year means that half-year had a transaction), else none (null): a
 * card with no spend issues no statement. `activity` undefined: not known, so every period is taken to have some.
 */
export function nextStatement(c: StatementCadence, covered: IsoDate, activity?: IsoDate | null): NextStatement | null {
  const at = (periodEnd: IsoDate): NextStatement => ({ periodEnd, nextDue: addDays(periodEnd, c.availableAfterDays) });
  if (!c.activityOnly || activity === undefined) return at(nextPeriodEnd(c, covered));
  if (activity !== null && activity > covered) return at(periodEndHolding(c, covered, activity));
  const quiet = c.activityOnly.quiet;
  if (!quiet) return null;
  const q: StatementCadence = { every: quiet, availableAfterDays: c.availableAfterDays };
  const first = nextPeriodEnd(q, covered);
  // `covered` a quiet period's own end: the next whole one is the one after it starts the day after `covered`
  const startsAfter = nextPeriodEnd(q, addDays(covered, -1)) === covered;
  return at(startsAfter ? first : nextPeriodEnd(q, first));
}

/** What `activityOnly.counts` reads: an account's rows (date, and whether units moved) and its printed balances. */
export interface ActivityEvidence {
  rows: readonly { tradeDate: IsoDate; instrumentId: string | null; quantity: { isZero(): boolean } | null }[];
  balances: readonly { date: IsoDate; value: { isZero(): boolean } | null }[];
}

/**
 * The first day after `covered` something happened that a document issued only on activity would show: a row moving units
 * ("units"), or any row, or (`covered` + 1) a balance owed on the last printed balance on or before `covered` ("any"). Null
 * when nothing did. Read from the rows and balances themselves, so the order they arrived in does not matter.
 */
export function firstActivityAfter(counts: "units" | "any", covered: IsoDate, evidence: ActivityEvidence): IsoDate | null {
  let first: IsoDate | null = null;
  for (const t of evidence.rows) {
    if (t.tradeDate <= covered) continue;
    if (counts === "units" && (t.instrumentId === null || t.quantity === null || t.quantity.isZero())) continue;
    if (first === null || t.tradeDate < first) first = t.tradeDate;
  }
  if (counts === "any") {
    const last = evidence.balances.filter((b) => b.date <= covered && b.value !== null).sort((x, y) => x.date.localeCompare(y.date)).at(-1);
    if (last && !last.value!.isZero()) return addDays(covered, 1);
  }
  return first;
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
    /**
     * For a guide issued only on activity: what happened in the accounts it is about (`firstActivityAfter` reads it from its
     * covered day). A guide missing here is taken to have activity every period.
     */
    activity?: Readonly<Record<string, ActivityEvidence>>;
    closed: boolean;
  },
  asOf: IsoDate,
): SourceDue | null {
  const recurring = input.guides.filter((g): g is { id: string; cadence: StatementCadence } => g.cadence !== undefined);
  if (input.closed || recurring.length === 0) return null;
  const last = input.lastCovered;
  if (last === null) return { status: "not_started", lastCovered: null, nextDue: null, guides: [], dueGuides: [] };
  const guides = recurring
    .flatMap((g) => {
      const covered = input.coveredByGuide?.[g.id] ?? last;
      const evidence = g.cadence.activityOnly ? input.activity?.[g.id] : undefined;
      const next = nextStatement(g.cadence, covered, evidence === undefined ? undefined : firstActivityAfter(g.cadence.activityOnly!.counts, covered, evidence));
      return next ? [{ guideId: g.id, ...next }] : [];
    })
    .sort((a, b) => a.nextDue.localeCompare(b.nextDue));
  // nothing will be issued until something happens (a card not used since its last statement): up to date, no date
  if (guides.length === 0) return { status: "up_to_date", lastCovered: last, nextDue: null, guides: [], dueGuides: [] };
  const nextDue = guides[0]!.nextDue;
  const status: DueStatus = asOf < nextDue ? "up_to_date" : asOf > addDays(nextDue, OVERDUE_AFTER_DAYS) ? "overdue" : "due";
  return { status, lastCovered: last, nextDue, guides, dueGuides: guides.filter((g) => g.nextDue <= asOf).map((g) => g.guideId) };
}
