// A financial year's figures side by side: the app's own (from the statements), what is ON RECORD with the tax department (the
// TIS, with the AIS for who reported it, the TDS and the challans), what was FILED (the return) and how the department
// COMPUTED it (the intimation). Pure: no DB, no DOM. Data and codes only; the page words them.
//
// NOT a tax computation: nothing here is worked out afresh. Each figure of a document is one entry picked by a written rule
// (figures.ts); the app's are the Tax page's own (core/tax). A document never changes an app figure: they stand beside it.
//
// What each row's figures are:
//   interest           app: every counted row of interest, on the day it reached the account, an FD's at maturity where the
//                      bank says only then (income.ts) | on record: the TIS's categories of interest added up | filed: Schedule
//                      OS's "interest, gross".
//   dividends          app: from India and from abroad together | on record: the TIS's dividend | filed: Schedule OS's gross.
//   sale value         app: the full value of what the year's sales of shares, funds and bonds held in India brought in,
//                      before charges | on record: the TIS's "sale of securities and units of mutual fund".
//   capital gains      app: by term, AFTER this year's losses are set against this year's gains and BEFORE losses brought
//                      forward and the yearly tax-free limit, which is what Part B-TI of a return states (gains.ts: a
//                      bucket's net gain less `setOffCurrent`); the total adds the gains in no set-off, as the return's does |
//                      filed: Part B-TI's short-term, long-term and total | computed: the head's total only.
//   business           on record: the TIS's business receipts | filed: gross receipts under the presumptive sections, and
//                      the head's income | computed: the head's income. The app works out no business income.
//   the computation    salary, house property, other sources, gross total income, deductions, total income, the tax, rebate,
//                      surcharge, cess, relief, liability, interest and fees: filed | computed.
//   TDS                app: what the statements print | on record: the tax on the Active lines of the AIS's Part B1 | filed |
//                      computed. Like with like: TDS on interest and on dividends are rows of their own; the rest (on
//                      professional receipts, on salary) is in the documents only.
//   tax paid           The app books a payment on the day it left the bank and cannot tell which year it was for
//                      (income.ts), while a return, an intimation and a challan all go by the year it was paid FOR. So the
//                      documents lead: each challan on record for a year (every AIS lists the challans DEPOSITED in its year
//                      with the year each was for; a return lists its own) is looked for among the app's payments by its
//                      amount and its day, within PAYMENT_MATCH_DAYS (a payment a little more than its challan is that
//                      challan with a payment gateway's charge). A payment no challan accounts for stays in the year it
//                      was paid in, in a row of its own. What was paid with an updated return is stated apart from
//                      self-assessment tax by the return and is counted with it against the challans on record.
//   refund             filed | computed: the last refund row of the order (what is paid out, interest and adjustments in),
//                      differenced against the return by the first (the refund before interest) | on record: the AIS's
//                      refunds for the year | app: the refunds received that match one of those by amount and day.
//                      Tax payable the same way; where an order on an updated return works it out in a table of its own,
//                      the difference is against that table's own "as provided" column, not the return's figure.
//
// A row is left out when no source has it or every source says nil. A figure a source does not have is absent with why,
// never zero.
//
// Differences are given for the pairs that are the same thing in two sources. Under ₹10 between two official figures is the
// department's rounding (COMMON: total income and tax are rounded to ten), under ₹1 against the app is paise: neither is
// marked. Reasons say why two figures may rightly differ; they are listed only where the figures they speak of do differ, or
// where they say what a figure is.
//
// Which document: for each kind and year the one that stands (`taxDocsInForce`). An intimation answers the return on record
// when the day it gives for the return's filing is the return's day, or both are the year's one first filing; an intimation
// of an EARLIER filing (the return was since revised or updated) is shown and never differenced against the newer return.

import { indianFy } from "@/core/analytics/periods";
import { addDays, daysBetween, type IsoDate } from "@/core/model/dates";
import { D, Decimal, ZERO, type Dec } from "@/core/model/decimal";
import type { TaxClass } from "@/core/tax/rules";
import { list } from "@/strings/format";
import { EXEMPT_GAINS, type BucketTotal, type SetOffStep, type TaxLine } from "@/core/tax/gains";
import type { IncomeYear, TaxPayment } from "@/core/tax/income";
import {
  INTEREST_TOPICS,
  ITR_ONLY,
  STATED_FIGURES,
  TDS_GROUPS,
  aisChallans,
  aisRefunds,
  aisReporters,
  aisTax,
  intimationEntries,
  intimationEntry,
  itrChallans,
  itrEntry,
  itrGainsApart,
  itrInterest,
  itrPresumptiveReceipts,
  itrTdsByGroup,
  tisEntry,
  tisInterest,
  tisReporters,
  type Challan,
  type InterestTopic,
  type PaymentTopic,
  type ReportedBy,
  type StatedFigureId,
  type TdsGroup,
} from "./figures";
import { taxDocsInForce } from "./store";
import type { TaxDoc, TaxDocKind, TaxFiling, TaxTopic } from "./types";

// -- dated rules -------------------------------------------------------------------------------------------------------------------

/** Two official figures this close are the department's rounding (total income and tax are rounded to ten rupees). */
export const OFFICIAL_ROUNDING = 10;
/** A challan's day of deposit and the day the payment left the bank: the same payment when no further apart than this. */
export const PAYMENT_MATCH_DAYS = 3;
/**
 * Tax paid by card or through a payment gateway carries the gateway's charge in the same row of the statement: a payment
 * that is more than the challan by no more than this part of it, as near in days, is that challan with its charge.
 */
export const GATEWAY_CHARGE_MAX = "0.02";
/** A figure under this explains nothing: no note is made of it. */
const WORTH_A_NOTE = 10;
/** A refund's day of payment on record and the day it reached the bank. */
export const REFUND_MATCH_DAYS = 7;
/** With no refund on record: a refund of the order's amount that arrived within this many days of the order is its refund. */
export const REFUND_AFTER_ORDER_DAYS = 180;

/** Sales the department's sources report (depositories and registrars): not gold or holdings abroad. */
export const NOT_REPORTED_SALES: ReadonlySet<TaxClass> = new Set<TaxClass>(["physical_gold", "foreign_share", "foreign_fund"]);

// -- shapes ------------------------------------------------------------------------------------------------------------------------

export const COMPARE_COLUMNS = ["app", "onRecord", "filed", "computed"] as const;
export type CompareColumn = (typeof COMPARE_COLUMNS)[number];
export type CompareSource = "app" | "tis" | "ais" | "itr" | "intimation";

export const COMPARE_ROWS = [
  "interest",
  "dividends",
  "saleValue",
  "gainsShort",
  "gainsLong",
  "gainsTotal",
  "businessReceipts",
  "businessIncome",
  "salary",
  "houseProperty",
  "otherSources",
  "grossTotalIncome",
  "deductions",
  "totalIncome",
  "taxOnIncome",
  "rebate",
  "surcharge",
  "cess",
  "relief",
  "liability",
  "interestAndFees",
  "tds",
  "tdsInterest",
  "tdsDividends",
  "tcs",
  "advanceTax",
  "selfAssessmentTax",
  "otherTaxPaid",
  "taxPaidUnplaced",
  "refund",
  "taxPayable",
] as const;
export type CompareRowId = (typeof COMPARE_ROWS)[number];

