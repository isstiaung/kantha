import { describe, expect, it } from "vitest";
import { buildAnalytics } from "@/core/analytics/context";
import type { Transaction } from "@/core/db/schema";
import { buy, mkAccount, mkInstrument, sell } from "@/core/engine/testutil";
import { D, ZERO } from "@/core/model/decimal";
import { capitalGains, type CapitalGainsOptions, type TaxNeed, type TaxYear } from "@/core/tax";
import {
  bucketKeyText,
  bucketText,
  defaultYear,
  estimateParts,
  fundsToClass,
  gainsByHolding,
  isDust,
  lineRuleText,
  lineSaleValue,
  lossRows,
  needItems,
  notCapitalGroups,
  sectionOf,
  setOffSteps,
  setOffText,
  shownBuckets,
  unsureItems,
  yearsNewestFirst,
} from "./year";

const broker = mkAccount({ id: "broker", type: "broker" });
const folio = mkAccount({ id: "folio", type: "mf_folio_set" });
const ALPHA = mkInstrument({ id: "ALPHA", kind: "equity", exchange: "NSE", isin: "INE000A01011", name: "Alpha Sample Limited" });
const BETA = mkInstrument({ id: "BETA", kind: "equity", exchange: "NSE", isin: "INE000B01019", name: "Beta Sample Limited" });
const DEBT = mkInstrument({ id: "DEBT", kind: "mf", assetClass: "debt", subClass: "Debt fund", isin: "INF000A01AB9", name: "Sample Corporate Bond Fund" });
const MIXED = mkInstrument({ id: "MIXED", kind: "mf", isin: "INF000A01AC7", name: "Sample Balanced Advantage Fund" });

/**
 * FY 2023-24: a short-term loss of ₹400 on a share and nothing else. FY 2024-25: a long-term gain of ₹2,000 on a share, a gain
 * of ₹200 on a debt fund taxed at the slab rate, a short-term loss of 40 paise in a bucket of its own (sold before 23 Jul 2024),
 * and a gain of ₹10 on a fund whose mix the app cannot read.
 */
const LEDGER: Transaction[] = [
  buy("broker", "ALPHA", "2023-05-01", 10, 100),
  sell("broker", "ALPHA", "2023-09-01", 10, 60),
  buy("broker", "BETA", "2023-01-10", 10, 100),
  sell("broker", "BETA", "2024-10-01", 10, 300),
  buy("folio", "DEBT", "2023-06-01", 100, 10),
  sell("folio", "DEBT", "2024-11-01", 100, 12),
  buy("broker", "ALPHA", "2024-05-01", 1, "100.40"),
  sell("broker", "ALPHA", "2024-06-01", 1, 100),
  buy("folio", "MIXED", "2024-08-01", 10, 10),
  sell("folio", "MIXED", "2024-09-10", 10, 11),
];

const report = (options: CapitalGainsOptions = {}) => capitalGains(buildAnalytics({ transactions: LEDGER, instruments: [ALPHA, BETA, DEBT, MIXED], accounts: [broker, folio], prices: [], fxRates: [], valuations: [] }), options);
const yearOf = (fy: number, options: CapitalGainsOptions = {}): TaxYear => report(options).years.find((y) => y.fy === fy)!;
const rupees = (d: { toFixed(n: number): string }) => d.toFixed(2);

describe("which years, and which one first", () => {
  it("lists every year of either report once, newest first, and opens on today's financial year when it is there", () => {
    const years = yearsNewestFirst({ years: [{ fy: 2022 }, { fy: 2023 }] }, { years: [{ fy: 2023 }, { fy: 2025 }] });
    expect(years).toEqual([2025, 2023, 2022]);
    expect(defaultYear(years, "2024-02-10")).toBe(2023);
    expect(defaultYear(years, "2026-12-25")).toBe(2025);
    expect(defaultYear([], "2026-12-25")).toBeNull();
  });
});

