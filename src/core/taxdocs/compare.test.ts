// The comparison's own rules, on documents built here entry by entry (so each figure is known) and, at the end, on the
// readers' synthetic fixtures. What a reader gives for each code and topic is pinned in figures.test.ts.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import { TDS_KINDS, type TaxPayment, type TdsKind } from "@/core/tax/income";
import { COMPARE_REASONS, MISSING_WHYS, compareYear, comparedYears, intimationAnswers, placePayments, type CompareCell, type CompareRow, type CompareRowId, type ComparedDoc, type ComparedGains, type ComparedIncome, type YearComparison } from "./compare";
import { taxDocReaderFor } from "./registry";
import type { TaxBasis, TaxDoc, TaxDocEntry, TaxDocKind, TaxTopic } from "./types";

// -- documents, built ------------------------------------------------------------------------------------------------------------

type More = Partial<Omit<TaxDocEntry, "topic" | "code" | "amount" | "detail">> & { detail?: Record<string, string> };
const entry = (basis: TaxBasis, topic: TaxTopic, code: string, amount: number | string, more: More = {}): TaxDocEntry => ({ topic, code, label: code, amount: D(amount), basis, level: "total", ...more });
/** A return's figure. */
const filed = (topic: TaxTopic, code: string, amount: number | string, more: More = {}) => entry("filed", topic, code, amount, more);
/** An order's row: as provided by the taxpayer, then as computed. */
const ordered = (topic: TaxTopic, code: string, was: number, is: number, more: More = {}) => [entry("filed", topic, code, was, more), entry("computed", topic, code, is, more)];
/** A TIS category: processed, then accepted. */
const category = (topic: TaxTopic, name: string, processed: number, accepted = processed) => [entry("processed", topic, name, processed), entry("accepted", topic, name, accepted)];
/** A line of an AIS's Part B1. */
const b1 = (topic: TaxTopic, code: string, party: string, amount: number, tax: number, more: More = {}) => entry("reported", topic, code, amount, { level: "item", party, tax: D(tax), detail: { part: "B1" }, ...more });
const challan = (topic: "tax.advance" | "tax.selfAssessment" | "tax.paid", forFy: string, date: string, amount: number, minorHead = "Advance Tax") => entry("reported", topic, "B3", amount, { level: "item", date, label: minorHead, detail: { part: "B3", financialYear: forFy, minorHead } });
const refundPaid = (forFy: string, date: string, amount: number) => entry("reported", "tax.refund", "B4", amount, { level: "item", date, detail: { part: "B4", financialYear: forFy } });

let made = 0;
const doc = (kind: TaxDocKind, fy: number, entries: TaxDocEntry[], more: Partial<TaxDoc> = {}): ComparedDoc => ({ kind, fy, asOf: `${fy + 1}-07-20`, entries, warnings: [], id: `d${String(++made).padStart(3, "0")}`, ...more });

// -- the app's figures, built ----------------------------------------------------------------------------------------------------

function income(over: { interest?: number; byYearEarned?: number; unpaid?: { count: number; putIn: number }; atMaturity?: number; asReceived?: number; retirement?: number; foreignInterest?: number; indian?: number; foreign?: number; tds?: Partial<Record<TdsKind, number>> } = {}): ComparedIncome {
  const byKind = Object.fromEntries(TDS_KINDS.map((k) => [k, D(over.tds?.[k] ?? 0)])) as Record<TdsKind, Dec>;
  const payer = { kind: "account" as const, instrumentId: null, instrumentKey: null, accountId: "bank", amount: D(over.interest ?? 0), tds: byKind.interest, asReceived: ZERO, atMaturity: ZERO };
  return {
    interest: { total: D(over.interest ?? 0), payers: over.interest ? [payer as ComparedIncome["interest"]["payers"][number]] : [], asReceived: D(over.asReceived ?? 0), atMaturity: D(over.atMaturity ?? 0), foreign: D(over.foreignInterest ?? 0), retirement: D(over.retirement ?? 0), byYearEarned: D(over.byYearEarned ?? over.interest ?? 0), depositsUnpaid: { count: over.unpaid?.count ?? 0, putIn: D(over.unpaid?.putIn ?? 0) } },
    dividends: { periods: [], indian: D(over.indian ?? 0), foreign: D(over.foreign ?? 0), foreignTaxWithheld: ZERO, exemptBefore2020: ZERO },
    tds: { total: Object.values(byKind).reduce((a, b) => a.plus(b), ZERO), byKind, byPayer: byKind.interest.isZero() ? [] : [{ kind: "interest", accountId: "bank", instrumentId: null, amount: byKind.interest }], unvalued: 0 },
  };
}
const NO_GAINS: ComparedGains = { buckets: [], setOff: [], exempt: ZERO, unsureLines: 0, needs: [], lines: [] };
const paid = (txnId: string, date: string, amount: number, more: Partial<TaxPayment> = {}): TaxPayment => ({ txnId, date, fy: 0, accountId: "bank", amount: D(amount), what: "income_tax", refund: false, ...more });

// -- reading a comparison ----------------------------------------------------------------------------------------------------------

const row = (y: YearComparison, id: CompareRowId): CompareRow => {
  const found = y.rows.find((r) => r.id === id);
  if (!found) throw new Error(`no row ${id}; rows: ${y.rows.map((r) => r.id).join(", ")}`);
  return found;
};
const has = (y: YearComparison, id: CompareRowId): boolean => y.rows.some((r) => r.id === id);
const n = (d: Dec | undefined | null): string | null => (d === undefined || d === null ? null : d.toFixed());
const cell = (c: CompareCell): string => (c.amount === null ? `none: ${c.why}${c.wants ? ` (${c.wants})` : ""}` : c.amount.toFixed());
/** A row's four columns. */
const cells = (r: CompareRow) => [cell(r.app), cell(r.onRecord), cell(r.filed), cell(r.computed)];
const diffs = (r: CompareRow) => r.differences.map((d) => `${d.of} - ${d.from} = ${d.amount.toFixed()}${d.rounding ? " (rounding)" : ""}`);
const reasons = (r: CompareRow) => r.reasons.map((x) => `${x.code}${x.amount ? " " + x.amount.toFixed() : ""}${x.count !== undefined ? " x" + x.count : ""}`);
const parts = (r: CompareRow) => r.parts.map((p) => `${p.id}${p.section ? " " + p.section : ""}${p.date ? " " + p.date : ""}: ${(["app", "onRecord", "filed", "computed"] as const).filter((c) => p[c] !== undefined).map((c) => `${c} ${p[c]!.toFixed()}`).join(", ")}`);