export const COMPARE_GROUPS = ["income", "gains", "business", "computation", "tax", "paid"] as const;
export type CompareGroup = (typeof COMPARE_GROUPS)[number];

/** Why a column has no figure. */
export const MISSING_WHYS = [
  "app_not_worked_out", // the app does not work this figure out
  "app_nothing", // the statements show nothing of it in the year
  "app_needs_challans", // which year a payment was for is known only from a challan, and none is on record for the year
  "app_no_payment_found", // no payment (or refund) of the amounts on record is in the statements near their days
  "no_document", // the document that gives it (`wants`) is not on record for the year
  "no_later_ais", // self-assessment tax and refunds are listed in a LATER year's AIS, and none is on record
  "not_stated", // the document on record does not state it
  "not_given_here", // this kind of document never gives this figure
] as const;
export type MissingWhy = (typeof MISSING_WHYS)[number];

export interface FigureCell {
  amount: Dec;
  source: CompareSource;
  /** The one entry it was picked as, where it is one. */
  code?: string;
  /** As computed: what to difference against the return where that is not `amount` (a refund before the interest paid with it). */
  like?: Dec;
  /**
   * As computed, from a table an order adds for an updated return: what the order itself prints beside it as provided by the
   * taxpayer. The difference is taken against this, not against the return's own figure, which is before what was paid with it.
   */
  against?: Dec;
  /** As filed: paid with an updated return on top of this figure; counted with it against what is on record. */
  withUpdated?: Dec;
  /** The TIS's figure as accepted by the taxpayer, where that is not the processed one. */
  accepted?: Dec;
  /** "As computed" of another filing than the return on record: shown, never differenced against that return. */
  otherFiling?: boolean;
  /** With `otherFiling`: what the order prints as provided by the taxpayer in the filing it answers. */
  filedThen?: Dec;
}
export interface MissingCell {
  amount: null;
  why: MissingWhy;
  /** `no_document`: the kind of document that would give it. */
  wants?: TaxDocKind;
}
export type CompareCell = FigureCell | MissingCell;

export interface CompareDifference {
  /** `of` less `from`. */
  of: CompareColumn;
  from: CompareColumn;
  amount: Dec;
  /** Only rounding: nothing to mark. */
  rounding: boolean;
}

export const COMPARE_REASONS = [
  // what a figure is
  "sale_value_what_app_counts",
  "sale_value_as_reported",
  "gains_what_app_counts",
  "payments_matched",
  "payments_unplaced",
  "refund_matched",
  "tds_app_sees_statements",
  // why two figures may rightly differ
  "interest_day_counted",
  "interest_at_maturity",
  "interest_deposits_unpaid",
  "interest_as_received",
  "interest_retirement_apart",
  "interest_on_refund",
  "interest_foreign",
  "only_imported_accounts",
  "filed_is_your_figure",
  "dividends_day_counted",
  "dividends_foreign_not_on_record",
  "dividends_fund_option",
  "gains_set_off_choice",
  "gains_charges_in_cost",
  "gains_not_sure",
  "gains_needs",
  "gains_exempt_apart",
  "business_receipts_reported",
  "tds_outside_app",
  "tds_when_counted",
  "payment_not_found",
  "payment_with_charge",
  "paid_with_updated_return",
  "computed_in_own_table",
  "refund_with_interest",
  "computed_then_differs",
] as const;
export type CompareReason = (typeof COMPARE_REASONS)[number];

/** A reason with the figure it speaks of, where it has one. */
export interface CompareNote {
  code: CompareReason;
  amount?: Dec;
  count?: number;
  days?: number;
}

export const COMPARE_PARTS = ["indian", "foreign", "byYearEarned", "beforeSetOff", "otherGains", "section", "presumptive", "challan", "payment", "refundOnRecord", "refundReceived", "orderRow", "withUpdatedReturn"] as const;
export type ComparePartId = (typeof COMPARE_PARTS)[number] | InterestTopic | `tds.${TdsGroup}`;

/** One line of a row's breakdown: a part of the figure, in whichever columns have it. */
export interface ComparePart {
  id: ComparePartId;
  /** Text a document prints for the line (an order's row, a challan's kind): shown as printed. */
  label?: string;
  /** `section`, `presumptive`: the section of the Act. */
  section?: string;
  /** The line's own day in the documents. */
  date?: IsoDate;
  /** The day of the app's own row, where it is another. */
  appDate?: IsoDate;
  app?: Dec;
  onRecord?: Dec;
  filed?: Dec;
  computed?: Dec;
}

export interface AppPayer {
  instrumentId: string | null;
  accountId: string;
  amount: Dec;
}

export interface CompareRow {
  id: CompareRowId;
  group: CompareGroup;
  app: CompareCell;
  onRecord: CompareCell;
  filed: CompareCell;
  computed: CompareCell;
  differences: CompareDifference[];
  reasons: CompareNote[];
  parts: ComparePart[];
  /** Who reported it, as the documents print the names: a TIS's processed lines, else an AIS's blocks (never added up). */
  reporters: { from: "tis" | "ais"; lines: ReportedBy[] } | null;
  /** The app's own payers of the same thing, beside them: no name is matched to a name. */
  appPayers: AppPayer[];
}

/** A document that stands for the year. */
export interface DocOnRecord {
  kind: TaxDocKind;
  /** Generated on (AIS, TIS), filed on (a return), ordered on (an intimation). */
  asOf: IsoDate | null;
  /** A return's form; an intimation's section. */
  form: string | null;
  filing: TaxFiling | null;
  /** An intimation: the day the return it answers was filed. */
  filedOn: IsoDate | null;
  regime: "new" | "old" | null;
  /** Earlier documents of the kind and year, kept for the record and not counted. */
  earlier: number;
}

export type CompareFact =
  | { code: "return_filing"; filing: "revised" | "updated" | "belated" }
  | { code: "intimation_of_earlier_filing" | "intimation_of_later_filing"; filedOn: IsoDate | null; filing: TaxFiling | null }
  | { code: "regime"; regime: "new" | "old" };

export interface YearComparison {
  fy: number;
  docs: Record<TaxDocKind, DocOnRecord | null>;
  /** Whether any document stands for the year. */
  any: boolean;
  /** Which filing the intimation on record answers, against the return on record. */
  computedOf: "same" | "earlier" | "later";
  facts: CompareFact[];
  rows: CompareRow[];
}

/** A document as the comparison reads it: as read, with what `taxDocsInForce` orders two of a kind by. */
export type ComparedDoc = TaxDoc & { id?: string; importedAt?: string };

