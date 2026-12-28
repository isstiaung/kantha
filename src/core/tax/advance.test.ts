import { describe, expect, it } from "vitest";
import type { Account, Instrument, Transaction } from "@/core/db/schema";
import { buildAnalytics } from "@/core/analytics/context";
import { buy, mkAccount, mkFx, mkInstrument, mkTxn, sell } from "@/core/engine/testutil";
import { D } from "@/core/model/decimal";
import { ADVANCE_TAX_CAVEATS, ADVANCE_TAX_RULES, ADVANCE_TAX_SECTIONS, advanceTax, advanceTaxRuleFor, type AdvanceTaxEstimate } from "./advance";
import { DEFAULT_TAX_SETTINGS, type TaxSettings } from "./settings";

const bank = mkAccount({ id: "bank", type: "bank", institution: "Sample Bank" });
const broker = mkAccount({ id: "broker", type: "broker", institution: "Sample Broker" });
const abroad = mkAccount({ id: "abroad", type: "broker", currency: "USD", country: "US", institution: "Sample Broker Abroad" });
const ACCOUNTS: Account[] = [bank, broker, abroad];

const SHARE = mkInstrument({ id: "SHARE", kind: "equity", exchange: "NSE", isin: "INE000A01011", name: "Sample Limited" });
const USSHARE = mkInstrument({ id: "USSHARE", kind: "equity", geography: "us", exchange: "US", currency: "USD", name: "Sample Inc" });
const DEBTMF = mkInstrument({ id: "DEBTMF", kind: "mf", assetClass: "debt", subClass: "Debt fund", isin: "INF000A01AB9", name: "Sample Corporate Bond Fund" });
const INSTRUMENTS: Instrument[] = [SHARE, USSHARE, DEBTMF];

/** Slab 30%, no surcharge: with 4% cess, ₹1,00,000 of interest is ₹31,200 of tax. */
const AT_30: TaxSettings = { ...DEFAULT_TAX_SETTINGS, slabRate: D(30) };
const estimate = (transactions: Transaction[], day: string, settings: TaxSettings = AT_30): AdvanceTaxEstimate =>
  advanceTax(buildAnalytics({ transactions, instruments: INSTRUMENTS, accounts: ACCOUNTS, prices: [], fxRates: [mkFx("USD", "INR", "2015-01-01", 80)], valuations: [] }), day, settings, { links: [] });
const row = (accountId: string, type: Transaction["type"], tradeDate: string, amount: number | string, extra: Parameters<typeof mkTxn>[0] = {}) => mkTxn({ accountId, type, tradeDate, amount, ...extra });
const interest = (day: string, amount: number, taxes = 0) => row("bank", "INTEREST", day, amount, { narration: "CREDIT INTEREST", taxes });
const dividend = (day: string, amount: number, taxes = 0) => row("bank", "DIVIDEND", day, amount, { instrumentId: "SHARE", taxes });
const taxPaid = (day: string, amount: number) => row("bank", "WITHDRAWAL", day, amount, { narration: "CBDT TAX PAYMENT" });
/** A short-term gain on a listed share (20%, s.111A): bought the month before, sold on `day`. With cess, 20.8% of the gain. */
const shortGain = (day: string, gain: number): Transaction[] => {
  const bought = `${day.slice(0, 8)}01`;
  return [buy("broker", "SHARE", bought, 100, 1000), sell("broker", "SHARE", day, 100, 1000 + gain / 100)];
};
/** due, share, tax counted, amount due, paid, short, late interest ("-" before the day has passed). */
const table = (e: AdvanceTaxEstimate): string[] =>
  e.instalments.map((i) => `${i.kind === "year_end" ? "year end " : ""}${i.due} ${i.percent.toFixed()}% of ${i.taxCounted.toFixed()} = ${i.amountDue.toFixed()} paid ${i.paid.toFixed()} short ${i.shortfall.toFixed()} late ${i.lateInterest?.toFixed() ?? "-"}`);
const next = (e: AdvanceTaxEstimate): string => (e.next ? `${e.next.due} ${e.next.amount.toFixed()}` : "none");