const FY = 2024;

describe("which filing an intimation answers", () => {
  it("is the return on record's when the days agree, or both are the year's first filing", () => {
    expect(intimationAnswers({ asOf: "2025-07-20", filing: "revised" }, { filedOn: "2025-07-20", filing: "revised" })).toBe("same");
    // a return's own day (verified) and the order's (filed) may differ by a day for the one first filing
    expect(intimationAnswers({ asOf: "2025-07-21", filing: "original" }, { filedOn: "2025-07-20", filing: "original" })).toBe("same");
    expect(intimationAnswers({ asOf: "2025-12-02", filing: "belated" }, { filedOn: "2025-12-01", filing: "original" })).toBe("same");
    expect(intimationAnswers(null, { filedOn: "2025-07-20", filing: "original" })).toBe("same");
  });

  it("is an earlier filing's when the return was since revised or updated, and a later one's the other way round", () => {
    expect(intimationAnswers({ asOf: "2025-12-16", filing: "revised" }, { filedOn: "2025-07-20", filing: "original" })).toBe("earlier");
    expect(intimationAnswers({ asOf: "2025-12-16", filing: "revised" }, { filedOn: "2025-10-02", filing: "revised" })).toBe("earlier");
    expect(intimationAnswers({ asOf: "2025-07-20", filing: "original" }, { filedOn: "2026-01-05", filing: "updated" })).toBe("later");
    // no day to go by: the kind of filing orders them
    expect(intimationAnswers({ asOf: null, filing: "updated" }, { filing: "original" })).toBe("earlier");
    expect(intimationAnswers({ asOf: null, filing: "original" }, { filing: "revised" })).toBe("later");
    expect(intimationAnswers({ asOf: null, filing: "revised" }, { filing: "revised" })).toBe("same");
  });
});

describe("the years compared", () => {
  it("are the app's years and the documents' years together", () => {
    expect(comparedYears({ income: [{ fy: 2023 }, { fy: 2024 }], years: [{ fy: 2024 }], docs: [{ fy: 2019 }, { fy: 2024 }, { fy: 2019 }] })).toEqual([2019, 2023, 2024]);
  });
});

describe("a year with no document on record", () => {
  const y = compareYear(FY, { income: income({ interest: 1200, indian: 300, tds: { interest: 120 } }), year: NO_GAINS, docs: [] });

  it("says so, with no fact about it", () => {
    expect([y.any, y.docs, y.facts, y.computedOf]).toEqual([false, { ais: null, tis: null, itr: null, intimation: null }, [], "same"]);
  });

  it("keeps a row the app has a figure for and names the document that would give each other column", () => {
    expect(cells(row(y, "interest"))).toEqual(["1200", "none: no_document (tis)", "none: no_document (itr)", "none: not_given_here"]);
    expect(cells(row(y, "tds"))).toEqual(["120", "none: no_document (ais)", "none: no_document (itr)", "none: no_document (intimation)"]);
    expect(row(y, "interest").differences).toEqual([]);
  });

  it("leaves out a row no source has, and one where every source says nil", () => {
    expect(y.rows.map((r) => r.id)).toEqual(["interest", "dividends", "tds", "tdsInterest"]);
  });
});