/** What the comparison reads of the app's year of interest, dividends and TDS (an `IncomeYear`). */
export type ComparedIncome = Pick<IncomeYear, "interest" | "dividends" | "tds">;
/** What the comparison reads of the app's year of capital gains (a `TaxYear`). */
export interface ComparedGains {
  buckets: readonly Pick<BucketTotal, "term" | "charge" | "net" | "setOffCurrent" | "taxable">[];
  setOff: readonly Pick<SetOffStep, "from">[];
  exempt: Dec;
  unsureLines: number;
  needs: readonly unknown[];
  lines: readonly Pick<TaxLine, "event" | "taxClass" | "consideration">[];
}

export interface CompareInput {
  /** The app's year of interest, dividends and TDS; null when the statements have nothing in the year. */
  income: ComparedIncome | null;
  /** The app's year of capital gains; null when they have none. */
  year: ComparedGains | null;
  /** Every tax document on record, of every year. */
  docs: readonly ComparedDoc[];
  /** Every row the app counts as tax paid or refunded, of every year (`InvestmentIncome.taxPaid`). */
  taxPaid?: readonly TaxPayment[];
}

// -- small helpers ---------------------------------------------------------------------------------------------------------------

const figure = (amount: Dec, source: CompareSource, more: Partial<FigureCell> = {}): FigureCell => ({ amount, source, ...more });
const missing = (why: MissingWhy, wants?: TaxDocKind): MissingCell => ({ amount: null, why, ...(wants ? { wants } : {}) });
const NOT_HERE = (): MissingCell => missing("not_given_here");
const total = (xs: readonly Dec[]): Dec => xs.reduce((acc, x) => acc.plus(x), ZERO);
const some = (d: Dec | null | undefined): d is Dec => d !== null && d !== undefined && !d.isZero();
/** Enough of a figure to explain a difference by. */
const worth = (d: Dec | null | undefined): d is Dec => d !== null && d !== undefined && d.abs().gte(WORTH_A_NOTE);

/** The pairs of a row that are one thing in two sources. */
type Pairs = readonly (readonly [of: CompareColumn, from: CompareColumn])[];

function differencesOf(cells: Pick<CompareRow, CompareColumn>, pairs: Pairs): CompareDifference[] {
  const out: CompareDifference[] = [];
  for (const [of, from] of pairs) {
    const a = cells[of];
    const b = cells[from];
    if (a.amount === null || b.amount === null) continue;
    // an order on another filing says nothing of the return on record
    if ((a.otherFiling && from === "filed") || (b.otherFiling && of === "filed")) continue;
    const left = of === "computed" && from === "filed" && a.like !== undefined ? a.like : of === "filed" && from === "onRecord" && a.withUpdated !== undefined ? a.amount.plus(a.withUpdated) : a.amount;
    const right = of === "computed" && from === "filed" && a.against !== undefined ? a.against : b.amount;
    const amount = left.minus(right);
    const official = of !== "app" && from !== "app";
    out.push({ of, from, amount, rounding: amount.abs().lt(official ? OFFICIAL_ROUNDING : 1) });
  }
  return out;
}

/** Which filing an intimation answers, against the return on record. */
export function intimationAnswers(itr: Pick<TaxDoc, "asOf" | "filing"> | null, intimation: Pick<TaxDoc, "filedOn" | "filing"> | null): YearComparison["computedOf"] {
  if (!itr || !intimation) return "same";
  const then = intimation.filedOn ?? null;
  const now = itr.asOf;
  if (then !== null && now !== null && then === now) return "same";
  // a year has one first filing (on time or belated): an order on it answers it, whatever day each document gives
  const first = (f: TaxFiling | undefined): boolean => f === "original" || f === "belated";
  if (first(itr.filing) && first(intimation.filing)) return "same";
  if (then !== null && now !== null) return then < now ? "earlier" : "later";
  // no day to go by: a first filing comes before a revised one, and that before an updated one
  const rank = (f: TaxFiling | undefined): number | null => (f === undefined || f === "other" ? null : first(f) ? 0 : f === "revised" ? 1 : 2);
  const [a, b] = [rank(intimation.filing), rank(itr.filing)];
  return a === null || b === null || a === b ? "same" : a < b ? "earlier" : "later";
}

// -- tax payments: which of the app's payments is which challan ------------------------------------------------------------------

interface PlacedChallan {
  challan: Challan;
  payment: TaxPayment | null;
  /** What the payment is more than the challan by: a payment gateway's charge. */
  charge?: Dec;
}

/**
 * Every challan the documents list, of every year, each with the app's payment that is it: the same amount, no more than
 * PAYMENT_MATCH_DAYS from the day of deposit, the nearest day first, a payment used once; then, for a challan still without
 * one, a payment as near that is a little more than it (GATEWAY_CHARGE_MAX: the charge of paying by card). A return's own row that an AIS
 * also lists (same year and amount, the day no further apart than that) is the AIS's. What is left of the app's payments is in no challan on record.
 */
export function placePayments(docs: readonly Pick<TaxDoc, "kind" | "fy" | "entries">[], taxPaid: readonly TaxPayment[]): { placed: PlacedChallan[]; unplaced: TaxPayment[] } {
  const fromAis = docs.flatMap((d) => aisChallans(d));
  const same = (x: Challan, y: Challan): boolean => x.fy === y.fy && x.amount.eq(y.amount) && x.date !== null && y.date !== null && Math.abs(daysBetween(x.date, y.date)) <= PAYMENT_MATCH_DAYS;
  const left = [...fromAis];
  const fromItr: Challan[] = [];
  for (const c of docs.flatMap((d) => itrChallans(d))) {
    const at = left.findIndex((a) => same(a, c));
    if (at >= 0) left.splice(at, 1);
    else fromItr.push(c);
  }
  const challans = [...fromAis, ...fromItr].sort((x, y) => (x.date ?? "").localeCompare(y.date ?? "") || x.fy - y.fy);
  const open = taxPaid.filter((p) => p.what === "income_tax" && !p.refund);
  const used = new Set<string>();
  const nearest = (challan: Challan, fits: (p: TaxPayment) => boolean): TaxPayment | null => {
    let best: TaxPayment | null = null;
    if (challan.date === null) return null;
    for (const p of open) {
      if (used.has(p.txnId) || !fits(p)) continue;
      const apart = Math.abs(daysBetween(challan.date, p.date));
      if (apart > PAYMENT_MATCH_DAYS) continue;
      if (best === null || apart < Math.abs(daysBetween(challan.date, best.date))) best = p;
    }
    if (best) used.add(best.txnId);
    return best;
  };
  // every challan first by its exact amount, so that a payment with a charge never takes another challan's own payment
  const placed: PlacedChallan[] = challans.map((challan) => ({ challan, payment: nearest(challan, (p) => p.amount.minus(challan.amount).abs().lt(1)) }));
  for (const place of placed) {
    if (place.payment !== null) continue;
    const { challan } = place;
    const withCharge = nearest(challan, (p) => p.amount.gt(challan.amount) && p.amount.lte(challan.amount.times(D(1).plus(GATEWAY_CHARGE_MAX))));
    if (withCharge) Object.assign(place, { payment: withCharge, charge: withCharge.amount.minus(challan.amount) });
  }
  return { placed, unplaced: open.filter((p) => !used.has(p.txnId)) };
}