describe("the law as dated data", () => {
  it("15%, 45%, 75% and 100% by 15 Jun, 15 Sep, 15 Dec and 15 Mar; one instalment under the presumptive scheme; ₹10,000; from FY 2017-18", () => {
    expect(ADVANCE_TAX_RULES).toHaveLength(1);
    const r = advanceTaxRuleFor(2026)!;
    expect(r.instalments.map((i) => `${i.monthDay}${i.nextYear ? "+1" : ""} ${i.percent}% late ${i.latePercent}% safe ${i.safePercent ?? "-"}`)).toEqual(["06-15 15% late 3% safe 12", "09-15 45% late 3% safe 36", "12-15 75% late 3% safe -", "03-15+1 100% late 1% safe -"]);
    expect(r.presumptive.map((i) => `${i.monthDay}${i.nextYear ? "+1" : ""} ${i.percent}% late ${i.latePercent}%`)).toEqual(["03-15+1 100% late 1%"]);
    expect([r.threshold, r.yearEnd.monthDay, advanceTaxRuleFor(2017) === r, advanceTaxRuleFor(2016)]).toEqual(["10000", "03-31", true, null]);
  });

  it("section numbers: the 1961 Act to FY 2025-26, the 2025 Act from FY 2026-27", () => {
    expect(ADVANCE_TAX_SECTIONS).toMatchObject({
      liability: { act1961: "208", act2025: "404" },
      instalments: { act1961: "211", act2025: "408(1)" },
      presumptive: { act1961: "211(1)(b)", act2025: "408(2)" },
      lateInstalments: { act1961: "234C", act2025: "425(1)" },
      relief: { act1961: "234C first proviso", act2025: "425(4)" },
      shortfall: { act1961: "234B", act2025: "424" },
    });
    const before = estimate([interest("2026-03-31", 100_000)], "2026-03-31");
    expect([before.fy, before.act, before.sections.liability, before.sections.instalments, before.sections.lateInstalments, before.sections.shortfall, before.sections.relief]).toEqual([2025, "1961", "208", "211", "234C", "234B", "234C first proviso"]);
    const after = estimate([interest("2026-04-01", 100_000)], "2026-04-01");
    expect([after.fy, after.act, after.sections.liability, after.sections.instalments, after.sections.lateInstalments, after.sections.shortfall, after.sections.relief]).toEqual([2026, "2025", "404", "408(1)", "425(1)", "424", "425(4)"]);
    // the year under the 2025 Act runs on the same days and shares
    expect(table(estimate([interest("2026-04-10", 100_000)], "2026-06-16")).slice(0, 2)).toEqual(["2026-06-15 15% of 31200 = 4680 paid 0 short 4680 late 140.4", "2026-09-15 45% of 31200 = 14040 paid 0 short 14040 late -"]);
  });
});