describe("interest", () => {
  const tis = doc("tis", FY, [
    ...category("interest.savings", "Interest from savings bank", 300),
    ...category("interest.deposit", "Interest from deposit", 500, 450),
    entry("reported", "interest.deposit", "SFT-016", 520, { level: "item", party: "EXAMPLE BANK LIMITED" }),
    entry("processed", "interest.deposit", "SFT-016", 500, { level: "item", party: "EXAMPLE BANK LIMITED" }),
    entry("processed", "interest.savings", "SFT-016", 300, { level: "item", party: "SAMPLE BANK" }),
  ]);
  const itr = doc("itr", FY, [
    filed("otherSources", "ScheduleOS.InterestGross", 800, { level: "item" }),
    filed("interest.savings", "ScheduleOS.IntrstFrmSavingBank", 300, { level: "item" }),
    filed("interest.deposit", "ScheduleOS.IntrstFrmTermDeposit", 500, { level: "item" }),
  ]);
  const y = compareYear(FY, { income: income({ interest: 1000, atMaturity: 400, retirement: 50, foreignInterest: 4 }), year: null, docs: [tis, itr] });
  const r = row(y, "interest");

  it("sets the app's total beside the TIS's categories added up and the return's own figure", () => {
    expect(cells(r)).toEqual(["1000", "800", "800", "none: not_given_here"]);
    expect(n(r.onRecord.amount === null ? null : r.onRecord.accepted)).toBe("750");
    expect(r.filed.amount !== null && r.filed.code).toBe("ScheduleOS.InterestGross");
    expect(diffs(r)).toEqual(["onRecord - app = -200", "filed - app = -200", "filed - onRecord = 0 (rounding)"]);
  });

  it("where deposits' interest crosses a year, gives the whole figure again by the year it was earned, and counts the deposits that have paid nothing for the year", () => {
    const moved = row(compareYear(FY, { income: income({ interest: 1000, byYearEarned: 780, unpaid: { count: 2, putIn: 50000 } }), year: null, docs: [tis, itr] }), "interest");
    expect(parts(moved).filter((p) => p.startsWith("byYearEarned"))).toEqual(["byYearEarned: app 780, onRecord 800, filed 800"]);
    expect(reasons(moved)).toContain("interest_deposits_unpaid 50000 x2");
    // nothing crosses a year and every deposit has paid: neither is said
    expect(parts(r).some((p) => p.startsWith("byYearEarned"))).toBe(false);
    expect(reasons(r).some((x) => x.startsWith("interest_deposits_unpaid"))).toBe(false);
  });

  it("says why the app's figure may rightly differ, and nothing that does not apply", () => {
    // the app has more: accounts not imported explain nothing here; ₹4 abroad explains nothing either
    expect(reasons(r)).toEqual(["interest_day_counted", "interest_at_maturity 400", "interest_retirement_apart 50"]);
  });

  it("breaks it down by kind, and lists who reported it beside the app's own payers without matching a name", () => {
    expect(parts(r)).toEqual(["interest.savings: onRecord 300, filed 300", "interest.deposit: onRecord 500, filed 500"]);
    expect(r.reporters?.from).toBe("tis");
    expect(r.reporters?.lines.map((l) => [l.party, l.code, l.amount.toFixed()])).toEqual([["EXAMPLE BANK LIMITED", "SFT-016", "500"], ["SAMPLE BANK", "SFT-016", "300"]]);
    expect(r.appPayers.map((p) => [p.accountId, p.instrumentId, p.amount.toFixed()])).toEqual([["bank", null, "1000"]]);
  });

  it("gives no reason when the figures agree, and points at accounts not imported when the documents have more", () => {
    expect(reasons(row(compareYear(FY, { income: income({ interest: 800, atMaturity: 400 }), year: null, docs: [tis, itr] }), "interest"))).toEqual([]);
    expect(reasons(row(compareYear(FY, { income: income({ interest: 500 }), year: null, docs: [tis, itr] }), "interest"))).toEqual(["interest_day_counted", "only_imported_accounts"]);
  });

  it("is absent as filed for a return that states no interest, never nil", () => {
    const flat = doc("itr", FY, [filed("otherSources", "PartB-TI.TotIncFromOS", 800)]);
    expect(cells(row(compareYear(FY, { income: income({ interest: 1000 }), year: null, docs: [flat] }), "interest"))).toEqual(["1000", "none: no_document (tis)", "none: not_stated", "none: not_given_here"]);
  });

  it("lists an AIS's blocks for who reported it when there is no TIS, never as a figure", () => {
    const ais = doc("ais", FY, [entry("reported", "interest.deposit", "SFT-016(TD)", 500, { party: "EXAMPLE BANK LIMITED" }), entry("reported", "interest.deposit", "TDS-194A", 500, { party: "EXAMPLE BANK LIMITED" })]);
    const only = row(compareYear(FY, { income: income({ interest: 500 }), year: null, docs: [ais] }), "interest");
    expect(cell(only.onRecord)).toBe("none: no_document (tis)");
    expect([only.reporters?.from, only.reporters?.lines.length]).toEqual(["ais", 2]);
  });
});

describe("dividends", () => {
  it("counts those from India and from abroad, each shown, against the TIS and the return", () => {
    const tis = doc("tis", FY, category("dividend", "Dividend", 120));
    const itr = doc("itr", FY, [filed("dividend", "ScheduleOS.DividendGross", 160)]);
    const r = row(compareYear(FY, { income: income({ indian: 100, foreign: 40 }), year: null, docs: [tis, itr] }), "dividends");
    expect(cells(r)).toEqual(["140", "120", "160", "none: not_given_here"]);
    expect(parts(r)).toEqual(["indian: app 100", "foreign: app 40"]);
    expect(diffs(r)).toEqual(["onRecord - app = -20", "filed - app = 20", "filed - onRecord = 40"]);
    expect(reasons(r)).toEqual(["dividends_day_counted", "dividends_foreign_not_on_record 40", "dividends_fund_option", "only_imported_accounts", "filed_is_your_figure"]);
  });
});

describe("the sale value of shares and funds", () => {
  const line = (taxClass: ComparedGains["lines"][number]["taxClass"], consideration: number, event: ComparedGains["lines"][number]["event"] = "sale") => ({ taxClass, consideration: D(consideration), event });
  const year: ComparedGains = { ...NO_GAINS, lines: [line("listed_equity", 1000), line("equity_fund", 250.5), line("foreign_share", 200), line("physical_gold", 90), line("listed_bond", 300, "maturity")] };

  it("is what the year's sales in India brought in before charges, beside what was reported, and never an error", () => {
    const r = row(compareYear(FY, { income: null, year, docs: [doc("tis", FY, category("gains.sale", "Sale of securities and units of mutual fund", 900))] }), "saleValue");
    expect(cells(r)).toEqual(["1250.5", "900", "none: not_given_here", "none: not_given_here"]);
    expect(diffs(r)).toEqual(["onRecord - app = -350.5"]);
    expect(reasons(r)).toEqual(["sale_value_what_app_counts", "sale_value_as_reported"]);
  });
});