// -- one year ------------------------------------------------------------------------------------------------------------------------

interface Ctx {
  fy: number;
  income: ComparedIncome | null;
  year: ComparedGains | null;
  ais: ComparedDoc | null;
  tis: ComparedDoc | null;
  itr: ComparedDoc | null;
  intimation: ComparedDoc | null;
  /** The AIS that stands for each year: challans and refunds for this year are in later years' statements too. */
  everyAis: ComparedDoc[];
  computedOf: YearComparison["computedOf"];
  taxPaid: readonly TaxPayment[] | null;
  placed: PlacedChallan[];
  unplaced: TaxPayment[];
}

type RowSeed = Pick<CompareRow, "id" | "group" | CompareColumn> & Partial<Pick<CompareRow, "parts" | "reporters" | "appPayers">> & { pairs: Pairs; reasons?: (row: RowView) => (CompareNote | null | false)[] };

/** What a row's reasons are decided on. */
export interface RowView {
  cells: Pick<CompareRow, CompareColumn>;
  /** Whether two columns both have a figure and differ by more than rounding. */
  differ: (a: CompareColumn, b: CompareColumn) => boolean;
  /** Whether `a` has more than `b`, by more than rounding. */
  more: (a: CompareColumn, b: CompareColumn) => boolean;
  has: (c: CompareColumn) => boolean;
}

function rowOf(seed: RowSeed): CompareRow | null {
  const cells = { app: seed.app, onRecord: seed.onRecord, filed: seed.filed, computed: seed.computed };
  const amounts = COMPARE_COLUMNS.map((c) => cells[c].amount).filter((a): a is Dec => a !== null);
  // no source has it, or every source says nil (or paise)
  if (amounts.length === 0 || amounts.every((a) => a.abs().lt(1))) return null;
  const differences = differencesOf(cells, seed.pairs);
  // a pair's difference as the row gives it (like with like), else the plain one; rounding is no difference
  const gap = (a: CompareColumn, b: CompareColumn): Dec | null => {
    const given = differences.find((d) => (d.of === a && d.from === b) || (d.of === b && d.from === a));
    if (given) return given.rounding ? ZERO : given.of === a ? given.amount : given.amount.neg();
    const [x, y] = [cells[a].amount, cells[b].amount];
    if (x === null || y === null) return null;
    const d = x.minus(y);
    return d.abs().lt(a === "app" || b === "app" ? 1 : OFFICIAL_ROUNDING) ? ZERO : d;
  };
  const view: RowView = {
    cells,
    differ: (a, b) => some(gap(a, b)),
    more: (a, b) => gap(a, b)?.gt(0) ?? false,
    has: (c) => cells[c].amount !== null,
  };
  const reasons = (seed.reasons?.(view) ?? []).filter((r): r is CompareNote => r !== null && r !== false);
  return { id: seed.id, group: seed.group, ...cells, differences, reasons, parts: seed.parts ?? [], reporters: seed.reporters ?? null, appPayers: seed.appPayers ?? [] };
}

/** As filed: the return's entry; with no return on record, what the order prints as provided by the taxpayer. */
function filedCell(c: Ctx, id: StatedFigureId): CompareCell {
  const { itr: code, topic } = STATED_FIGURES[id];
  const e = itrEntry(c.itr, code);
  if (e) return figure(e.amount, "itr", { code: e.code });
  if (c.itr) return missing("not_stated");
  const printed = intimationEntry(c.intimation, topic, "filed");
  return printed ? figure(printed.amount, "intimation", { code: printed.code }) : missing("no_document", "itr");
}

/** As computed: the order's row; of another filing than the return on record, marked so with what was filed then. */
function computedCell(c: Ctx, id: StatedFigureId): CompareCell {
  if (!c.intimation) return missing("no_document", "intimation");
  const { topic } = STATED_FIGURES[id];
  const e = intimationEntry(c.intimation, topic, "computed");
  if (!e) return missing("not_stated");
  const cell = figure(e.amount, "intimation", { code: e.code });
  if (id === "refund" || id === "taxPayable") {
    // the first such row is what a return states: the refund before the interest paid with it and before anything already
    // paid out or adjusted; the tax payable before what an updated return adds to it
    const before = intimationEntry(c.intimation, topic, "computed", "first");
    if (before && !before.amount.eq(e.amount)) cell.like = before.amount;
    // a table the order adds for an updated return: its own two columns are the pair
    const beside = intimationEntry(c.intimation, topic, "filed", "first");
    if (/^updated\./.test(e.code) && beside) cell.against = beside.amount;
  }
  if (c.computedOf !== "same" && c.itr) {
    cell.otherFiling = true;
    const then = intimationEntry(c.intimation, topic, "filed");
    if (then) cell.filedThen = then.amount;
  }
  return cell;
}

/** A figure the return states and the order works out again; the app has none, and the department's statements neither. */
function statedRow(c: Ctx, id: StatedFigureId & CompareRowId, group: CompareGroup, more: Partial<RowSeed> = {}): CompareRow | null {
  const computed = computedCell(c, id);
  return rowOf({
    id,
    group,
    app: missing("app_not_worked_out"),
    onRecord: NOT_HERE(),
    filed: filedCell(c, id),
    computed,
    pairs: [["computed", "filed"]],
    reasons: () => [ownTable(computed), thenDiffers(computed)],
    ...more,
  });
}

/** A figure the order works out in a table of its own: said, since it is not differenced against the return's. */
const ownTable = (computed: CompareCell): CompareNote | null => (computed.amount !== null && computed.against !== undefined ? { code: "computed_in_own_table" } : null);

/** An order on another filing whose own two columns differ: said, since the return on record cannot show it. */
function thenDiffers(computed: CompareCell): CompareNote | null {
  if (computed.amount === null || !computed.otherFiling || computed.filedThen === undefined) return null;
  const amount = (computed.like ?? computed.amount).minus(computed.filedThen);
  return amount.abs().lt(OFFICIAL_ROUNDING) ? null : { code: "computed_then_differs", amount: amount.abs() };
}

/** The lines of a topic by the section each is under, as filed and as computed ("234B", "234C"). */
function sectionParts(c: Ctx, topic: TaxTopic): ComparePart[] {
  const parts = new Map<string, ComparePart>();
  const add = (section: string | undefined, column: "filed" | "computed", amount: Dec): void => {
    if (section === undefined || amount.isZero()) return;
    // one document writes "234-I" where the other writes "234I"
    const key = section.replace(/-/g, "");
    const part = parts.get(key) ?? { id: "section", section: key };
    part[column] = (part[column] ?? ZERO).plus(amount);
    parts.set(key, part);
  };
  for (const e of c.itr?.entries ?? []) if (e.topic === topic && e.level === "item" && e.basis === "filed" && /^PartB-TTI\./.test(e.code)) add(e.detail?.section, "filed", e.amount);
  for (const e of c.intimation?.entries ?? []) {
    if (e.topic !== topic || e.level !== "item" || /^[A-Za-z0-9]+\./.test(e.code)) continue;
    if (e.basis === "computed") add(e.detail?.section, "computed", e.amount);
    else if (e.basis === "filed" && !c.itr) add(e.detail?.section, "filed", e.amount);
  }
  return [...parts.values()].sort((x, y) => (x.section ?? "").localeCompare(y.section ?? ""));
}