describe("the estimate is of investment income only, and says so", () => {
  it("carries its scope and the caveats; tax so far is gains, interest and dividends less TDS", () => {
    const e = estimate([interest("2025-05-01", 100_000, 10_000), dividend("2025-05-02", 50_000, 5000), ...shortGain("2025-05-20", 100_000)], "2025-05-31");
    expect(e.scope).toBe("investment_income_only");
    expect(e.caveats).toBe(ADVANCE_TAX_CAVEATS);
    expect(e.caveats).toContain("investment_income_only");
    expect(e.caveats).toContain("shortfall_interest_not_estimated");
    expect([e.gains.tax.toFixed(), e.interest.amount.toFixed(), e.interest.tax!.toFixed(), e.dividends.amount.toFixed(), e.dividends.tax!.toFixed()]).toEqual(["20800", "100000", "31200", "50000", "15600"]);
    expect([e.taxBeforeTds.toFixed(), e.tds.total.toFixed(), e.tds.byKind.interest.toFixed(), e.tds.byKind.dividend.toFixed(), e.taxAfterTds.toFixed(), e.complete]).toEqual(["67600", "15000", "10000", "5000", "52600", true]);
    expect(e.dividends.periods.map((p) => p.toFixed())).toEqual(["50000", "0", "0", "0", "0"]);
  });

  it("only what the ledger knows up to the day counts", () => {
    const txns = [interest("2025-05-01", 100_000), interest("2025-08-01", 100_000), ...shortGain("2025-10-20", 100_000)];
    expect(estimate(txns, "2025-07-31").taxAfterTds.toFixed()).toBe("31200");
    expect(estimate(txns, "2025-08-01").taxAfterTds.toFixed()).toBe("62400");
    expect(estimate(txns, "2025-10-20").taxAfterTds.toFixed()).toBe("83200");
  });

  it("no slab rate: the amounts are given, their tax is not, and the result is marked incomplete; flat-rate gains are still taxed", () => {
    const e = estimate([interest("2025-05-01", 100_000), dividend("2025-05-02", 50_000), ...shortGain("2025-05-20", 100_000)], "2025-05-31", DEFAULT_TAX_SETTINGS);
    expect([e.complete, e.codes, e.interest.amount.toFixed(), e.interest.tax, e.dividends.amount.toFixed(), e.dividends.tax, e.gains.tax.toFixed(), e.taxAfterTds.toFixed()]).toEqual([false, ["slab_rate_not_set"], "100000", null, "50000", null, "20800", "20800"]);
    // nothing at slab rates: complete without a rate
    expect(estimate(shortGain("2025-05-20", 100_000), "2025-05-31", DEFAULT_TAX_SETTINGS).complete).toBe(true);
    // a slab-rate gain (a debt fund unit bought after 1 Apr 2023) needs the rate too
    const debt = estimate([buy("broker", "DEBTMF", "2025-04-10", 100, 1000), sell("broker", "DEBTMF", "2025-05-20", 100, 2000)], "2025-05-31", DEFAULT_TAX_SETTINGS);
    expect([debt.complete, debt.gains.slabTaxable.toFixed(), debt.gains.tax.toFixed()]).toEqual([false, "100000", "0"]);
  });

  it("the surcharge setting is added, capped at 15% on dividends; losses brought forward as filed reduce the gains", () => {
    const high: TaxSettings = { ...AT_30, surchargeRate: D(25) };
    const e = estimate([interest("2025-05-01", 100_000), dividend("2025-05-02", 100_000)], "2025-05-31", high);
    expect([e.interest.tax!.toFixed(), e.dividends.tax!.toFixed(), e.codes]).toEqual(["39000", "35880", []]);
    const filed: TaxSettings = { ...AT_30, openingLosses: { 2025: [{ fy: 2023, shortTerm: D(400_000), longTerm: D(0) }] } };
    const g = estimate(shortGain("2025-05-20", 1_000_000), "2025-05-31", filed);
    expect([g.gains.tax.toFixed(), g.gains.settlement!.losses.asFiled]).toEqual(["124800", true]);
  });
});