describe("capital gains", () => {
  const bucket = (term: "short" | "long", charge: ComparedGains["buckets"][number]["charge"], net: number, setOffCurrent = 0) => ({ term, charge, net: D(net), setOffCurrent: D(setOffCurrent), taxable: D(charge === "exempt" ? 0 : Math.max(net - setOffCurrent, 0)) });
  const year: ComparedGains = { ...NO_GAINS, buckets: [bucket("short", "111A", 500, 100), bucket("long", "112A", 300), bucket("long", "112", -100), bucket("long", "exempt", 70)], setOff: [{ from: "current" }], unsureLines: 2 };
  const itr = (short: number, long: number, all: number) =>
    doc("itr", FY, [filed("gains.total", "PartB-TI.TotalShortTerm", short), filed("gains.total", "PartB-TI.TotalLongTerm", long), filed("gains.total", "PartB-TI.TotalCapGains", all), filed("other", "PartB-TI.SampleRow", 50, { detail: { head: "CapGain" } }), filed("gains.total", "ScheduleCG.TotalSTCG", 500), filed("gains.total", "ScheduleCG.TotalLTCG", 200)]);
  const order = doc("intimation", FY, ordered("gains.total", "04", 750, 750), { filedOn: "2025-07-20", filing: "original" });

  it("takes the app's figure by term after this year's set-off, as Part B-TI states it, with the figure before set-off as a part", () => {
    const y = compareYear(FY, { income: null, year, docs: [itr(400, 300, 750), order] });
    expect(cells(row(y, "gainsShort"))).toEqual(["400", "none: not_given_here", "400", "none: not_given_here"]);
    expect(cells(row(y, "gainsLong"))).toEqual(["300", "none: not_given_here", "300", "none: not_given_here"]);
    expect(parts(row(y, "gainsShort"))).toEqual(["beforeSetOff: app 500, filed 500"]);
    expect(parts(row(y, "gainsLong"))).toEqual(["beforeSetOff: app 200, filed 200"]);
    // the return's total has a row the app has no name for: said as a part; the order gives only the total
    expect(cells(row(y, "gainsTotal"))).toEqual(["700", "none: not_given_here", "750", "750"]);
    expect(diffs(row(y, "gainsTotal"))).toEqual(["filed - app = 50", "computed - filed = 0 (rounding)"]);
    expect(parts(row(y, "gainsTotal"))).toEqual(["otherGains: app 0, filed 50"]);
    expect(reasons(row(y, "gainsShort"))).toEqual(["gains_what_app_counts"]);
  });

  it("has no part of other gains when there are none, however the two terms' figures round", () => {
    for (const a of [100, 212.35, 1499.95, 7])
      for (const b of [80, 11.8, 333.33, 1]) {
        const both = [bucket("short", "111A", 0), bucket("long", "112A", 0)].map((x, i) => ({ ...x, net: i ? D(a).times(1e6).div(7) : D(b).div(3) }));
        const y = compareYear(FY, { income: null, year: { ...year, buckets: both }, docs: [doc("itr", FY, [filed("gains.total", "PartB-TI.TotalCapGains", 500)])] });
        expect(parts(row(y, "gainsTotal")), `${a}, ${b}`).toEqual([]);
      }
  });

  it("says what may explain a difference from the return", () => {
    const y = compareYear(FY, { income: null, year, docs: [itr(450, 280, 780)] });
    expect(diffs(row(y, "gainsShort"))).toEqual(["filed - app = 50"]);
    expect(reasons(row(y, "gainsShort"))).toEqual(["gains_what_app_counts", "gains_set_off_choice", "gains_charges_in_cost", "gains_not_sure x2", "only_imported_accounts"]);
    expect(reasons(row(y, "gainsLong"))).toEqual(["gains_what_app_counts", "gains_set_off_choice", "gains_charges_in_cost", "gains_not_sure x2"]);
  });
});

describe("business receipts and income", () => {
  it("has no figure of the app's and says the app does not work it out", () => {
    const tis = doc("tis", FY, [...category("business", "Business receipts", 1000), entry("processed", "business", "Section 194J", 1000, { level: "item", party: "EXAMPLE VENTURES PRIVATE LIMITED" })]);
    const itr = doc("itr", FY, [filed("business", "ScheduleBP.PersumptiveInc44ADA.GrsReceipt", 1200, { level: "item", detail: { section: "44ADA" } }), filed("business", "ScheduleBP.PersumptiveInc44ADA.GrsTrnOverBank44ADA", 1200, { level: "item", detail: { section: "44ADA" } }), filed("business", "PartB-TI.TotProfBusGain", 600)]);
    const order = doc("intimation", FY, ordered("business", "03", 600, 600), { filedOn: "2025-07-20", filing: "original" });
    const y = compareYear(FY, { income: income(), year: null, docs: [tis, itr, order] });
    expect(cells(row(y, "businessReceipts"))).toEqual(["none: app_not_worked_out", "1000", "1200", "none: not_given_here"]);
    expect(diffs(row(y, "businessReceipts"))).toEqual(["filed - onRecord = 200"]);
    expect(reasons(row(y, "businessReceipts"))).toEqual(["business_receipts_reported"]);
    expect(row(y, "businessReceipts").reporters?.lines.map((l) => l.party)).toEqual(["EXAMPLE VENTURES PRIVATE LIMITED"]);
    expect(cells(row(y, "businessIncome"))).toEqual(["none: app_not_worked_out", "none: not_given_here", "600", "600"]);
  });
});

describe("the return's computation beside the order's", () => {
  const itr = doc("itr", FY, [filed("income.total", "PartB-TI.TotalIncome", 500000), filed("tax.liability", "PartB-TTI.NetTaxLiability", 1000), filed("tax.interest", "PartB-TTI.TotalIntrstPay", 300), filed("tax.interest", "PartB-TTI.IntrstPayUs234B", 200, { level: "item", detail: { section: "234B" } }), filed("tax.interest", "PartB-TTI.IntrstPayUs234C", 100, { level: "item", detail: { section: "234C" } }), filed("tax.cess", "PartB-TTI.EducationCess", 0)]);
  const order = doc(
    "intimation",
    FY,
    [
      ...ordered("income.total", "15", 500000, 500004),
      ...ordered("income.total", "summary.01", 1, 2),
      ...ordered("tax.liability", "27", 1000, 1250),
      ...ordered("tax.interest", "28(e)", 300, 360),
      ...ordered("tax.interest", "28(b)", 200, 260, { level: "item", detail: { section: "234B" } }),
      ...ordered("tax.interest", "28(c)", 100, 100, { level: "item", detail: { section: "234C" } }),
      ...ordered("tax.cess", "22(h)", 0, 0),
      ...ordered("deductions", "13(c)", 0, 0),
      ...ordered("deductions", "14", 9, 9, { detail: { section: "10AA" } }),
    ],
    { filedOn: "2025-07-20", filing: "original", form: "143(1)" },
  );
  const y = compareYear(FY, { income: null, year: null, docs: [itr, order] });

  it("does not mark what is only the department's rounding", () => {
    expect(cells(row(y, "totalIncome"))).toEqual(["none: app_not_worked_out", "none: not_given_here", "500000", "500004"]);
    expect(diffs(row(y, "totalIncome"))).toEqual(["computed - filed = 4 (rounding)"]);
  });

  it("gives a real difference with its amount, and the sections it is made of", () => {
    expect(diffs(row(y, "liability"))).toEqual(["computed - filed = 250"]);
    expect(diffs(row(y, "interestAndFees"))).toEqual(["computed - filed = 60"]);
    expect(parts(row(y, "interestAndFees"))).toEqual(["section 234B: filed 200, computed 260", "section 234C: filed 100, computed 100"]);
  });

  it("leaves out a row both say nil for, and never takes one section's own total for the head's", () => {
    expect(has(y, "cess")).toBe(false);
    expect(has(y, "deductions")).toBe(false);
  });

  it("gives as filed from the order's own column when no return is on record", () => {
    const alone = compareYear(FY, { income: null, year: null, docs: [order] });
    const r = row(alone, "liability");
    expect(cells(r)).toEqual(["none: app_not_worked_out", "none: not_given_here", "1000", "1250"]);
    expect(r.filed.amount !== null && r.filed.source).toBe("intimation");
  });
});