/** On record from the TIS: a category's processed figure, with the accepted one where it is another. */
function tisCell(c: Ctx, topic: TaxTopic): CompareCell {
  if (!c.tis) return missing("no_document", "tis");
  const e = tisEntry(c.tis, topic);
  if (!e) return missing("not_stated");
  const accepted = tisEntry(c.tis, topic, "accepted");
  return figure(e.amount, "tis", { code: e.code, ...(accepted && !accepted.amount.eq(e.amount) ? { accepted: accepted.amount } : {}) });
}

function reportersOf(c: Ctx, topics: readonly TaxTopic[]): CompareRow["reporters"] {
  const fromTis = tisReporters(c.tis, topics);
  if (fromTis.length > 0) return { from: "tis", lines: fromTis };
  const fromAis = aisReporters(c.ais, topics);
  return fromAis.length > 0 ? { from: "ais", lines: fromAis } : null;
}

const onlyImported = (v: RowView, ...official: CompareColumn[]): CompareNote | null => (official.some((col) => v.more(col, "app")) ? { code: "only_imported_accounts" } : null);
const yourFigure = (v: RowView): CompareNote | null => (v.differ("filed", "onRecord") ? { code: "filed_is_your_figure" } : null);

function incomeRows(c: Ctx): (CompareRow | null)[] {
  const { income, year } = c;
  const appNone = missing("app_nothing");

  // interest
  const onRecord = tisInterest(c.tis);
  const accepted = tisInterest(c.tis, "accepted");
  const filed = itrInterest(c.itr);
  const kinds = INTEREST_TOPICS.map((topic): ComparePart | null => {
    const r = onRecord?.kinds.find((k) => k.topic === topic)?.amount;
    const f = filed?.kinds.find((k) => k.topic === topic)?.amount;
    return r === undefined && f === undefined ? null : { id: topic, ...(r !== undefined ? { onRecord: r } : {}), ...(f !== undefined ? { filed: f } : {}) };
  }).filter((p): p is ComparePart => p !== null);
  const refundInterest = kinds.find((p) => p.id === "interest.refund");
  const interest = rowOf({
    id: "interest",
    group: "income",
    app: income ? figure(income.interest.total, "app") : appNone,
    onRecord: onRecord ? figure(onRecord.total, "tis", accepted && !accepted.total.eq(onRecord.total) ? { accepted: accepted.total } : {}) : c.tis ? missing("not_stated") : missing("no_document", "tis"),
    filed: filed ? figure(filed.total, "itr", { code: filed.entry.code }) : c.itr ? missing("not_stated") : missing("no_document", "itr"),
    computed: NOT_HERE(),
    pairs: [
      ["onRecord", "app"],
      ["filed", "app"],
      ["filed", "onRecord"],
    ],
    // the whole figure again with each deposit's interest in the years it was earned: like with what a bank reports
    parts: [
      ...kinds,
      ...(income && !income.interest.byYearEarned.eq(income.interest.total)
        ? [{ id: "byYearEarned" as const, app: income.interest.byYearEarned, ...(onRecord ? { onRecord: onRecord.total } : {}), ...(filed ? { filed: filed.total } : {}) }]
        : []),
    ],
    reporters: reportersOf(c, INTEREST_TOPICS),
    appPayers: income?.interest.payers.map((p) => ({ instrumentId: p.instrumentId, accountId: p.accountId, amount: p.amount })) ?? [],
    reasons: (v) => {
      const apart = v.differ("onRecord", "app") || v.differ("filed", "app");
      return [
        apart && { code: "interest_day_counted" },
        apart && worth(income?.interest.atMaturity) && { code: "interest_at_maturity", amount: income!.interest.atMaturity },
        apart && income !== null && income.interest.depositsUnpaid.count > 0 && { code: "interest_deposits_unpaid", count: income.interest.depositsUnpaid.count, amount: income.interest.depositsUnpaid.putIn },
        apart && worth(income?.interest.asReceived) && { code: "interest_as_received", amount: income!.interest.asReceived },
        apart && worth(income?.interest.retirement) && { code: "interest_retirement_apart", amount: income!.interest.retirement },
        apart && worth(income?.interest.foreign) && { code: "interest_foreign", amount: income!.interest.foreign },
        apart && refundInterest !== undefined && { code: "interest_on_refund", amount: refundInterest.onRecord ?? refundInterest.filed ?? ZERO },
        onlyImported(v, "onRecord", "filed"),
        yourFigure(v),
      ];
    },
  });

  // dividends
  const indian = income?.dividends.indian ?? ZERO;
  const foreign = income?.dividends.foreign ?? ZERO;
  const dividendFiled = itrEntry(c.itr, ITR_ONLY.dividends);
  const dividends = rowOf({
    id: "dividends",
    group: "income",
    app: income ? figure(indian.plus(foreign), "app") : appNone,
    onRecord: tisCell(c, "dividend"),
    filed: dividendFiled ? figure(dividendFiled.amount, "itr", { code: dividendFiled.code }) : c.itr ? missing("not_stated") : missing("no_document", "itr"),
    computed: NOT_HERE(),
    pairs: [
      ["onRecord", "app"],
      ["filed", "app"],
      ["filed", "onRecord"],
    ],
    parts: foreign.isZero() ? [] : [{ id: "indian", app: indian }, { id: "foreign", app: foreign }],
    reporters: reportersOf(c, ["dividend"]),
    reasons: (v) => {
      const apart = v.differ("onRecord", "app") || v.differ("filed", "app");
      return [apart && { code: "dividends_day_counted" }, apart && worth(foreign) && { code: "dividends_foreign_not_on_record", amount: foreign }, apart && { code: "dividends_fund_option" }, onlyImported(v, "onRecord", "filed"), yourFigure(v)];
    },
  });

  // what the year's sales brought in
  const sales = (year?.lines ?? []).filter((l) => l.event === "sale" && !NOT_REPORTED_SALES.has(l.taxClass));
  const saleValue = rowOf({
    id: "saleValue",
    group: "income",
    app: year ? figure(total(sales.map((l) => l.consideration)), "app") : appNone,
    onRecord: tisCell(c, "gains.sale"),
    filed: NOT_HERE(),
    computed: NOT_HERE(),
    pairs: [["onRecord", "app"]],
    reporters: reportersOf(c, ["gains.sale"]),
    reasons: (v) => [v.has("app") && { code: "sale_value_what_app_counts" }, v.has("app") && v.has("onRecord") && { code: "sale_value_as_reported" }],
  });
  return [interest, dividends, saleValue];
}