describe("the instalments", () => {
  const year = [interest("2025-05-01", 100_000)];

  it("on the due day the instalment is still to come; the day after it has passed and its interest is estimated", () => {
    const on = estimate(year, "2025-06-15");
    expect(table(on)).toEqual([
      "2025-06-15 15% of 31200 = 4680 paid 0 short 4680 late -",
      "2025-09-15 45% of 31200 = 14040 paid 0 short 14040 late -",
      "2025-12-15 75% of 31200 = 23400 paid 0 short 23400 late -",
      "2026-03-15 100% of 31200 = 31200 paid 0 short 31200 late -",
      "year end 2026-03-31 100% of 31200 = 31200 paid 0 short 31200 late -",
    ]);
    expect([next(on), on.lateInterest.toFixed()]).toEqual(["2025-06-15 4680", "0"]);
    const after = estimate(year, "2025-06-16");
    expect(table(after)[0]).toBe("2025-06-15 15% of 31200 = 4680 paid 0 short 4680 late 140.4");
    expect([next(after), after.lateInterest.toFixed(), after.instalments.map((i) => i.passed)]).toEqual(["2025-09-15 14040", "140.4", [true, false, false, false, false]]);
  });

  it.each<[string, string, string]>([
    ["2025-09-15", "2025-09-15 14040", "140.4"],
    ["2025-09-16", "2025-12-15 23400", "561.6"],
    ["2025-12-15", "2025-12-15 23400", "561.6"],
    ["2025-12-16", "2026-03-15 31200", "1263.6"],
    ["2026-03-15", "2026-03-15 31200", "1263.6"],
    ["2026-03-16", "2026-03-31 31200", "1575.6"],
    ["2026-03-31", "2026-03-31 31200", "1575.6"],
  ])("with nothing paid, on %s the next is %s and the late interest so far %s", (day, due, late) => {
    const e = estimate(year, day);
    expect([next(e), e.lateInterest.toFixed()]).toEqual([due, late]);
  });

  it("a payment counts for an instalment when it is dated on or before its day", () => {
    const onTime = estimate([...year, taxPaid("2025-06-15", 4680)], "2025-06-16");
    expect(table(onTime).slice(0, 2)).toEqual(["2025-06-15 15% of 31200 = 4680 paid 4680 short 0 late 0", "2025-09-15 45% of 31200 = 14040 paid 4680 short 9360 late -"]);
    expect([next(onTime), onTime.paid.total.toFixed()]).toEqual(["2025-09-15 9360", "4680"]);
    const late = estimate([...year, taxPaid("2025-06-16", 4680)], "2025-06-16");
    expect(table(late).slice(0, 2)).toEqual(["2025-06-15 15% of 31200 = 4680 paid 0 short 4680 late 140.4", "2025-09-15 45% of 31200 = 14040 paid 4680 short 9360 late -"]);
  });

  it("paid over what was due: nothing short, and the rest counts for the next", () => {
    const e = estimate([...year, taxPaid("2025-06-01", 20_000)], "2025-09-16");
    expect(table(e).slice(0, 3)).toEqual(["2025-06-15 15% of 31200 = 4680 paid 20000 short 0 late 0", "2025-09-15 45% of 31200 = 14040 paid 20000 short 0 late 0", "2025-12-15 75% of 31200 = 23400 paid 20000 short 3400 late -"]);
  });

  it("the safe margin: 12% by 15 Jun and 36% by 15 Sep leave a shortfall with no interest; a rupee under does not", () => {
    const safe = estimate([...year, taxPaid("2025-06-10", 3744), taxPaid("2025-09-10", 7488)], "2025-09-20");
    expect(table(safe).slice(0, 2)).toEqual(["2025-06-15 15% of 31200 = 4680 paid 3744 short 936 late 0", "2025-09-15 45% of 31200 = 14040 paid 11232 short 2808 late 0"]);
    expect(safe.instalments.slice(0, 2).map((i) => i.withinSafeMargin)).toEqual([true, true]);
    const under = estimate([...year, taxPaid("2025-06-10", 3743), taxPaid("2025-09-10", 7488)], "2025-09-20");
    expect(table(under).slice(0, 2)).toEqual(["2025-06-15 15% of 31200 = 4680 paid 3743 short 937 late 28.11", "2025-09-15 45% of 31200 = 14040 paid 11231 short 2809 late 84.27"]);
    // December has no such margin
    const december = estimate([...year, taxPaid("2025-06-10", 23_000)], "2025-12-20");
    expect(table(december)[2]).toBe("2025-12-15 75% of 31200 = 23400 paid 23000 short 400 late 12");
  });

  it("only income tax paid in the year up to the day counts as paid: not GST, not a refund, not last year's", () => {
    const e = estimate(
      [...year, taxPaid("2025-03-20", 9000), taxPaid("2025-06-01", 5000), row("bank", "WITHDRAWAL", "2025-06-02", 7000, { narration: "GST PAYMENT CPIN 25060000001" }), row("bank", "DEPOSIT", "2025-06-03", 2000, { narration: "INCOME TAX REFUND" }), taxPaid("2025-07-01", 800)],
      "2025-06-20",
    );
    expect([e.paid.total.toFixed(), e.paid.payments.map((p) => p.date), table(e)[0]]).toEqual(["5000", ["2025-06-01"], "2025-06-15 15% of 31200 = 4680 paid 5000 short 0 late 0"]);
  });

  it("under the presumptive setting: the whole in one instalment by 15 Mar, 1% when late", () => {
    const one: TaxSettings = { ...AT_30, oneInstalment: true };
    const e = estimate(year, "2025-07-01", one);
    expect(table(e)).toEqual(["2026-03-15 100% of 31200 = 31200 paid 0 short 31200 late -", "year end 2026-03-31 100% of 31200 = 31200 paid 0 short 31200 late -"]);
    expect([e.oneInstalment, next(e), e.lateInterest.toFixed()]).toEqual([true, "2026-03-15 31200", "0"]);
    const late = estimate(year, "2026-03-16", one);
    expect([table(late)[0], next(late), late.lateInterest.toFixed()]).toEqual(["2026-03-15 100% of 31200 = 31200 paid 0 short 31200 late 312", "2026-03-31 31200", "312"]);
  });
});

