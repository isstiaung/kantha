// Which entry of a tax document is which figure of the comparison (compare.ts). A document states the same thing at several
// places (a return gives capital gains in Part B-TI and again in Schedule CG; an intimation gives the refund before interest,
// with it and net of adjustments), so a figure is ONE entry picked by a written rule, never a sum of totals:
//
//   a return       by its code, whole: codes are the same in every form, layout and year (itr.ts);
//   a TIS          by topic and basis: the one total of the category (the department's own de-duplicated figure);
//   an intimation  by topic and place: a total of the computation table (its row numbers change from year to year, so never
//                  by code), not one section's own total (`detail.section`: "Deduction u/s 10AA" beside the deductions of
//                  Chapter VI-A), the last such row unless the rule says the first; where the computation has no such
//                  row, the short table at the head of the order (the older orders' "Net Amount Payable / Refundable"),
//                  then the table an order on an updated return adds (its "Net Amount Payable");
//   an AIS         never as an income figure (its blocks count the same income twice, once from a bank's SFT report and once
//                  from its TDS statement): only the tax on the Active lines of Part B1, the challans and the refunds.
//
// Where a rule finds nothing the figure is absent, never zero. Pure: no DB, no DOM.

import { ZERO, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import { PART_B_TI } from "./itr";
import { fyOfLabel, type TaxDoc, type TaxDocEntry, type TaxTopic } from "./types";

type Doc = Pick<TaxDoc, "kind" | "entries">;

// -- one entry of a document -----------------------------------------------------------------------------------------------------

/** A return's figure: the entry with this code. Null for any other document, and where the return does not state it. */
export function itrEntry(doc: Doc | null, code: string): TaxDocEntry | null {
  if (!doc || doc.kind !== "itr") return null;
  return doc.entries.find((e) => e.code === code && e.basis === "filed") ?? null;
}

/** A TIS category's total on one basis. Null when the summary has no such category, or more than one the topic fits. */
export function tisEntry(doc: Doc | null, topic: TaxTopic, basis: "processed" | "accepted" = "processed"): TaxDocEntry | null {
  if (!doc || doc.kind !== "tis") return null;
  const found = doc.entries.filter((e) => e.topic === topic && e.level === "total" && e.basis === basis);
  return found.length === 1 ? found[0]! : null;
}

/** An intimation's own tables other than the computation carry their name before the row's number ("summary.06"). */
const OTHER_TABLE = /^[A-Za-z0-9]+\./;
/** Where a figure the computation does not print is looked for next: the short table at the head of an order, then an updated return's own table. */
const FALLBACK_TABLES = [/^summary\./, /^updated\./];

/** Every total of a topic in an intimation's computation, in the order printed; a section's own total is not among them. */
export function intimationEntries(doc: Doc | null, topic: TaxTopic, basis: "filed" | "computed"): TaxDocEntry[] {
  if (!doc || doc.kind !== "intimation") return [];
  const totals = doc.entries.filter((e) => e.topic === topic && e.level === "total" && e.basis === basis && e.detail?.section === undefined);
  const computation = totals.filter((e) => !OTHER_TABLE.test(e.code));
  if (computation.length > 0) return computation;
  for (const table of FALLBACK_TABLES) {
    const there = totals.filter((e) => table.test(e.code));
    if (there.length > 0) return there;
  }
  return [];
}

/** An intimation's figure: the last total of the topic in the computation (or the first, where the rule says so). */
export function intimationEntry(doc: Doc | null, topic: TaxTopic, basis: "filed" | "computed", which: "last" | "first" = "last"): TaxDocEntry | null {
  const all = intimationEntries(doc, topic, basis);
  return (which === "last" ? all.at(-1) : all[0]) ?? null;
}

// -- the figures a return and an intimation both give --------------------------------------------------------------------------

/** A figure a return states under one code and an intimation as a row of a topic. */
export interface StatedFigure {
  /** The return's code. */
  itr: string;
  /** The intimation's topic. */
  topic: TaxTopic;
}

/**
 * The figures of a return's computation that an intimation works out again, by the name the comparison gives each. A return's
 * code is Part B-TI's or Part B-TTI's own (never a schedule's copy of it); an intimation's row is the topic's total.
 */
export const STATED_FIGURES = {
  salary: { itr: "PartB-TI.Salaries", topic: "salary" },
  houseProperty: { itr: "PartB-TI.IncomeFromHP", topic: "houseProperty" },
  businessIncome: { itr: "PartB-TI.TotProfBusGain", topic: "business" },
  gainsTotal: { itr: "PartB-TI.TotalCapGains", topic: "gains.total" },
  otherSources: { itr: "PartB-TI.TotIncFromOS", topic: "otherSources" },
  grossTotalIncome: { itr: "PartB-TI.GrossTotalIncome", topic: "income.gross" },
  deductions: { itr: "PartB-TI.TotDeductUndSchVIA", topic: "deductions" },
  totalIncome: { itr: "PartB-TI.TotalIncome", topic: "income.total" },
  taxOnIncome: { itr: "PartB-TTI.TaxPayableOnTotInc", topic: "tax.onIncome" },
  rebate: { itr: "PartB-TTI.Rebate87A", topic: "tax.rebate" },
  surcharge: { itr: "PartB-TTI.TotalSurcharge", topic: "tax.surcharge" },
  cess: { itr: "PartB-TTI.EducationCess", topic: "tax.cess" },
  relief: { itr: "PartB-TTI.TotTaxRelief", topic: "tax.relief" },
  liability: { itr: "PartB-TTI.NetTaxLiability", topic: "tax.liability" },
  interestAndFees: { itr: "PartB-TTI.TotalIntrstPay", topic: "tax.interest" },
  tds: { itr: "PartB-TTI.TDS", topic: "tax.tds" },
  tcs: { itr: "PartB-TTI.TCS", topic: "tax.tcs" },
  advanceTax: { itr: "PartB-TTI.AdvanceTax", topic: "tax.advance" },
  selfAssessmentTax: { itr: "PartB-TTI.SelfAssessmentTax", topic: "tax.selfAssessment" },
  refund: { itr: "PartB-TTI.RefundDue", topic: "tax.refund" },
  taxPayable: { itr: "PartB-TTI.BalTaxPayable", topic: "tax.demand" },
} as const satisfies Record<string, StatedFigure>;
export type StatedFigureId = keyof typeof STATED_FIGURES;

/** The figures only a return gives, by its code. */
export const ITR_ONLY = {
  /** Interest under "income from other sources": what its kinds add up to. */
  interest: "ScheduleOS.InterestGross",
  dividends: "ScheduleOS.DividendGross",
  /** Capital gains by term as Part B-TI has them: after this year's losses are set off inside the head. */
  gainsShort: "PartB-TI.TotalShortTerm",
  gainsLong: "PartB-TI.TotalLongTerm",
  /** Capital gains by term as Schedule CG adds its blocks up: before any set-off, a loss as a negative figure. */
  gainsShortBeforeSetOff: "ScheduleCG.TotalSTCG",
  gainsLongBeforeSetOff: "ScheduleCG.TotalLTCG",
  /** Tax paid with an updated return, stated in the part of its own. */
  paidWithUpdatedReturn: "PartB-ATI.ScheduleIT1.Total",
} as const;

/**
 * Gains Part B-TI adds to the head's total beside the short-term and the long-term ones: its other rows under the head, those
 * the reader has no name for (`detail.head`) among them.
 */
export function itrGainsApart(doc: Doc | null): TaxDocEntry[] {
  if (!doc || doc.kind !== "itr") return [];
  const underHead = new Set(PART_B_TI.filter((s) => s.from[0]?.startsWith("CapGain.")).map((s) => s.code));
  return doc.entries.filter((e) => e.level === "total" && e.code.startsWith("PartB-TI.") && (underHead.has(e.code) || e.detail?.head === "CapGain") && !GAINS_BY_TERM.includes(e.topic));
}
const GAINS_BY_TERM: readonly TaxTopic[] = ["gains.shortTerm", "gains.longTerm", "gains.total"];

// -- interest, by its kind -------------------------------------------------------------------------------------------------------

export const INTEREST_TOPICS = ["interest.savings", "interest.deposit", "interest.securities", "interest.refund", "interest.other"] as const satisfies readonly TaxTopic[];
export type InterestTopic = (typeof INTEREST_TOPICS)[number];
const isInterestTopic = (t: TaxTopic): t is InterestTopic => (INTEREST_TOPICS as readonly TaxTopic[]).includes(t);

/** A sum of picked entries, each of another kind of the thing: the kinds, and what they come to. */
export interface KindsFigure {
  total: Dec;
  kinds: { topic: InterestTopic; amount: Dec }[];
}

/**
 * Interest on record: the TIS's categories of interest, one total each, added up (they are categories of their own, never the
 * same money twice). Null when the summary has no category of interest.
 */
export function tisInterest(doc: Doc | null, basis: "processed" | "accepted" = "processed"): KindsFigure | null {
  const kinds: KindsFigure["kinds"] = [];
  for (const topic of INTEREST_TOPICS) {
    const e = tisEntry(doc, topic, basis);
    if (e) kinds.push({ topic, amount: e.amount });
  }
  return kinds.length === 0 ? null : { total: kinds.reduce((acc, k) => acc.plus(k.amount), ZERO), kinds };
}

/**
 * Interest as filed: the return's "interest, gross" of Schedule OS, and the kinds it asks for (lines under it, several fields
 * to a kind). Null where the return states no interest: the forms without Schedule OS give the head's total only.
 */
export function itrInterest(doc: Doc | null): (KindsFigure & { entry: TaxDocEntry }) | null {
  const entry = itrEntry(doc, ITR_ONLY.interest);
  if (!entry || !doc) return null;
  const byTopic = new Map<InterestTopic, Dec>();
  for (const e of doc.entries) {
    if (e.basis !== "filed" || e.level !== "item" || !isInterestTopic(e.topic) || !/^ScheduleOS\.[A-Za-z0-9]+$/.test(e.code)) continue;
    byTopic.set(e.topic, (byTopic.get(e.topic) ?? ZERO).plus(e.amount));
  }
  return { entry, total: entry.amount, kinds: INTEREST_TOPICS.filter((t) => byTopic.has(t)).map((topic) => ({ topic, amount: byTopic.get(topic)! })) };
}

// -- business ----------------------------------------------------------------------------------------------------------------------

/**
 * Gross receipts a return states under the presumptive sections (44AD, 44ADA, 44AE): per section the one field that is the
 * section's whole gross figure ("GrsReceipt", "GrsTotalTrnOver"), never a part of it (what came through a bank). Null where
 * the return gives none.
 */
export function itrPresumptiveReceipts(doc: Doc | null): { total: Dec; sections: { section: string; amount: Dec; code: string }[] } | null {
  if (!doc || doc.kind !== "itr") return null;
  const sections: { section: string; amount: Dec; code: string }[] = [];
  for (const e of doc.entries) {
    const m = /^ScheduleBP\.PersumptiveInc(44[A-Z]*)\.(?:GrsReceipt|GrsTotalTrnOver)$/.exec(e.code);
    if (m && e.basis === "filed" && !sections.some((s) => s.code === e.code)) sections.push({ section: m[1]!, amount: e.amount, code: e.code });
  }
  return sections.length === 0 ? null : { total: sections.reduce((acc, s) => acc.plus(s.amount), ZERO), sections };
}

// -- who reported it ---------------------------------------------------------------------------------------------------------------

/** One line a document gives for who reported an amount: the name as the document prints it. */
export interface ReportedBy {
  party: string;
  /** The information code of the line ("SFT-016", "Section 194A"): a bank can report the same interest under two. */
  code: string;
  amount: Dec;
  /** Tax deducted with it, where the document says. */
  tax?: Dec;
}

const largestFirst = (x: ReportedBy, y: ReportedBy): number => y.amount.cmp(x.amount) || x.party.localeCompare(y.party) || x.code.localeCompare(y.code);

/**
 * Who reported a topic, from a TIS: its lines as processed by the department (a line dropped as a duplicate prints no
 * processed figure and is not listed), one line a reporter and code.
 */
export function tisReporters(doc: Doc | null, topics: readonly TaxTopic[]): ReportedBy[] {
  if (!doc || doc.kind !== "tis") return [];
  const out = new Map<string, ReportedBy>();
  for (const e of doc.entries) {
    if (e.level !== "item" || e.basis !== "processed" || !topics.includes(e.topic)) continue;
    const key = `${e.party ?? ""}\u0000${e.code}`;
    const line = out.get(key) ?? { party: e.party ?? "", code: e.code, amount: ZERO };
    line.amount = line.amount.plus(e.amount);
    out.set(key, line);
  }
  return [...out.values()].sort(largestFirst);
}

/**
 * Who reported a topic, from an AIS: its blocks, each as the statement totals it, with the tax on its Active lines. The same
 * income can be in two blocks (a bank's SFT report and its TDS statement), so these lines are listed and never added up.
 */
export function aisReporters(doc: Doc | null, topics: readonly TaxTopic[]): ReportedBy[] {
  if (!doc || doc.kind !== "ais") return [];
  const out: ReportedBy[] = [];
  let block: ReportedBy | null = null;
  for (const e of doc.entries) {
    if (e.level === "total") {
      block = topics.includes(e.topic) && e.basis === "reported" ? { party: e.party ?? "", code: e.code, amount: e.amount } : null;
      if (block) out.push(block);
    } else if (block && e.code === block.code && (e.party ?? "") === block.party && !e.inactive && e.tax !== undefined) {
      // a block's lines follow its total
      block.tax = (block.tax ?? ZERO).plus(e.tax);
    }
  }
  return out.sort(largestFirst);
}

// -- tax deducted or collected at source, on record ----------------------------------------------------------------------------

export const TDS_GROUPS = ["interest", "dividend", "business", "salary", "other"] as const;
export type TdsGroup = (typeof TDS_GROUPS)[number];
/** By the topic of an AIS line (the interest topics are interest), and by the section a return's row names. What is in neither is "other". */
export const TDS_GROUP_OF_TOPIC: ReadonlyMap<TaxTopic, TdsGroup> = new Map<TaxTopic, TdsGroup>([
  ["dividend", "dividend"],
  ["business", "business"],
  ["salary", "salary"],
]);
export const TDS_GROUP_OF_SECTION: ReadonlyMap<string, TdsGroup> = new Map<string, TdsGroup>([
  ["194A", "interest"],
  ["193", "interest"],
  ["194", "dividend"],
  ["194K", "dividend"],
  ["192", "salary"],
  ["192A", "salary"],
]);

/** What an AIS line's tax was deducted on, by the line's topic. */
export const tdsGroupOf = (topic: TaxTopic): TdsGroup => TDS_GROUP_OF_TOPIC.get(topic) ?? ((INTEREST_TOPICS as readonly TaxTopic[]).includes(topic) ? "interest" : "other");

/** A line of Part B1 whose tax was collected (TCS), not deducted: its information code says so. */
const isCollected = (e: TaxDocEntry): boolean => /^TCS\b/i.test(e.code);

export interface AisTax {
  /** Tax deducted at source on the Active lines of Part B1, in all and by what it was deducted on. */
  tds: Dec;
  byGroup: Record<TdsGroup, Dec>;
  /** Tax collected at source on the Active lines of Part B1. */
  tcs: Dec;
  /** How many lines carried tax. */
  lines: number;
}

/**
 * TDS and TCS on record: the tax on every Active line of an AIS's Part B1 (a line marked Inactive was replaced or is a
 * duplicate). Lines, never the blocks' totals: a block's amount is the income, not the tax.
 */
export function aisTax(doc: Doc | null): AisTax | null {
  if (!doc || doc.kind !== "ais") return null;
  const byGroup = Object.fromEntries(TDS_GROUPS.map((g) => [g, ZERO])) as Record<TdsGroup, Dec>;
  let tds = ZERO;
  let tcs = ZERO;
  let lines = 0;
  for (const e of doc.entries) {
    if (e.level !== "item" || e.basis !== "reported" || e.inactive || e.tax === undefined || e.detail?.part !== "B1") continue;
    lines++;
    if (isCollected(e)) tcs = tcs.plus(e.tax);
    else {
      tds = tds.plus(e.tax);
      const group = tdsGroupOf(e.topic);
      byGroup[group] = byGroup[group].plus(e.tax);
    }
  }
  return { tds, byGroup, tcs, lines };
}

/** The same grouping for a return's TDS rows, where a row names its section: 194A and 193 are interest, 194 and 194K dividends. */
export function tdsGroupOfSection(section: string | undefined, head: string | undefined): TdsGroup {
  // the utility writes a section without its first digit ("94A" for 194A) and a sub-clause after a hyphen ("94J-B")
  const s = (section ?? "").toUpperCase().replace(/^1?(?=9\d)/, "1").replace(/-.*$/, "");
  const named = TDS_GROUP_OF_SECTION.get(s);
  if (named !== undefined) return named;
  if (/^194[CHJMOQR]/.test(s)) return "business";
  if (s === "") {
    // a row that names no section: the head of income its income is offered under
    if (head === "BP") return "business";
    if (head === "SA" || head === "S") return "salary";
  }
  return "other";
}

/**
 * A return's TDS as claimed, by what it was deducted on: the rows of its TDS tables (never their totals). Null where it has
 * no row. `unsplit` is the tax of the rows that name neither a section nor a head that settles it: with any of it, what was
 * on interest and what on dividends is not known from the return.
 */
export function itrTdsByGroup(doc: Doc | null): { byGroup: Record<TdsGroup, Dec>; unsplit: Dec } | null {
  if (!doc || doc.kind !== "itr") return null;
  const byGroup = Object.fromEntries(TDS_GROUPS.map((g) => [g, ZERO])) as Record<TdsGroup, Dec>;
  let rows = 0;
  let unsplit = ZERO;
  for (const e of doc.entries) {
    if (e.topic !== "tax.tds" || e.level !== "item" || e.basis !== "filed") continue;
    const claimed = e.detail?.claimed;
    const amount = claimed !== undefined ? claimed : e.tax?.toFixed();
    if (amount === undefined) continue;
    rows++;
    const group = /^ScheduleTDS1\./.test(e.code) ? "salary" : tdsGroupOfSection(e.detail?.section, e.detail?.head);
    byGroup[group] = byGroup[group].plus(amount);
    if (group === "other" && !e.detail?.section) unsplit = unsplit.plus(amount);
  }
  return rows === 0 ? null : { byGroup, unsplit };
}

// -- tax payments and refunds ----------------------------------------------------------------------------------------------------

export type PaymentTopic = "tax.advance" | "tax.selfAssessment" | "tax.paid";
const PAYMENT_TOPICS: readonly TaxTopic[] = ["tax.advance", "tax.selfAssessment", "tax.paid"];

/** One tax payment a document lists: a challan of an AIS, a row of a return's tax payments. */
export interface Challan {
  /** The financial year it was paid FOR. */
  fy: number;
  date: IsoDate | null;
  amount: Dec;
  topic: PaymentTopic;
  /** The kind of payment as the document prints it (an AIS's minor head); "" for a return's row. */
  label: string;
  from: "ais" | "itr";
}

/**
 * The challans an AIS lists, each under the financial year it was paid for. An AIS lists a challan in the year it was
 * DEPOSITED and prints beside it the year it was for: self-assessment tax for a year is in the next year's statement. So a
 * year's challans are taken from every AIS on record. A challan is known by its topic, which the reader gives from its minor
 * head alone (ais.ts): no other line of an AIS has one of these three topics.
 */
export function aisChallans(doc: Doc | null): Challan[] {
  if (!doc || doc.kind !== "ais") return [];
  const out: Challan[] = [];
  for (const e of doc.entries) {
    if (e.level !== "item" || e.basis !== "reported" || e.inactive || !PAYMENT_TOPICS.includes(e.topic)) continue;
    const fy = fyOfLabel(e.detail?.financialYear ?? "");
    if (fy === null) continue;
    out.push({ fy, date: e.date ?? null, amount: e.amount, topic: e.topic as PaymentTopic, label: e.detail?.minorHead ?? e.label, from: "ais" });
  }
  return out;
}

/** The tax payments a return lists for its own year (Schedule IT's rows, and what was paid with an updated return). */
export function itrChallans(doc: (Doc & Pick<TaxDoc, "fy">) | null): Challan[] {
  if (!doc || doc.kind !== "itr") return [];
  const out: Challan[] = [];
  for (const e of doc.entries) {
    if (e.level !== "item" || e.basis !== "filed" || !PAYMENT_TOPICS.includes(e.topic) || !/^(?:ScheduleIT|PartB-ATI\.ScheduleIT1)\.TaxPayment$/.test(e.code)) continue;
    out.push({ fy: doc.fy, date: e.date ?? null, amount: e.amount, topic: e.topic as PaymentTopic, label: "", from: "itr" });
  }
  return out;
}

/** A refund an AIS lists (Part B4), under the financial year it was for. */
export interface RefundOnRecord {
  fy: number;
  date: IsoDate | null;
  amount: Dec;
}

export function aisRefunds(doc: Doc | null): RefundOnRecord[] {
  if (!doc || doc.kind !== "ais") return [];
  const out: RefundOnRecord[] = [];
  for (const e of doc.entries) {
    if (e.level !== "item" || e.basis !== "reported" || e.inactive || e.topic !== "tax.refund") continue;
    const fy = fyOfLabel(e.detail?.financialYear ?? "");
    if (fy !== null) out.push({ fy, date: e.date ?? null, amount: e.amount });
  }
  return out;
}