describe("TDS", () => {
  const ais = doc("ais", FY, [
    entry("reported", "interest.deposit", "TDS-194A", 500, { party: "EXAMPLE BANK LIMITED", detail: { part: "B1" } }),
    b1("interest.deposit", "TDS-194A", "EXAMPLE BANK LIMITED", 500, 50),
    b1("interest.deposit", "TDS-194A", "EXAMPLE BANK LIMITED", 200, 20, { inactive: true }),
    b1("business", "TDS-194J", "EXAMPLE VENTURES PRIVATE LIMITED", 5000, 500),
    b1("remittance", "TCS-206CQ", "EXAMPLE BANK LIMITED", 1400, 70),
    entry("reported", "gains.sale", "SFT-17", 900, { level: "item", party: "EXAMPLE DEPOSITORY", detail: { part: "B2" } }),
  ]);
  const itr = doc("itr", FY, [
    filed("tax.tds", "PartB-TTI.TDS", 550),
    filed("tax.tcs", "PartB-TTI.TCS", 70),
    filed("tax.tds", "ScheduleTDS2.TDSOthThanSalaryDtls", 500, { level: "item", tax: D(50), detail: { claimed: "50", head: "OS", section: "94A" } }),
    filed("tax.tds", "ScheduleTDS2.TDSOthThanSalaryDtls", 5000, { level: "item", tax: D(500), detail: { claimed: "500", head: "BP", section: "94J" } }),
  ]);
  const order = doc("intimation", FY, [...ordered("tax.tds", "30(b)", 550, 550), ...ordered("tax.tcs", "30(c)", 70, 70)], { filedOn: "2025-07-20", filing: "original" });
  const y = compareYear(FY, { income: income({ interest: 500, tds: { interest: 30 } }), year: null, docs: [ais, itr, order] });

  it("adds up the tax on the Active lines of Part B1, TCS apart, and never differences the whole against the app", () => {
    const r = row(y, "tds");
    expect(cells(r)).toEqual(["30", "550", "550", "550"]);
    expect(diffs(r)).toEqual(["filed - onRecord = 0 (rounding)", "computed - filed = 0 (rounding)"]);
    // what no statement of an account prints is said to be outside what the app can see
    expect(reasons(r)).toEqual(["tds_app_sees_statements", "tds_outside_app"]);
    expect(parts(r)).toEqual(["tds.business: onRecord 500, filed 500"]);
    expect(cells(row(y, "tcs"))).toEqual(["none: app_not_worked_out", "70", "70", "70"]);
  });

  it("compares like with like: the app's TDS on interest with the AIS's and the return's", () => {
    const r = row(y, "tdsInterest");
    expect(cells(r)).toEqual(["30", "50", "50", "none: not_given_here"]);
    expect(diffs(r)).toEqual(["onRecord - app = 20", "filed - onRecord = 0 (rounding)"]);
    expect(reasons(r)).toEqual(["tds_when_counted", "only_imported_accounts"]);
    expect(r.reporters?.lines.map((l) => [l.party, l.code, n(l.tax)])).toEqual([["EXAMPLE BANK LIMITED", "TDS-194A", "50"]]);
    expect(r.appPayers.map((p) => p.amount.toFixed())).toEqual(["30"]);
    expect(has(y, "tdsDividends")).toBe(false);
  });

  it("gives no like-for-like figure as filed when the return's rows do not say what each was deducted on", () => {
    const unnamed = doc("itr", FY, [filed("tax.tds", "PartB-TTI.TDS", 550), filed("tax.tds", "ScheduleTDS2.TDSOthThanSalaryDtls", 500, { level: "item", tax: D(50), detail: { claimed: "50", head: "OS" } })]);
    expect(cells(row(compareYear(FY, { income: income({ tds: { interest: 30 } }), year: null, docs: [ais, unnamed] }), "tdsInterest"))).toEqual(["30", "50", "none: not_stated", "none: not_given_here"]);
  });
});