describe("the relief for income that cannot be foreseen", () => {
  it("a gain booked in January is not short in June, September or December: it is due by 15 March", () => {
    const e = estimate(shortGain("2026-01-10", 1_000_000), "2026-01-20");
    expect(table(e)).toEqual([
      "2025-06-15 15% of 0 = 0 paid 0 short 0 late 0",
      "2025-09-15 45% of 0 = 0 paid 0 short 0 late 0",
      "2025-12-15 75% of 0 = 0 paid 0 short 0 late 0",
      "2026-03-15 100% of 208000 = 208000 paid 0 short 208000 late -",
      "year end 2026-03-31 100% of 208000 = 208000 paid 0 short 208000 late -",
    ]);
    expect([next(e), e.lateInterest.toFixed(), e.taxAfterTds.toFixed()]).toEqual(["2026-03-15 208000", "0", "208000"]);
  });

  it("a gain counts from the instalment whose day it arose on or before, at that instalment's share", () => {
    const june = estimate(shortGain("2025-06-15", 1_000_000), "2025-12-31");
    expect(table(june).slice(0, 3)).toEqual(["2025-06-15 15% of 208000 = 31200 paid 0 short 31200 late 936", "2025-09-15 45% of 208000 = 93600 paid 0 short 93600 late 2808", "2025-12-15 75% of 208000 = 156000 paid 0 short 156000 late 4680"]);
    const dayAfter = estimate(shortGain("2025-06-16", 1_000_000), "2025-12-31");
    expect(table(dayAfter).slice(0, 3)).toEqual(["2025-06-15 15% of 0 = 0 paid 0 short 0 late 0", "2025-09-15 45% of 208000 = 93600 paid 0 short 93600 late 2808", "2025-12-15 75% of 208000 = 156000 paid 0 short 156000 late 4680"]);
  });

  it("a gain after 15 March is due by 31 March, and is not short on 15 March", () => {
    const txns = [...shortGain("2026-01-10", 1_000_000), buy("broker", "SHARE", "2026-03-02", 10, 1000), sell("broker", "SHARE", "2026-03-20", 10, 2000), taxPaid("2026-03-15", 208_000)];
    const e = estimate(txns, "2026-03-25");
    expect(table(e).slice(3)).toEqual(["2026-03-15 100% of 208000 = 208000 paid 208000 short 0 late 0", "year end 2026-03-31 100% of 210080 = 210080 paid 208000 short 2080 late -"]);
    expect(next(e)).toBe("2026-03-31 2080");
  });

  it("a dividend and its TDS follow its day; interest does not: the year's interest so far counts at every instalment", () => {
    const e = estimate([dividend("2025-10-01", 100_000, 10_000), interest("2025-11-01", 50_000)], "2025-12-31");
    // interest ₹50,000: 15,600 of tax, counted from June; the dividend's 31,200 less its 10,000 of TDS from December
    expect(table(e).slice(0, 3)).toEqual(["2025-06-15 15% of 15600 = 2340 paid 0 short 2340 late 70.2", "2025-09-15 45% of 15600 = 7020 paid 0 short 7020 late 210.6", "2025-12-15 75% of 36800 = 27600 paid 0 short 27600 late 828"]);
    // TDS on interest counts in full at every instalment, as the interest does
    const withTds = estimate([interest("2025-11-01", 50_000, 5000)], "2025-12-31");
    expect(table(withTds)[0]).toBe("2025-06-15 15% of 10600 = 1590 paid 0 short 1590 late 47.7");
  });

  it("before FY 2020-21 a dividend was not in the relief: it counts at every instalment", () => {
    const foreign = row("abroad", "DIVIDEND", "2019-12-20", 1000, { instrumentId: "USSHARE", currency: "USD" });
    const e = estimate([foreign], "2020-01-10");
    expect(table(e).slice(0, 3)).toEqual(["2019-06-15 15% of 24960 = 3744 paid 0 short 3744 late 112.32", "2019-09-15 45% of 24960 = 11232 paid 0 short 11232 late 336.96", "2019-12-15 75% of 24960 = 18720 paid 0 short 18720 late 561.6"]);
    // the same a year later is by date
    const later = estimate([row("abroad", "DIVIDEND", "2020-12-20", 1000, { instrumentId: "USSHARE", currency: "USD" })], "2021-01-10");
    expect(table(later).slice(0, 3)).toEqual(["2020-06-15 15% of 0 = 0 paid 0 short 0 late 0", "2020-09-15 45% of 0 = 0 paid 0 short 0 late 0", "2020-12-15 75% of 0 = 0 paid 0 short 0 late 0"]);
    expect(later.foreignTaxWithheld.toFixed()).toBe("0");
  });
});