/** What is said of the capital gains rows, in this order. */
export const GAINS_NOTES: readonly ((row: { v: RowView; year: ComparedGains | null; isTotal: boolean }) => CompareNote | null | false)[] = [
  ({ v }) => v.has("app") && { code: "gains_what_app_counts" },
  ({ v, year, isTotal }) => !isTotal && v.differ("filed", "app") && (year?.setOff ?? []).some((s) => s.from === "current") && { code: "gains_set_off_choice" },
  ({ v }) => v.differ("filed", "app") && { code: "gains_charges_in_cost" },
  ({ v, year }) => v.differ("filed", "app") && year !== null && year.unsureLines > 0 && { code: "gains_not_sure", count: year.unsureLines },
  ({ v, year }) => v.differ("filed", "app") && year !== null && year.needs.length > 0 && { code: "gains_needs", count: year.needs.length },
  ({ v, year }) => v.differ("filed", "app") && worth(year?.exempt) && { code: "gains_exempt_apart", amount: year!.exempt },
  ({ v }) => onlyImported(v, "filed"),
];

function gainsRows(c: Ctx): (CompareRow | null)[] {
  const { year } = c;
  const buckets = year?.buckets ?? [];
  const ofTerm = (term: "short" | "long") => buckets.filter((b) => b.term === term && !EXEMPT_GAINS.has(b.charge));
  // a bucket's gain left after this year's losses: never negative, a loss of the year shows as nothing (it is carried on)
  const left = (b: (typeof buckets)[number]): Dec => (EXEMPT_GAINS.has(b.charge) ? b.taxable : Decimal.max(b.net, ZERO).minus(b.setOffCurrent));
  const afterSetOff = (term: "short" | "long"): Dec => total(ofTerm(term).map(left));
  const beforeSetOff = (term: "short" | "long"): Dec => total(ofTerm(term).map((b) => b.net));
  // the head's total, and what of it the two terms' rows do not hold (added up: what is left of the total after the others is not exactly nothing)
  const ofAll = total(buckets.map(left));
  const besides = total(buckets.filter((b) => EXEMPT_GAINS.has(b.charge)).map(left));
  const reasons =
    (isTotal: boolean) =>
    (v: RowView): (CompareNote | null | false)[] =>
      GAINS_NOTES.map((note) => note({ v, year, isTotal }));
  const term = (id: "gainsShort" | "gainsLong", which: "short" | "long"): CompareRow | null => {
    const filed = itrEntry(c.itr, ITR_ONLY[id]);
    const before = itrEntry(c.itr, which === "short" ? ITR_ONLY.gainsShortBeforeSetOff : ITR_ONLY.gainsLongBeforeSetOff);
    const part: ComparePart = { id: "beforeSetOff", ...(year ? { app: beforeSetOff(which) } : {}), ...(before ? { filed: before.amount } : {}) };
    return rowOf({
      id,
      group: "gains",
      app: year ? figure(afterSetOff(which), "app") : missing("app_nothing"),
      onRecord: NOT_HERE(),
      filed: filed ? figure(filed.amount, "itr", { code: filed.code }) : c.itr ? missing("not_stated") : missing("no_document", "itr"),
      computed: NOT_HERE(),
      pairs: [["filed", "app"]],
      parts: part.app !== undefined || part.filed !== undefined ? [part] : [],
      reasons: reasons(false),
    });
  };
  const apartFiled = itrGainsApart(c.itr);
  // a row of the form with no name here goes by the form's own
  const unnamed = apartFiled.filter((e) => e.topic === "other");
  const computed = computedCell(c, "gainsTotal");
  const all = rowOf({
    id: "gainsTotal",
    group: "gains",
    app: year ? figure(ofAll, "app") : missing("app_nothing"),
    onRecord: NOT_HERE(),
    filed: filedCell(c, "gainsTotal"),
    computed,
    pairs: [
      ["filed", "app"],
      ["computed", "filed"],
    ],
    parts:
      !besides.isZero() || apartFiled.length > 0
        ? [{ id: "otherGains", ...(unnamed.length > 0 ? { label: list(unnamed.map((e) => e.label)) } : {}), ...(year ? { app: besides } : {}), ...(apartFiled.length > 0 ? { filed: total(apartFiled.map((e) => e.amount)) } : {}) }]
        : [],
    reasons: (v) => [...reasons(true)(v), thenDiffers(computed)],
  });
  return [term("gainsShort", "short"), term("gainsLong", "long"), all];
}

function businessRows(c: Ctx): (CompareRow | null)[] {
  const receipts = itrPresumptiveReceipts(c.itr);
  const first = receipts?.sections[0];
  return [
    rowOf({
      id: "businessReceipts",
      group: "business",
      app: missing("app_not_worked_out"),
      onRecord: tisCell(c, "business"),
      filed: receipts ? figure(receipts.total, "itr", receipts.sections.length === 1 && first ? { code: first.code } : {}) : c.itr ? missing("not_stated") : missing("no_document", "itr"),
      computed: NOT_HERE(),
      pairs: [["filed", "onRecord"]],
      parts: receipts && receipts.sections.length > 1 ? receipts.sections.map((s) => ({ id: "presumptive" as const, section: s.section, filed: s.amount })) : [],
      reporters: reportersOf(c, ["business"]),
      reasons: (v) => [v.differ("filed", "onRecord") && { code: "business_receipts_reported" }],
    }),
    statedRow(c, "businessIncome", "business"),
  ];
}

function computationRows(c: Ctx): (CompareRow | null)[] {
  return [
    // an employer's salary is a category of the TIS; no other head is
    statedRow(c, "salary", "computation", { onRecord: c.tis && tisEntry(c.tis, "salary") ? tisCell(c, "salary") : NOT_HERE() }),
    statedRow(c, "houseProperty", "computation"),
    statedRow(c, "otherSources", "computation"),
    statedRow(c, "grossTotalIncome", "computation"),
    statedRow(c, "deductions", "computation"),
    statedRow(c, "totalIncome", "computation"),
    statedRow(c, "taxOnIncome", "tax"),
    statedRow(c, "rebate", "tax"),
    statedRow(c, "surcharge", "tax"),
    statedRow(c, "cess", "tax"),
    statedRow(c, "relief", "tax"),
    statedRow(c, "liability", "tax"),
    statedRow(c, "interestAndFees", "tax", { parts: sectionParts(c, "tax.interest") }),
  ];
}