describe("a bucket, a rule and a section in words", () => {
  it("names the kind of gain, the section in force that year and the rate", () => {
    expect(bucketText({ term: "long", charge: "112A", rate: { type: "flat", percent: "12.5" } }, 2025)).toBe("Long-term, listed shares and equity funds (section 112A), 12.5%");
    expect(bucketText({ term: "short", charge: "111A", rate: { type: "flat", percent: "20" } }, 2024)).toBe("Short-term, listed shares and equity funds (section 111A), 20%");
    // the 2025 Act numbers its sections anew from FY 2026-27
    expect(bucketText({ term: "short", charge: "111A", rate: { type: "flat", percent: "20" } }, 2026)).toBe("Short-term, listed shares and equity funds (section 196), 20%");
    expect(sectionOf("112A", 2025)).toBe("112A");
    expect(sectionOf("112A", 2026)).toBe("198");
    expect(bucketKeyText("short|normal|slab", 2024)).toBe("Short-term, taxed at your slab rate");
    expect(bucketKeyText("long|112|20", 2022)).toBe("Long-term, other assets (section 112), 20%");
  });

  it("never shows a bucket's key for the buckets a real year has", () => {
    for (const y of report().years) for (const b of y.buckets) expect(bucketKeyText(b.key, y.fy)).toBe(bucketText(b, y.fy));
  });

  it("says what a lot was taxed at", () => {
    expect(lineRuleText({ rate: { type: "flat", percent: "12.5" }, section: "112A" })).toBe("12.5% (section 112A)");
    expect(lineRuleText({ rate: { type: "slab" }, section: null })).toBe("Your slab rate");
    expect(lineRuleText({ rate: { type: "slab" }, section: "50AA" })).toBe("Your slab rate (section 50AA)");
    expect(lineRuleText({ rate: { type: "exempt" }, section: "10(38)" })).toBe("Not taxed (section 10(38))");
  });

  it("gives every lot a sale value that, less the cost for tax, is its gain for tax", () => {
    for (const l of report().lines) expect(rupees(lineSaleValue(l).minus(l.costForTax ?? l.cost))).toBe(rupees(l.gainForTax));
  });
});

describe("set-off and the losses ledger", () => {
  it("says each step of a rupee or more, and leaves out the paise", () => {
    const year = yearOf(2024);
    // the 40 paise of this year's loss was set off too, and is not worth a line
    expect(year.setOff.some((s) => isDust(s.amount))).toBe(true);
    const steps = setOffSteps(year);
    expect(steps.every((s) => !isDust(s.amount))).toBe(true);
    expect(steps.map((s) => setOffText(s, 2024))).toEqual([
      "₹199.60 of the short-term loss brought forward from FY 2023-24 was set against these gains: Short-term, taxed at your slab rate.",
      "₹10 of the short-term loss brought forward from FY 2023-24 was set against these gains: Short-term, listed shares and equity funds (section 111A), 20%.",
      "₹190.40 of the short-term loss brought forward from FY 2023-24 was set against these gains: Long-term, listed shares and equity funds (section 112A), 12.5%.",
    ]);
  });

  it("lists a loss by the year and term it arose in, and what became of it", () => {
    const first = lossRows(yearOf(2023));
    expect(first.map((r) => [r.fy, r.term, rupees(r.broughtIn), rupees(r.used), rupees(r.arose), rupees(r.carriedOut)])).toEqual([[2023, "short", "0.00", "0.00", "400.00", "400.00"]]);
    const next = lossRows(yearOf(2024));
    expect(next.map((r) => [r.fy, r.term, rupees(r.broughtIn), rupees(r.used), rupees(r.lapsed)])).toEqual([[2023, "short", "400.00", "400.00", "0.00"]]);
  });

  it("leaves a line of nothing but paise out of the ledger", () => {
    const paise = { fy: 2019, shortTerm: D("0.49"), longTerm: ZERO };
    expect(lossRows({ fy: 2021, losses: { asFiled: false, carriedIn: [paise], used: [], lapsed: [], added: { shortTerm: ZERO, longTerm: D("0.2") }, carriedOut: [paise] } })).toEqual([]);
  });
});

describe("the buckets worth a row", () => {
  it("leaves out a bucket with nothing but paise in it", () => {
    const bucket = (key: string, gains: string, losses: string) => ({ ...yearOf(2024).buckets[0]!, key, gains: D(gains), losses: D(losses) });
    expect(shownBuckets({ buckets: [bucket("a", "0.24", "0.73"), bucket("b", "0", "1"), bucket("c", "250", "0.1")] }).map((b) => b.key)).toEqual(["b", "c"]);
    expect(shownBuckets({ buckets: [] })).toEqual([]);
  });
});

describe("the estimate's parts", () => {
  it("keeps the tax on slab-rate gains apart, and has none without a slab rate", () => {
    const bare = estimateParts(yearOf(2024));
    expect(bare.slabTax).toBeNull();
    const withRate = yearOf(2024, { slabRate: "30" });
    const parts = estimateParts(withRate);
    expect(parts.slabTax).not.toBeNull();
    expect(rupees(parts.flatTax.plus(parts.slabTax!))).toBe(rupees(withRate.estimate.tax));
    expect(rupees(parts.slabTaxable)).toBe(rupees(withRate.estimate.slabTaxable));
  });
});