describe("the ₹10,000 threshold", () => {
  it("a rupee under, after TDS: none is due, and other income is said not to be counted", () => {
    const e = estimate([interest("2025-05-01", 100_000, 21_201)], "2025-12-31");
    expect([e.taxBeforeTds.toFixed(), e.taxAfterTds.toFixed(), e.threshold!.amount.toFixed(), e.threshold!.met]).toEqual(["31200", "9999", "10000", false]);
    expect(e.codes).toEqual(["below_threshold", "other_income_not_counted"]);
    expect(table(e)).toEqual([
      "2025-06-15 15% of 9999 = 0 paid 0 short 0 late 0",
      "2025-09-15 45% of 9999 = 0 paid 0 short 0 late 0",
      "2025-12-15 75% of 9999 = 0 paid 0 short 0 late 0",
      "2026-03-15 100% of 9999 = 0 paid 0 short 0 late -",
      "year end 2026-03-31 100% of 9999 = 0 paid 0 short 0 late -",
    ]);
    expect([next(e), e.lateInterest.toFixed()]).toEqual(["none", "0"]);
  });

  it("exactly ₹10,000 after TDS: it is due", () => {
    const e = estimate([interest("2025-05-01", 100_000, 21_200)], "2025-12-31");
    expect([e.taxAfterTds.toFixed(), e.threshold!.met, e.codes, table(e)[0], next(e)]).toEqual(["10000", true, [], "2025-06-15 15% of 10000 = 1500 paid 0 short 1500 late 45", "2026-03-15 10000"]);
  });

  it("nothing at all: nothing due", () => {
    const e = estimate([], "2026-12-25");
    expect([e.fy, e.taxAfterTds.toFixed(), e.threshold!.met, next(e), e.complete]).toEqual([2026, "0", false, "none", true]);
  });
});

describe("a year the rules do not cover", () => {
  it("before FY 2017-18: the tax so far, no instalments, and a code", () => {
    const e = estimate([row("abroad", "INTEREST", "2016-05-01", 1000, { currency: "USD" })], "2016-06-30");
    expect([e.fy, e.interest.amount.toFixed(), e.instalments, e.threshold, e.next]).toEqual([2016, "80000", [], null, null]);
    expect(e.codes).toContain("outside_rules_sheet");
  });
});