describe("advance tax and self-assessment tax", () => {
  // a statement lists a challan in the year it was deposited, with the year it was for
  const aisOfYear = doc("ais", FY, [challan("tax.advance", "2024-25", "2025-03-06", 30000)]);
  const aisOfNext = doc("ais", FY + 1, [challan("tax.selfAssessment", "2024-25", "2025-07-17", 12500, "Self Assessment"), challan("tax.advance", "2025-26", "2025-09-12", 8000), challan("tax.paid", "2024-25", "2026-01-10", 980, "Outstanding Demand")]);
  const itr = doc("itr", FY, [
    filed("tax.advance", "PartB-TTI.AdvanceTax", 30000),
    filed("tax.selfAssessment", "PartB-TTI.SelfAssessmentTax", 12500),
    filed("tax.advance", "ScheduleIT.TaxPayment", 30000, { level: "item", date: "2025-03-06" }),
    filed("tax.selfAssessment", "ScheduleIT.TaxPayment", 12500, { level: "item", date: "2025-07-17" }),
  ]);
  const payments = [paid("p1", "2025-03-07", 30000), paid("p2", "2025-07-17", 12606.25), paid("p3", "2025-08-01", 5000), paid("p4", "2025-09-12", 8000), paid("g1", "2025-03-07", 30000, { what: "gst" }), paid("r1", "2025-03-06", 30000, { refund: true })];

  it("lines the documents up by the year a payment was for, and finds the app's own payment by amount and day", () => {
    const y = compareYear(FY, { income: null, year: null, docs: [aisOfYear, aisOfNext, itr], taxPaid: payments });
    const advance = row(y, "advanceTax");
    expect(cells(advance)).toEqual(["30000", "30000", "30000", "none: no_document (intimation)"]);
    expect(diffs(advance)).toEqual(["onRecord - app = 0 (rounding)", "filed - onRecord = 0 (rounding)"]);
    // the return's own row of the same challan is not listed again
    expect(parts(advance)).toEqual(["challan 2025-03-06: app 30000, onRecord 30000"]);
    expect(advance.parts[0]).toMatchObject({ label: "Advance Tax", appDate: "2025-03-07" });
    expect(reasons(advance)).toEqual(["payments_matched"]);
  });

  it("takes a payment a little more than its challan as that challan with a payment gateway's charge", () => {
    const y = compareYear(FY, { income: null, year: null, docs: [aisOfYear, aisOfNext, itr], taxPaid: payments });
    const self = row(y, "selfAssessmentTax");
    expect(cells(self)).toEqual(["12606.25", "12500", "12500", "none: no_document (intimation)"]);
    expect(diffs(self)).toEqual(["onRecord - app = -106.25", "filed - onRecord = 0 (rounding)"]);
    expect(reasons(self)).toEqual(["payments_matched", "payment_with_charge 106.25"]);
    // a payment against a demand is a row of its own, and the app has none for it
    const other = row(y, "otherTaxPaid");
    expect(cells(other)).toEqual(["none: app_no_payment_found", "980", "none: not_given_here", "none: not_given_here"]);
    expect(reasons(other)).toEqual(["payment_not_found 980 x1"]);
  });

  it("keeps a payment no challan accounts for in the year it was paid, in a row of its own", () => {
    const next = compareYear(FY + 1, { income: null, year: null, docs: [aisOfYear, aisOfNext, itr], taxPaid: payments });
    expect(cells(row(next, "advanceTax"))).toEqual(["8000", "8000", "none: no_document (itr)", "none: no_document (intimation)"]);
    const loose = row(next, "taxPaidUnplaced");
    expect(cells(loose)).toEqual(["5000", "none: not_stated", "none: no_document (itr)", "none: not_given_here"]);
    expect(parts(loose)).toEqual(["payment 2025-08-01: app 5000"]);
    expect(reasons(loose)).toEqual(["payments_unplaced x1"]);
    expect(loose.differences).toEqual([]);
    // nothing of it in the year before, whose payments were all placed
    expect(has(compareYear(FY, { income: null, year: null, docs: [aisOfYear, aisOfNext, itr], taxPaid: payments }), "taxPaidUnplaced")).toBe(false);
  });

  it("says a later statement is wanted when the one that would list self-assessment tax is not on record, and uses the return's own rows", () => {
    const y = compareYear(FY, { income: null, year: null, docs: [aisOfYear, itr], taxPaid: payments });
    const self = row(y, "selfAssessmentTax");
    expect(cells(self)).toEqual(["12606.25", "none: no_later_ais (ais)", "12500", "none: no_document (intimation)"]);
    expect(parts(self)).toEqual(["challan 2025-07-17: app 12606.25, filed 12500"]);
  });

  it("says the app needs a challan to know which year a payment was for when none is on record", () => {
    const bare = doc("itr", FY, [filed("tax.advance", "PartB-TTI.AdvanceTax", 30000)]);
    const y = compareYear(FY, { income: null, year: null, docs: [bare], taxPaid: payments });
    expect(cells(row(y, "advanceTax"))).toEqual(["none: app_needs_challans", "none: no_document (ais)", "30000", "none: no_document (intimation)"]);
    expect(parts(row(y, "taxPaidUnplaced"))).toEqual(["payment 2025-03-07: app 30000"]);
  });

  it("counts what was paid with an updated return with the return's figure against what is on record", () => {
    const updated = doc("itr", FY, [filed("tax.selfAssessment", "PartB-TTI.SelfAssessmentTax", 12500), filed("tax.selfAssessment", "PartB-ATI.ScheduleIT1.Total", 4000), filed("tax.selfAssessment", "PartB-ATI.ScheduleIT1.TaxPayment", 4000, { level: "item", date: "2027-02-01" })], { filing: "updated", asOf: "2027-02-02" });
    const later = doc("ais", FY + 2, [challan("tax.selfAssessment", "2024-25", "2027-02-01", 4000, "Self Assessment")]);
    const self = row(compareYear(FY, { income: null, year: null, docs: [aisOfNext, later, updated], taxPaid: [] }), "selfAssessmentTax");
    expect(cells(self)).toEqual(["none: app_no_payment_found", "16500", "12500", "none: no_document (intimation)"]);
    expect(diffs(self)).toEqual(["filed - onRecord = 0 (rounding)"]);
    expect(reasons(self)).toEqual(["payment_not_found 16500 x2", "paid_with_updated_return 4000"]);
  });

  it("matches each payment once, the nearest day first, and never a refund or GST", () => {
    const { placed, unplaced } = placePayments([doc("ais", FY, [challan("tax.advance", "2024-25", "2024-09-14", 1000), challan("tax.advance", "2024-25", "2024-09-16", 1000), challan("tax.advance", "2024-25", "2024-12-14", 1000)])], [paid("a", "2024-09-16", 1000), paid("b", "2024-09-13", 1000), paid("c", "2024-12-20", 1000), paid("d", "2024-09-14", 1000, { what: "gst" })]);
    expect(placed.map((p) => [p.challan.date, p.payment?.txnId ?? null])).toEqual([["2024-09-14", "b"], ["2024-09-16", "a"], ["2024-12-14", null]]);
    expect(unplaced.map((p) => p.txnId)).toEqual(["c"]);
  });
});

