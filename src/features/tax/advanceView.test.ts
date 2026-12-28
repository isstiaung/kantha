import { describe, expect, it } from "vitest";
import type { Account, Instrument, Transaction } from "@/core/db/schema";
import { buildAnalytics } from "@/core/analytics/context";
import { buy, mkAccount, mkInstrument, mkTxn, sell } from "@/core/engine/testutil";
import { D } from "@/core/model/decimal";
import { ADVANCE_TAX_SECTIONS, DEFAULT_TAX_SETTINGS, advanceTax, type AdvanceTaxEstimate, type TaxSettings } from "@/core/tax";
import { en, placeholders } from "@/strings";
import {
  ADVANCE_TAX_CAVEATS,
  ADVANCE_TAX_CODES,
  actText,
  advanceCaveatText,
  advanceCodeText,
  amountsAre,
  dueTexts,
  instalmentRows,
  nextText,
  noteCaveats,
  otherCodes,
  sectionTexts,
  soFarRows,
  tdsKindsText,
} from "./advanceView";

const bank = mkAccount({ id: "bank", type: "bank", institution: "Sample Bank" });
const broker = mkAccount({ id: "broker", type: "broker", institution: "Sample Broker" });
const ACCOUNTS: Account[] = [bank, broker];
const SHARE = mkInstrument({ id: "SHARE", kind: "equity", exchange: "NSE", isin: "INE000A01011", name: "Sample Limited" });
const DEBTMF = mkInstrument({ id: "DEBTMF", kind: "mf", assetClass: "debt", subClass: "Debt fund", isin: "INF000A01AB9", name: "Sample Corporate Bond Fund" });
const INSTRUMENTS: Instrument[] = [SHARE, DEBTMF];

const AT_30: TaxSettings = { ...DEFAULT_TAX_SETTINGS, slabRate: D(30) };
const estimate = (transactions: Transaction[], day: string, settings: TaxSettings = AT_30): AdvanceTaxEstimate =>
  advanceTax(buildAnalytics({ transactions, instruments: INSTRUMENTS, accounts: ACCOUNTS, prices: [], fxRates: [], valuations: [] }), day, settings, { links: [] });
const row = (accountId: string, type: Transaction["type"], tradeDate: string, amount: number, extra: Parameters<typeof mkTxn>[0] = {}) => mkTxn({ accountId, type, tradeDate, amount, ...extra });
const interest = (day: string, amount: number, taxes = 0) => row("bank", "INTEREST", day, amount, { narration: "CREDIT INTEREST", taxes });
const dividend = (day: string, amount: number, taxes = 0) => row("bank", "DIVIDEND", day, amount, { instrumentId: "SHARE", taxes });
const taxPaid = (day: string, amount: number) => row("bank", "WITHDRAWAL", day, amount, { narration: "CBDT TAX PAYMENT" });
/** A sentence with nothing left to fill in, and not the key itself. */
const worded = (text: string): boolean => /\s/.test(text) && text.endsWith(".") && !text.startsWith("tax.") && placeholders(text).length === 0;