function tdsRows(c: Ctx): (CompareRow | null)[] {
  const { income } = c;
  const onRecord = aisTax(c.ais);
  const claimed = itrTdsByGroup(c.itr);
  const noAis = (): MissingCell => missing("no_document", "ais");
  const computed = computedCell(c, "tds");
  // a kind of TDS and a group of one name are the same thing
  const appOf = (g: TdsGroup): Dec | undefined => (income ? (income.tds.byKind as Partial<Record<string, Dec>>)[g] : undefined);
  // what the app cannot see: tax taken off professional receipts, a salary or anything else no statement of an account prints
  const outside = (["business", "salary", "other"] as const).some((g) => some(onRecord?.byGroup[g]) || some(claimed?.byGroup[g]));
  const parts = TDS_GROUPS.filter((g) => g !== "interest" && g !== "dividend")
    .map((g): ComparePart => ({ id: `tds.${g}`, ...(some(appOf(g)) ? { app: appOf(g) } : {}), ...(some(onRecord?.byGroup[g]) ? { onRecord: onRecord!.byGroup[g] } : {}), ...(some(claimed?.byGroup[g]) ? { filed: claimed!.byGroup[g] } : {}) }))
    .filter((p) => p.app !== undefined || p.onRecord !== undefined || p.filed !== undefined);
  const all = rowOf({
    id: "tds",
    group: "paid",
    app: income ? figure(income.tds.total, "app") : missing("app_nothing"),
    onRecord: onRecord ? figure(onRecord.tds, "ais") : noAis(),
    filed: filedCell(c, "tds"),
    computed,
    pairs: [
      ["filed", "onRecord"],
      ["computed", "filed"],
    ],
    parts,
    reasons: (v) => [v.has("app") && (v.differ("onRecord", "app") || v.differ("filed", "app")) && { code: "tds_app_sees_statements" }, v.has("app") && outside && { code: "tds_outside_app" }, yourFigure(v), thenDiffers(computed)],
  });
  const like = (id: "tdsInterest" | "tdsDividends", group: "interest" | "dividend", topics: readonly TaxTopic[]): CompareRow | null =>
    rowOf({
      id,
      group: "paid",
      app: income ? figure(income.tds.byKind[group], "app") : missing("app_nothing"),
      onRecord: onRecord ? figure(onRecord.byGroup[group], "ais") : noAis(),
      // a return whose rows do not say what each was deducted on gives no figure of this kind
      filed: claimed && claimed.unsplit.isZero() ? figure(claimed.byGroup[group], "itr") : c.itr ? missing("not_stated") : missing("no_document", "itr"),
      computed: NOT_HERE(),
      pairs: [
        ["onRecord", "app"],
        ["filed", "onRecord"],
      ],
      reporters: (() => {
        const lines = aisReporters(c.ais, topics).filter((l) => some(l.tax));
        return lines.length > 0 ? { from: "ais" as const, lines } : null;
      })(),
      appPayers: income?.tds.byPayer.filter((p) => p.kind === group).map((p) => ({ instrumentId: p.instrumentId, accountId: p.accountId, amount: p.amount })) ?? [],
      reasons: (v) => [(v.differ("onRecord", "app") || v.differ("filed", "app")) && { code: "tds_when_counted" }, onlyImported(v, "onRecord", "filed"), yourFigure(v)],
    });
  const tcs = statedRow(c, "tcs", "paid", { onRecord: onRecord ? figure(onRecord.tcs, "ais") : noAis(), pairs: [["filed", "onRecord"], ["computed", "filed"]] });
  return [all, like("tdsInterest", "interest", INTEREST_TOPICS), like("tdsDividends", "dividend", ["dividend"]), tcs];
}

function paidRows(c: Ctx): (CompareRow | null)[] {
  const mine = c.placed.filter((p) => p.challan.fy === c.fy);
  // where a challan of each kind would be listed: advance tax in the year's own AIS; self-assessment tax, paid with the
  // return, in the next year's; a payment against a demand in whichever year it was made, so its absence says nothing
  const nextAis = c.everyAis.some((d) => d.fy === c.fy + 1);
  const listed: Record<PaymentTopic, boolean> = { "tax.advance": c.ais !== null, "tax.selfAssessment": nextAis, "tax.paid": false };
  const row = (id: "advanceTax" | "selfAssessmentTax" | "otherTaxPaid", topic: PaymentTopic): CompareRow | null => {
    const challans = mine.filter((p) => p.challan.topic === topic);
    const onRecord = challans.filter((p) => p.challan.from === "ais");
    const found = challans.filter((p) => p.payment !== null);
    const charges = total(found.map((p) => p.charge ?? ZERO));
    const computed = id === "otherTaxPaid" ? NOT_HERE() : computedCell(c, id);
    const withUpdated = id === "selfAssessmentTax" ? itrEntry(c.itr, ITR_ONLY.paidWithUpdatedReturn) : null;
    const filed = id === "otherTaxPaid" ? NOT_HERE() : filedCell(c, id);
    if (filed.amount !== null && filed.source === "itr" && some(withUpdated?.amount)) filed.withUpdated = withUpdated!.amount;
    const parts: ComparePart[] = challans.map(({ challan, payment }) => ({
      id: "challan",
      ...(challan.label ? { label: challan.label } : {}),
      ...(challan.date ? { date: challan.date } : {}),
      ...(challan.from === "ais" ? { onRecord: challan.amount } : { filed: challan.amount }),
      ...(payment ? { app: payment.amount, ...(payment.date !== challan.date ? { appDate: payment.date } : {}) } : {}),
    }));
    if (filed.amount !== null && filed.withUpdated !== undefined) parts.push({ id: "withUpdatedReturn", filed: filed.withUpdated });
    return rowOf({
      id,
      group: "paid",
      app: c.taxPaid === null ? missing("app_nothing") : challans.length === 0 ? missing("app_needs_challans") : found.length === 0 ? missing("app_no_payment_found") : figure(total(found.map((p) => p.payment!.amount)), "app"),
      onRecord: onRecord.length > 0 ? figure(total(onRecord.map((p) => p.challan.amount)), "ais") : listed[topic] ? figure(ZERO, "ais") : missing(topic === "tax.advance" ? "no_document" : "no_later_ais", "ais"),
      filed,
      computed,
      pairs: [
        ["onRecord", "app"],
        ["filed", "onRecord"],
        ["computed", "filed"],
      ],
      parts,
      reasons: (v) => [
        v.has("app") && { code: "payments_matched", days: PAYMENT_MATCH_DAYS },
        some(charges) && { code: "payment_with_charge", amount: charges },
        c.taxPaid !== null && found.length < challans.length && { code: "payment_not_found", count: challans.length - found.length, amount: total(challans.filter((p) => p.payment === null).map((p) => p.challan.amount)) },
        filed.amount !== null && filed.withUpdated !== undefined && { code: "paid_with_updated_return", amount: filed.withUpdated },
        yourFigure(v),
        thenDiffers(computed),
      ],
    });
  };
  // paid in the year by the statements, and in no challan on record
  const loose = c.unplaced.filter((p) => indianFy(p.date) === c.fy);
  const unplaced = rowOf({
    id: "taxPaidUnplaced",
    group: "paid",
    app: figure(total(loose.map((p) => p.amount)), "app"),
    onRecord: c.ais ? missing("not_stated") : missing("no_document", "ais"),
    filed: c.itr ? missing("not_stated") : missing("no_document", "itr"),
    computed: NOT_HERE(),
    pairs: [],
    parts: loose.map((p) => ({ id: "payment" as const, date: p.date, app: p.amount })),
    reasons: () => [{ code: "payments_unplaced", count: loose.length }],
  });
  return [row("advanceTax", "tax.advance"), row("selfAssessmentTax", "tax.selfAssessment"), row("otherTaxPaid", "tax.paid"), unplaced];
}