describe("refund or tax payable", () => {
  const itr = doc("itr", FY, [filed("tax.refund", "PartB-TTI.RefundDue", 1000), filed("tax.demand", "PartB-TTI.BalTaxPayable", 0)]);
  const order = doc(
    "intimation",
    FY,
    [
      ...ordered("tax.refund", "31", 1000, 1004, { label: "Refund amount" }),
      entry("computed", "interest.refund", "33", 50, { label: "Interest u/s 244A on refund" }),
      entry("computed", "tax.refund", "35", 1054, { label: "Total income tax refund" }),
      entry("computed", "tax.refund", "37", 1050, { label: "Net amount refundable" }),
    ],
    { asOf: "2025-09-10", filedOn: "2025-07-20", filing: "original" },
  );

  it("gives the last refund row as computed and differences the refund before interest against the return", () => {
    const r = row(compareYear(FY, { income: null, year: null, docs: [itr, order], taxPaid: [] }), "refund");
    expect(cells(r)).toEqual(["none: app_no_payment_found", "none: no_later_ais (ais)", "1000", "1050"]);
    expect(n(r.computed.amount === null ? null : r.computed.like)).toBe("1004");
    expect(diffs(r)).toEqual(["computed - filed = 4 (rounding)"]);
    expect(reasons(r)).toEqual(["refund_with_interest 46"]);
    expect(r.parts.map((p) => [p.id, p.label, n(p.computed)])).toEqual([["orderRow", "Refund amount", "1004"], ["orderRow", "Total income tax refund", "1054"], ["orderRow", "Net amount refundable", "1050"], ["orderRow", "Interest u/s 244A on refund", "50"]]);
  });

  it("shows a refund on record and the refund the app received, with their days, the app's found by amount and day", () => {
    const next = doc("ais", FY + 1, [refundPaid("2024-25", "2025-09-20", 1050), refundPaid("2023-24", "2025-05-02", 777)]);
    const r = row(compareYear(FY, { income: null, year: null, docs: [itr, order, next], taxPaid: [paid("r1", "2025-09-22", 1050, { refund: true }), paid("r2", "2025-05-03", 777, { refund: true })] }), "refund");
    expect(cells(r)).toEqual(["1050", "1050", "1000", "1050"]);
    expect(diffs(r)).toEqual(["computed - filed = 4 (rounding)", "onRecord - computed = 0 (rounding)"]);
    expect(parts(r).slice(-2)).toEqual(["refundOnRecord 2025-09-20: onRecord 1050", "refundReceived 2025-09-22: app 1050"]);
    expect(reasons(r)).toEqual(["refund_with_interest 46", "refund_matched"]);
  });

  it("with none on record, takes a refund of the order's amount that arrived after the order", () => {
    const got = (date: string) => cell(row(compareYear(FY, { income: null, year: null, docs: [itr, order], taxPaid: [paid("r1", date, 1050, { refund: true })] }), "refund").app);
    expect([got("2025-09-25"), got("2025-09-01"), got("2026-06-01")]).toEqual(["1050", "none: app_no_payment_found", "none: app_no_payment_found"]);
  });

  it("finds the tax payable an order on an updated return works out in its own table, differenced against that table's own column", () => {
    const updated = doc("itr", FY, [filed("tax.demand", "PartB-TTI.BalTaxPayable", 9000), filed("tax.refund", "PartB-TTI.RefundDue", 0)], { filing: "updated", asOf: "2027-02-02" });
    const answer = doc("intimation", FY, [...ordered("tax.demand", "updated.13", 0, 510), entry("computed", "tax.demand", "updated.14", 470)], { filedOn: "2027-02-02", filing: "updated", asOf: "2027-04-01" });
    const r = row(compareYear(FY, { income: null, year: null, docs: [updated, answer] }), "taxPayable");
    expect(cells(r)).toEqual(["none: app_not_worked_out", "none: not_given_here", "9000", "470"]);
    expect(diffs(r)).toEqual(["computed - filed = 510"]);
    expect(reasons(r)).toEqual(["computed_in_own_table"]);
  });
});

describe("the documents that stand, and the plain facts about them", () => {
  const original = doc("itr", FY, [filed("income.total", "PartB-TI.TotalIncome", 500000), filed("tax.liability", "PartB-TTI.NetTaxLiability", 1000)], { asOf: "2025-07-20", filing: "original", form: "ITR-3", regime: "new" });
  const revised = doc("itr", FY, [filed("income.total", "PartB-TI.TotalIncome", 520000), filed("tax.liability", "PartB-TTI.NetTaxLiability", 1400)], { asOf: "2025-12-16", filing: "revised", form: "ITR-3", regime: "old" });
  const onOriginal = doc("intimation", FY, [...ordered("income.total", "15", 500000, 500000), ...ordered("tax.liability", "27", 1000, 1250)], { asOf: "2025-09-10", filedOn: "2025-07-20", filing: "original", form: "143(1)", regime: "new" });

  it("names each with its day, what it is and how many earlier ones are kept", () => {
    const y = compareYear(FY, { income: null, year: null, docs: [original, revised, onOriginal, doc("tis", FY, [], { asOf: "2025-06-01" }), doc("tis", FY, [], { asOf: "2025-08-01" }), doc("ais", FY - 1, [])] });
    expect(y.any).toBe(true);
    expect(y.docs).toEqual({
      ais: null,
      tis: { kind: "tis", asOf: "2025-08-01", form: null, filing: null, filedOn: null, regime: null, earlier: 1 },
      itr: { kind: "itr", asOf: "2025-12-16", form: "ITR-3", filing: "revised", filedOn: null, regime: "old", earlier: 1 },
      intimation: { kind: "intimation", asOf: "2025-09-10", form: "143(1)", filing: "original", filedOn: "2025-07-20", regime: "new", earlier: 0 },
    });
  });

  it("says the return on record is a revised one, that the order answers an earlier filing, and the regime as filed", () => {
    const y = compareYear(FY, { income: null, year: null, docs: [original, revised, onOriginal] });
    expect(y.computedOf).toBe("earlier");
    expect(y.facts).toEqual([{ code: "return_filing", filing: "revised" }, { code: "intimation_of_earlier_filing", filedOn: "2025-07-20", filing: "original" }, { code: "regime", regime: "old" }]);
  });

  it("shows what was computed on the earlier filing and never differences it against the newer return", () => {
    const y = compareYear(FY, { income: null, year: null, docs: [original, revised, onOriginal] });
    const liability = row(y, "liability");
    expect(cells(liability)).toEqual(["none: app_not_worked_out", "none: not_given_here", "1400", "1250"]);
    expect(liability.computed).toMatchObject({ otherFiling: true });
    expect(n(liability.computed.amount === null ? null : liability.computed.filedThen)).toBe("1000");
    expect(liability.differences).toEqual([]);
    // what the order itself changed in the filing it answers is still said
    expect(reasons(liability)).toEqual(["computed_then_differs 250"]);
    expect(reasons(row(y, "totalIncome"))).toEqual([]);
  });

  it("differences them when the order answers the return on record", () => {
    const y = compareYear(FY, { income: null, year: null, docs: [original, onOriginal] });
    expect([y.computedOf, y.facts]).toEqual(["same", [{ code: "regime", regime: "new" }]]);
    expect(diffs(row(y, "liability"))).toEqual(["computed - filed = 250"]);
  });

  it("takes the regime from the order when no return is on record, and each year's documents only", () => {
    expect(compareYear(FY, { income: null, year: null, docs: [onOriginal] }).facts).toEqual([{ code: "regime", regime: "new" }]);
    expect(compareYear(FY + 1, { income: null, year: null, docs: [original, onOriginal] }).any).toBe(false);
  });
});