describe("advance tax: what a figure may be shown as", () => {
  const income = [interest("2026-05-10", 100_000), dividend("2026-08-10", 10_000)];

  it("with the slab rate set and tax due: amounts as they are, and the next instalment to pay", () => {
    const e = estimate([...income, taxPaid("2026-06-10", 3_000)], "2026-10-01");
    expect([amountsAre(e), e.complete, e.threshold?.met]).toEqual(["known", true, true]);
    expect(soFarRows(e).map((r) => [r.what, r.amount.toFixed(), r.tax?.toFixed() ?? null, r.slabLeftOut.toFixed()])).toEqual([
      ["gains", "0", "0", "0"],
      ["interest", "100000", "31200", "0"],
      ["dividends", "10000", "3120", "0"],
    ]);
    expect(instalmentRows(e).map((i) => `${i.due} ${i.kind} ${i.state}`)).toEqual([
      "2026-06-15 instalment passed",
      "2026-09-15 instalment passed",
      "2026-12-15 instalment next",
      "2027-03-15 instalment coming",
      "2027-03-31 year_end coming",
    ]);
    expect(dueTexts(e)).toEqual(["Advance tax is due on this income: the tax after TDS is ₹34,320, and advance tax is due once the year's tax after TDS is ₹10,000 or more."]);
    // 75% of 34320 = 25740, less the 3000 paid
    expect(nextText(e)).toBe("Next: pay ₹22,740 by 15 Dec 2026");
  });

  it("with no slab rate: the amounts are there, their tax is not, and a zero is never shown as the answer", () => {
    const e = estimate(income, "2026-10-01", DEFAULT_TAX_SETTINGS);
    expect([amountsAre(e), e.complete, e.threshold?.met, e.codes]).toEqual(["unknown", false, false, ["slab_rate_not_set", "below_threshold", "other_income_not_counted"]]);
    expect(soFarRows(e).map((r) => [r.what, r.amount.toFixed(), r.tax?.toFixed() ?? null])).toEqual([
      ["gains", "0", "0"],
      ["interest", "100000", null],
      ["dividends", "10000", null],
    ]);
    expect(dueTexts(e)).toEqual([
      "Whether advance tax is due on this income cannot be said until your slab rate is set. The tax counted so far, after TDS, is ₹0, under the ₹10,000 from which advance tax is due, but the tax on what is taxed at your slab rate is not in it.",
      "Your other income is not counted. With it the year's tax after TDS may reach ₹10,000, and then advance tax is due.",
    ]);
    expect([nextText(e), instalmentRows(e).filter((i) => i.state === "next")]).toEqual([null, []]);
    // said beside the figures and in the threshold's sentence, not again in the notes
    expect(otherCodes(e)).toEqual([]);
  });

  it("a flat-rate gain over the threshold with no slab rate: a floor, with the slab-rate part named", () => {
    const rows = [
      // a short-term gain of 100000 on a listed share: 20% and cess whatever the slab rate
      buy("broker", "SHARE", "2026-05-01", 100, 1000),
      sell("broker", "SHARE", "2026-05-20", 100, 2000),
      // a gain of 5000 on a debt fund, at the slab rate
      buy("broker", "DEBTMF", "2026-05-01", 100, 100),
      sell("broker", "DEBTMF", "2026-05-20", 100, 150),
      interest("2026-05-10", 50_000),
    ];
    const e = estimate(rows, "2026-07-01", DEFAULT_TAX_SETTINGS);
    expect([amountsAre(e), e.complete, e.threshold?.met]).toEqual(["floor", false, true]);
    expect(soFarRows(e).map((r) => [r.what, r.amount.toFixed(), r.tax?.toFixed() ?? null, r.slabLeftOut.toFixed()])).toEqual([
      ["gains", "105000", "20800", "5000"],
      ["interest", "50000", null, "0"],
      ["dividends", "0", "0", "0"],
    ]);
    expect(dueTexts(e)).toEqual(["Advance tax is due on this income: even without the tax at your slab rate, the tax after TDS is ₹20,800, and advance tax is due once the year's tax after TDS is ₹10,000 or more."]);
    expect(nextText(e)).toBe("Next: pay at least ₹9,360 by 15 Sep 2026");
  });

  it("everything counted and under the threshold: nil, said as nil; an empty year the same", () => {
    const small = estimate([interest("2026-05-10", 10_000)], "2026-10-01");
    expect([amountsAre(small), small.complete, small.threshold?.met, nextText(small)]).toEqual(["nil", true, false, null]);
    expect(dueTexts(small)).toEqual([
      "On what is counted here, the tax after TDS is ₹3,120, under the ₹10,000 from which advance tax is due, so none is due on this income alone.",
      "Your other income is not counted. With it the year's tax after TDS may reach ₹10,000, and then advance tax is due.",
    ]);
    // nothing at all, and no settings: nothing needs a rate, so it is complete and nil
    const empty = estimate([], "2026-10-01", DEFAULT_TAX_SETTINGS);
    expect([amountsAre(empty), empty.complete, soFarRows(empty).map((r) => r.tax?.toFixed() ?? null), tdsKindsText(empty), empty.paid.payments]).toEqual(["nil", true, ["0", "0", "0"], null, []]);
  });

  it("everything paid up: nothing more to pay by the next day", () => {
    const e = estimate([interest("2026-05-10", 100_000), taxPaid("2026-06-10", 31_200)], "2026-10-01");
    expect(nextText(e)).toBe("Next: nothing more to pay by 15 Dec 2026, on what is known today");
  });

  it("a year the rules do not cover has no instalments and says so", () => {
    const e = estimate([interest("2016-05-10", 100_000)], "2016-10-01");
    expect([amountsAre(e), e.instalments, e.threshold]).toEqual(["unknown", [], null]);
    expect(dueTexts(e)).toEqual(["The app has no advance-tax rules for FY 2016-17, so it shows no instalments."]);
    expect(otherCodes(e).map((c) => advanceCodeText(c, e))).toEqual(["The rules the app follows have no instalments or no cess for FY 2016-17, so part of this estimate is missing."]);
  });

  it("lists what TDS was cut on, only the kinds there are", () => {
    const e = estimate([interest("2026-05-10", 100_000, 10_000), dividend("2026-08-10", 10_000, 1_000)], "2026-10-01");
    expect(tdsKindsText(e)).toBe("₹10,000 on interest and ₹1,000 on dividends");
  });
});