function refundRows(c: Ctx): (CompareRow | null)[] {
  const computed = computedCell(c, "refund");
  const onRecord = c.everyAis.flatMap((d) => aisRefunds(d)).filter((r) => r.fy === c.fy);
  const received = (c.taxPaid ?? []).filter((p) => p.what === "income_tax" && p.refund);
  // the app's refunds that are the year's: one on record by its amount and day; with none on record, the order's own amount soon after the order
  const used = new Set<string>();
  const mine: TaxPayment[] = [];
  const take = (amount: Dec, near: (p: TaxPayment) => boolean): void => {
    const hit = received.find((p) => !used.has(p.txnId) && p.amount.minus(amount).abs().lt(1) && near(p));
    if (!hit) return;
    used.add(hit.txnId);
    mine.push(hit);
  };
  for (const r of onRecord) if (r.date !== null) take(r.amount, (p) => Math.abs(daysBetween(r.date!, p.date)) <= REFUND_MATCH_DAYS);
  const ordered = c.intimation?.asOf ?? null;
  if (onRecord.length === 0 && computed.amount !== null && !computed.amount.isZero() && ordered !== null) take(computed.amount, (p) => p.date >= ordered && p.date <= addDays(ordered, REFUND_AFTER_ORDER_DAYS));

  const steps = intimationEntries(c.intimation, "tax.refund", "computed");
  const interest = intimationEntry(c.intimation, "interest.refund", "computed");
  const withInterest = computed.amount !== null && computed.like !== undefined ? computed.amount.minus(computed.like) : ZERO;
  const parts: ComparePart[] = [];
  // the order's own rows, where they are more than one figure: before interest, with it, less what was already paid out
  if (worth(withInterest)) {
    for (const e of steps) parts.push({ id: "orderRow", label: e.label, computed: e.amount });
    if (interest && !interest.amount.isZero()) parts.push({ id: "orderRow", label: interest.label, computed: interest.amount });
  }
  for (const r of onRecord) parts.push({ id: "refundOnRecord", ...(r.date ? { date: r.date } : {}), onRecord: r.amount });
  for (const m of mine) parts.push({ id: "refundReceived", date: m.date, app: m.amount });

  // a refund is paid after the return is processed: the next year's AIS lists it, or a later one
  const laterAis = c.everyAis.some((d) => d.fy === c.fy + 1);
  const refund = rowOf({
    id: "refund",
    group: "paid",
    app: mine.length > 0 ? figure(total(mine.map((m) => m.amount)), "app") : c.taxPaid === null ? missing("app_nothing") : missing("app_no_payment_found"),
    onRecord: onRecord.length > 0 ? figure(total(onRecord.map((r) => r.amount)), "ais") : laterAis ? missing("not_stated") : missing("no_later_ais", "ais"),
    filed: filedCell(c, "refund"),
    computed,
    pairs: [
      ["computed", "filed"],
      ["onRecord", "computed"],
    ],
    parts,
    reasons: (v) => [worth(withInterest) && { code: "refund_with_interest", amount: withInterest.abs() }, v.has("app") && { code: "refund_matched", days: onRecord.length > 0 ? REFUND_MATCH_DAYS : REFUND_AFTER_ORDER_DAYS }, thenDiffers(computed)],
  });
  return [refund, statedRow(c, "taxPayable", "paid")];
}

const onRecordOf = (kind: TaxDocKind, doc: ComparedDoc | null, earlier: number): DocOnRecord | null =>
  doc === null ? null : { kind, asOf: doc.asOf, form: doc.form ?? null, filing: doc.filing ?? null, filedOn: doc.filedOn ?? null, regime: doc.regime ?? null, earlier };

/** One financial year: which documents stand, the plain facts about them, and every row any source has. */
export function compareYear(fy: number, input: CompareInput): YearComparison {
  const standing = taxDocsInForce(input.docs);
  const of = (kind: TaxDocKind) => standing.find((g) => g.kind === kind && g.fy === fy) ?? null;
  const [ais, tis, itr, intimation] = [of("ais"), of("tis"), of("itr"), of("intimation")];
  const everyAis = standing.filter((g) => g.kind === "ais").map((g) => g.inForce);
  const everyItr = standing.filter((g) => g.kind === "itr").map((g) => g.inForce);
  const { placed, unplaced } = placePayments([...everyAis, ...everyItr], input.taxPaid ?? []);
  const computedOf = intimationAnswers(itr?.inForce ?? null, intimation?.inForce ?? null);
  const c: Ctx = {
    fy,
    income: input.income,
    year: input.year,
    ais: ais?.inForce ?? null,
    tis: tis?.inForce ?? null,
    itr: itr?.inForce ?? null,
    intimation: intimation?.inForce ?? null,
    everyAis,
    computedOf,
    taxPaid: input.taxPaid ?? null,
    placed,
    unplaced,
  };

  const facts: CompareFact[] = [];
  const filing = c.itr?.filing;
  if (filing === "revised" || filing === "updated" || filing === "belated") facts.push({ code: "return_filing", filing });
  if (c.itr && c.intimation && computedOf !== "same") facts.push({ code: computedOf === "earlier" ? "intimation_of_earlier_filing" : "intimation_of_later_filing", filedOn: c.intimation.filedOn ?? null, filing: c.intimation.filing ?? null });
  // the regime as filed; with no return on record, as the order says
  const regime = c.itr ? c.itr.regime : c.intimation?.regime;
  if (regime) facts.push({ code: "regime", regime });

  const rows = [...incomeRows(c), ...gainsRows(c), ...businessRows(c), ...computationRows(c), ...tdsRows(c), ...paidRows(c), ...refundRows(c)].filter((r): r is CompareRow => r !== null);
  const docs = { ais: onRecordOf("ais", c.ais, ais?.earlier.length ?? 0), tis: onRecordOf("tis", c.tis, tis?.earlier.length ?? 0), itr: onRecordOf("itr", c.itr, itr?.earlier.length ?? 0), intimation: onRecordOf("intimation", c.intimation, intimation?.earlier.length ?? 0) };
  return { fy, docs, any: Object.values(docs).some((d) => d !== null), computedOf, facts, rows };
}

/** The financial years to compare: every year the app has anything in and every year a document is about, ascending. */
export function comparedYears(input: { income: readonly { fy: number }[]; years: readonly { fy: number }[]; docs: readonly { fy: number }[] }): number[] {
  return [...new Set([...input.income, ...input.years, ...input.docs].map((y) => y.fy))].sort((x, y) => x - y);
}