describe("every code the comparison can give is listed for the page", () => {
  it("has no reason or missing-value code twice", () => {
    expect(new Set(COMPARE_REASONS).size).toBe(COMPARE_REASONS.length);
    expect(new Set(MISSING_WHYS).size).toBe(MISSING_WHYS.length);
  });
});

describe("on the readers' fixtures", () => {
  async function read(name: string, as: Partial<TaxDoc> = {}): Promise<ComparedDoc> {
    const input = { filename: name, bytes: new Uint8Array(readFileSync(join(process.cwd(), "fixtures", "tax", name))) };
    const reader = await taxDocReaderFor(input);
    if (!reader) throw new Error(`no reader for ${name}`);
    return { ...(await reader.read(input)), id: name, ...as };
  }

  it("fills every column of a year with all four documents", async () => {
    // the fixtures are of several years: the statement and the summary are read as this year's
    const docs = [await read("ais_2024_like.pdf", { fy: 2025 }), await read("tis_2025_like.pdf"), await read("itr_itr3_ay2026.json"), await read("intimation_2026_like.pdf")];
    const y = compareYear(2025, { income: income({ interest: 142867, indian: 8825, tds: { interest: 500 } }), year: NO_GAINS, docs, taxPaid: [] });
    expect(y.computedOf).toBe("same");
    expect(Object.values(y.docs).map((d) => d?.asOf)).toEqual(["2025-07-11", "2026-06-15", "2026-07-08", "2026-10-05"]);
    expect(y.rows.map((r) => r.id)).toEqual(["interest", "dividends", "saleValue", "gainsShort", "gainsLong", "gainsTotal", "businessReceipts", "businessIncome", "salary", "houseProperty", "otherSources", "grossTotalIncome", "deductions", "totalIncome", "taxOnIncome", "cess", "liability", "tds", "tdsInterest", "tcs", "refund", "taxPayable"]);
    expect(cells(row(y, "interest"))).toEqual(["142867", "142867", "220700", "none: not_given_here"]);
    expect(cells(row(y, "dividends"))).toEqual(["8825", "8825", "18900", "none: not_given_here"]);
    expect(cells(row(y, "saleValue"))).toEqual(["0", "148050", "none: not_given_here", "none: not_given_here"]);
    expect(cells(row(y, "businessReceipts"))).toEqual(["none: app_not_worked_out", "940000", "5400000", "none: not_given_here"]);
    expect(cells(row(y, "totalIncome"))).toEqual(["none: app_not_worked_out", "none: not_given_here", "3057000", "1900000"]);
    expect(cells(row(y, "tds"))).toEqual(["500", "72700.1", "339040", "250000"]);
    expect(cells(row(y, "tdsInterest"))).toEqual(["500", "500.1", "19040", "none: not_given_here"]);
    expect(cells(row(y, "refund"))).toEqual(["none: app_no_payment_found", "none: no_later_ais (ais)", "0", "21720"]);
    expect(cells(row(y, "taxPayable"))).toEqual(["none: app_not_worked_out", "none: not_given_here", "282400", "none: not_stated"]);
  });

  it("gives a return alone its own column and says which document would give each other", async () => {
    const y = compareYear(2021, { income: null, year: null, docs: [await read("itr_itr3_ay2022.json")], taxPaid: [] });
    expect([y.docs.itr?.form, y.docs.itr?.filing, y.facts]).toEqual(["ITR-3", "original", [{ code: "regime", regime: "old" }]]);
    expect(cells(row(y, "interest"))).toEqual(["none: app_nothing", "none: no_document (tis)", "96660", "none: not_given_here"]);
    expect(cells(row(y, "gainsShort"))).toEqual(["none: app_nothing", "none: not_given_here", "83600", "none: not_given_here"]);
    expect(cells(row(y, "liability"))).toEqual(["none: app_not_worked_out", "none: not_given_here", "340555", "none: no_document (intimation)"]);
    expect(cells(row(y, "advanceTax"))).toEqual(["none: app_no_payment_found", "none: no_document (ais)", "350000", "none: no_document (intimation)"]);
    expect(parts(row(y, "advanceTax"))).toEqual(["challan 2021-12-10: filed 150000", "challan 2022-03-08: filed 200000"]);
    expect(parts(row(y, "selfAssessmentTax"))).toEqual(["challan 2022-07-21: filed 80000"]);
    expect(parts(row(y, "tds"))).toEqual(["tds.business: filed 150000", "tds.other: filed 8240"]);
  });

  it("reads an order on a revised return against a return revised again as an earlier filing's", async () => {
    const y = compareYear(2023, { income: null, year: null, docs: [await read("itr_itr2_ay2024_revised.json"), await read("intimation_revised_like.pdf")] });
    expect(y.computedOf).toBe("earlier");
    expect(y.facts).toEqual([{ code: "return_filing", filing: "revised" }, { code: "intimation_of_earlier_filing", filedOn: "2024-11-26", filing: "revised" }, { code: "regime", regime: "new" }]);
    expect(y.rows.flatMap((r) => r.differences.filter((d) => d.of === "computed" || d.from === "computed"))).toEqual([]);
    expect(row(y, "tds").computed).toMatchObject({ otherFiling: true });
  });
});