describe("advance tax: every code, caveat and section in words", () => {
  const e2026 = estimate([interest("2026-05-10", 100_000)], "2026-10-01");
  const e2025 = estimate([interest("2025-05-10", 100_000)], "2025-10-01");

  it("has a sentence for every code and every caveat, with nothing left to fill in", () => {
    for (const e of [e2025, e2026]) {
      expect(ADVANCE_TAX_CODES.filter((c) => !worded(advanceCodeText(c, e)))).toEqual([]);
      expect(ADVANCE_TAX_CAVEATS.filter((c) => !worded(advanceCaveatText(c, e)))).toEqual([]);
    }
    // and no text for a code the module no longer gives
    expect(Object.keys(en.tax.advance.codes).sort()).toEqual([...ADVANCE_TAX_CODES].sort());
    expect(Object.keys(en.tax.advance.caveats).sort()).toEqual([...ADVANCE_TAX_CAVEATS].sort());
    // the scope is the banner at the top and the reading of payments is beside the payments; every other caveat is in the notes
    expect(noteCaveats(e2026)).toEqual(ADVANCE_TAX_CAVEATS.filter((c) => c !== "investment_income_only" && c !== "payments_taken_as_advance_tax"));
  });

  it("gives the section numbers of the Act in force for the year", () => {
    expect(advanceCaveatText("late_interest_is_estimate", e2025)).toContain("(section 234C)");
    expect(advanceCaveatText("late_interest_is_estimate", e2026)).toContain("(section 425(1))");
    expect(advanceCaveatText("shortfall_interest_not_estimated", e2026)).toContain("(section 424)");
    expect([actText(e2025), actText(e2026)]).toEqual(["Income-tax Act, 1961", "Income-tax Act, 2025"]);
    const texts = sectionTexts(e2026);
    expect(texts).toHaveLength(Object.keys(ADVANCE_TAX_SECTIONS).length);
    expect(texts.slice(0, 2)).toEqual(["when advance tax is due: 404", "the instalments: 408(1)"]);
    expect(sectionTexts(e2025).slice(0, 2)).toEqual(["when advance tax is due: 208", "the instalments: 211"]);
    expect(texts.filter((x) => placeholders(x).length > 0 || x.startsWith("tax."))).toEqual([]);
  });
});