describe("gains by holding", () => {
  it("has one row an instrument, its lots in order, short and long term apart, the largest gain or loss first", () => {
    const year = yearOf(2024);
    const rows = gainsByHolding(year.lines);
    expect(rows.map((h) => [h.instrumentId, h.taxClass, h.lines.length, rupees(h.short), rupees(h.long), rupees(h.gainForTax)])).toEqual([
      ["BETA", "listed_equity", 1, "0.00", "2000.00", "2000.00"],
      ["DEBT", "debt_fund", 1, "200.00", "0.00", "200.00"],
      ["MIXED", "equity_fund", 1, "10.00", "0.00", "10.00"],
      ["ALPHA", "listed_equity", 1, "-0.40", "0.00", "-0.40"],
    ]);
    expect(rows.reduce((n, h) => n + h.lines.length, 0)).toBe(year.lines.length);
    expect(rows.find((h) => h.instrumentId === "MIXED")!.unsure).toBe(1);
    expect(gainsByHolding([])).toEqual([]);
  });
});

describe("not capital gains", () => {
  it("adds them up by what they are instead", () => {
    const line = (instead: "interest" | "retirement", amount: string) => ({ saleTxnId: "s", accountId: "a", instrumentId: "i", instrumentKey: "k", fy: 2024, date: "2024-05-01", instead, proceeds: D(amount), cost: ZERO, amount: D(amount) });
    expect(notCapitalGroups([line("retirement", "5"), line("interest", "100"), line("interest", "50")]).map((g) => [g.kind, g.sales, rupees(g.amount)])).toEqual([
      ["interest", 2, "150.00"],
      ["retirement", 1, "5.00"],
    ]);
    expect(notCapitalGroups([])).toEqual([]);
  });
});

describe("not sure, and needed", () => {
  it("lists each reason once: those on lots by how many, then those about the year and its income", () => {
    const year = yearOf(2024);
    expect(unsureItems(year, { reasons: ["tax_payment_year_not_known", "fx_conversion_rule"] })).toEqual([
      { code: "fund_mix_not_known", lines: 1 },
      ...year.reasons.map((code) => ({ code, lines: 0 })),
      { code: "tax_payment_year_not_known", lines: 0 },
      { code: "fx_conversion_rule", lines: 0 },
    ]);
    expect(unsureItems({ reasons: ["fx_conversion_rule"], lineReasons: {}, unitFees: { count: 0, costInr: ZERO, unconverted: 0 } }, { reasons: ["fx_conversion_rule"] })).toEqual([{ code: "fx_conversion_rule", lines: 0 }]);
    expect(unsureItems(null, null)).toEqual([]);
  });

  it("groups needs by what is missing and for which instrument, and says which tab puts it right", () => {
    const need = (kind: TaxNeed["kind"], instrumentId: string, indexFy: number | null = null): TaxNeed => ({ kind, fy: 2024, saleTxnId: "s", acquiredTxnId: null, instrumentId, instrumentKey: instrumentId, units: null, indexFy });
    expect(needItems([need("fmv_2018", "B"), need("fmv_2018", "B"), need("fmv_2018_restructured", "A"), need("cost_inflation_index", "C", 1999), need("cost_inflation_index", "C", 1998), need("exchange_rate", "D")])).toEqual([
      { kind: "cost_inflation_index", instrumentId: "C", instrumentKey: "C", lots: 2, indexYears: [1998, 1999], fix: null },
      { kind: "exchange_rate", instrumentId: "D", instrumentKey: "D", lots: 1, indexYears: [], fix: null },
      { kind: "fmv_2018", instrumentId: "B", instrumentKey: "B", lots: 2, indexYears: [], fix: "schedule" },
      { kind: "fmv_2018_restructured", instrumentId: "A", instrumentKey: "A", lots: 1, indexYears: [], fix: "schedule" },
    ]);
  });

  it("finds the funds the app could not class", () => {
    expect(fundsToClass(yearOf(2024).lines)).toEqual([{ instrumentId: "MIXED", instrumentKey: "INF000A01AC7", code: "fund_mix_not_known", lines: 1 }]);
    // the owner's answer settles it
    expect(fundsToClass(yearOf(2024, { fundKinds: { INF000A01AC7: "hybrid" } }).lines)).toEqual([]);
  });
});
