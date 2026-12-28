import { describe, expect, it } from "vitest";
import type { Account, Instrument, Transaction } from "@/core/db/schema";
import { buildAnalytics } from "@/core/analytics/context";
import { cashFlow, cashFlowTotals } from "@/core/cashflow";
import { buy, mkAccount, mkFx, mkInstrument, mkTxn } from "@/core/engine/testutil";
import { PAYOUT_MARK } from "@/core/fixedincome/paidToBank";
import { RECURRING_MARK } from "@/core/income";
import { taxLines } from "./gains";
import { investmentIncome, returnPeriodOf, returnPeriods, type IncomeYear, type InvestmentIncome } from "./income";

const bank = mkAccount({ id: "bank", type: "bank", institution: "Sample Bank" });
const card = mkAccount({ id: "card", type: "credit_card", institution: "Sample Card" });
const broker = mkAccount({ id: "broker", type: "broker", institution: "Sample Broker" });
const abroad = mkAccount({ id: "abroad", type: "broker", currency: "USD", country: "US", institution: "Sample Broker Abroad" });
const ppf = mkAccount({ id: "ppf", type: "ppf", institution: "Sample Post Office" });
const ACCOUNTS: Account[] = [bank, card, broker, abroad, ppf];

const SHARE = mkInstrument({ id: "SHARE", kind: "equity", exchange: "NSE", isin: "INE000A01011", name: "Sample Limited" });
const USSHARE = mkInstrument({ id: "USSHARE", kind: "equity", geography: "us", exchange: "US", currency: "USD", name: "Sample Inc" });
const FD = mkInstrument({ id: "FD", kind: "fd", assetClass: "debt", subClass: "FD", name: "Sample Bank FD" });
const NCD = mkInstrument({ id: "NCD", kind: "bond", assetClass: "debt", exchange: "NSE", isin: "INE000A07018", name: "Sample Finance NCD" });
const INSTRUMENTS: Instrument[] = [SHARE, USSHARE, FD, NCD];

const analytics = (transactions: Transaction[]) => buildAnalytics({ transactions, instruments: INSTRUMENTS, accounts: ACCOUNTS, prices: [], fxRates: [mkFx("USD", "INR", "2015-01-01", 80)], valuations: [] });
const incomeOf = (transactions: Transaction[], links: { outTxnId: string; inTxnId: string }[] = []): InvestmentIncome => {
  const a = analytics(transactions);
  return investmentIncome(a, taxLines(a), { links });
};
const year = (r: InvestmentIncome, fy: number): IncomeYear => {
  const y = r.years.find((x) => x.fy === fy);
  expect(y).toBeDefined();
  return y!;
};
const row = (accountId: string, type: Transaction["type"], tradeDate: string, amount: number | string, extra: Parameters<typeof mkTxn>[0] = {}) => mkTxn({ accountId, type, tradeDate, amount, ...extra });

describe("interest by who paid it", () => {
  it("an FD's maturity is counted once: its payouts are their own rows, the rest is what it paid over what was put in", () => {
    const txns = [
      buy("bank", "FD", "2025-04-10", 1, 100_000),
      row("bank", "INTEREST", "2025-07-10", 2000, { instrumentId: "FD" }),
      row("bank", "INTEREST", "2025-09-30", 350, { narration: "CREDIT INTEREST" }),
      row("bank", "MATURITY", "2026-01-10", 108_000, { instrumentId: "FD", quantity: 1 }),
    ];
    const r = incomeOf(txns);
    const y = year(r, 2025);
    expect([y.interest.total.toFixed(), y.interest.atMaturity.toFixed()]).toEqual(["10350", "8000"]);
    expect(y.interest.payers.map((p) => [p.kind, p.instrumentKey, p.accountId, p.amount.toFixed(), p.atMaturity.toFixed(), p.rows, p.reasons])).toEqual([
      ["instrument", "name:Sample Bank FD", "bank", "10000", "8000", 2, ["fd_interest_at_maturity"]],
      ["account", null, "bank", "350", "0", 1, []],
    ]);
    // one entry a row: the payout, the bank's own interest, the maturity; no row twice
    expect(r.entries.map((e) => [e.date, e.amount.toFixed(), e.atMaturity])).toEqual([
      ["2025-07-10", "2000", false],
      ["2025-09-30", "350", false],
      ["2026-01-10", "8000", true],
    ]);
    // Cash flow counts the maturity as money taken out of investments and none of it as interest: the two differ by exactly that
    const a = analytics(txns);
    const flow = cashFlowTotals(cashFlow({ accounts: ACCOUNTS, transactions: txns, links: [], marks: {}, rate: (c, d) => a.ctx.fx.rate(c, "INR", d) }).entries, "2025-04-01", "2026-03-31");
    expect(flow.interest.toFixed()).toBe("2350");
    expect(y.interest.total.minus(flow.interest).toFixed()).toBe(y.interest.atMaturity.toFixed());
    expect(y.reasons).toEqual(["fd_interest_at_maturity"]);
  });

  it("gives each year's interest again with a deposit's interest in the years it was earned, and counts the deposits a year has nothing paid for", () => {
    const OPEN = mkInstrument({ id: "OPEN", kind: "fd", assetClass: "debt", subClass: "FD", name: "Sample Bank FD 2" });
    const a = buildAnalytics({
      transactions: [
        // 1,00,000 for three years, 24,000 over it at the close; a savings credit in each year so each year is there
        buy("bank", "FD", "2022-04-01", 1, 100_000),
        row("bank", "INTEREST", "2022-09-30", 100, { narration: "CREDIT INTEREST" }),
        row("bank", "INTEREST", "2023-09-30", 100, { narration: "CREDIT INTEREST" }),
        row("bank", "INTEREST", "2024-09-30", 100, { narration: "CREDIT INTEREST" }),
        row("bank", "MATURITY", "2025-03-31", 124_000, { instrumentId: "FD", quantity: 1 }),
        // a deposit that has paid nothing yet
        buy("bank", "OPEN", "2023-11-06", 1, 45_000),
      ],
      instruments: [...INSTRUMENTS, OPEN],
      accounts: ACCOUNTS,
      prices: [],
      fxRates: [],
      valuations: [],
    });
    const r = investmentIncome(a, taxLines(a), { links: [] });
    const [y22, y23, y24] = [year(r, 2022), year(r, 2023), year(r, 2024)];
    // as the Tax page counts it: all 24,000 in the year it was paid
    expect([y22, y23, y24].map((y) => y.interest.total.toFixed())).toEqual(["100", "100", "24100"]);
    // by the year earned: the same money over the three years, more in the later ones, adding up to the same
    const earned = [y22, y23, y24].map((y) => y.interest.byYearEarned);
    expect(earned.reduce((acc, v) => acc.plus(v)).toFixed(2)).toBe("24300.00");
    expect(earned[0]!.gt(7400) && earned[0]!.lt(7600)).toBe(true);
    expect(earned[1]!.gt(earned[0]!) && earned[2]!.gt(earned[1]!)).toBe(true);
    // the open deposit stood in 2023-24 and 2024-25 with nothing paid; the matured one is covered in every year
    expect([y22, y23, y24].map((y) => [y.interest.depositsUnpaid.count, y.interest.depositsUnpaid.putIn.toFixed()])).toEqual([[0, "0"], [1, "45000"], [1, "45000"]]);
  });

  it("an FD's interest is in the year it matured; tax taken off at maturity is TDS and the interest is gross of it", () => {
    const r = incomeOf([buy("bank", "FD", "2024-05-01", 1, 50_000), row("bank", "MATURITY", "2025-05-01", 54_000, { instrumentId: "FD", quantity: 1, taxes: 400 })]);
    expect(r.years.map((y) => [y.fy, y.interest.total.toFixed(), y.tds.byKind.interest.toFixed()])).toEqual([[2025, "4000", "400"]]);
  });

  it("interest the ledger has gross with its TDS: the gross counts, the TDS is listed by payer and kind", () => {
    const r = incomeOf([row("bank", "INTEREST", "2025-06-30", 5000, { instrumentId: "NCD", taxes: 500 }), row("bank", "INTEREST", "2025-12-31", 5000, { instrumentId: "NCD", taxes: 500 }), row("bank", "COUPON", "2025-08-01", 700, { instrumentId: "FD" })]);
    const y = year(r, 2025);
    expect(y.interest.payers.map((p) => [p.instrumentKey, p.amount.toFixed(), p.tds.toFixed(), p.asReceived.toFixed(), p.reasons])).toEqual([
      ["INE000A07018", "10000", "1000", "0", []],
      ["name:Sample Bank FD", "700", "0", "0", []],
    ]);
    expect([y.tds.total.toFixed(), y.tds.byKind.interest.toFixed(), y.tds.byPayer.map((p) => [p.kind, p.instrumentId, p.amount.toFixed()])]).toEqual(["1000", "1000", [["interest", "NCD", "1000"]]]);
  });

  it("interest the app typed from a holding's terms, or because a coupon recurs, is booked as it arrived: the net, and a code, never a gross", () => {
    const r = incomeOf([
      row("bank", "INTEREST", "2025-06-30", 4500, { instrumentId: "NCD", raw: { [PAYOUT_MARK]: "NCD" } }),
      row("bank", "INTEREST", "2025-12-31", 4500, { instrumentId: "NCD", raw: { [RECURRING_MARK]: "NCD" } }),
      // a report's line, matched since: gross with its tax, as known as any
      row("bank", "INTEREST", "2026-03-20", 5000, { instrumentId: "NCD", taxes: 500 }),
    ]);
    const y = year(r, 2025);
    expect(y.interest.payers.map((p) => [p.amount.toFixed(), p.asReceived.toFixed(), p.tds.toFixed(), p.reasons])).toEqual([["14000", "9000", "500", ["interest_booked_as_received"]]]);
    expect([y.interest.asReceived.toFixed(), y.reasons]).toEqual(["9000", ["interest_booked_as_received"]]);
    expect(r.entries.map((e) => e.asReceived)).toEqual([true, true, false]);
  });

  it("interest inside PPF is kept apart; interest in another currency is at the app's rate, and says so", () => {
    const r = incomeOf([row("ppf", "INTEREST", "2026-03-31", 30_000), row("abroad", "INTEREST", "2025-08-01", 10, { currency: "USD" }), row("bank", "INTEREST", "2025-08-02", 5, { currency: "EUR" })]);
    const y = year(r, 2025);
    expect([y.interest.total.toFixed(), y.interest.retirement.toFixed(), y.interest.foreign.toFixed(), y.interest.payers.length]).toEqual(["800", "30000", "800", 1]);
    expect(y.interest.payers[0]).toMatchObject({ kind: "account", accountId: "abroad", foreign: true, reasons: ["fx_conversion_rule"] });
    // no rate for the third: left out, and said
    expect(r.unconverted).toHaveLength(1);
    expect(y.reasons.sort()).toEqual(["exchange_rate", "fx_conversion_rule", "retirement_interest_apart"]);
  });
});

describe("dividends by the five periods the return asks for", () => {
  it("the periods of a year, and the one a day falls in", () => {
    expect(returnPeriods(2025)).toEqual([
      { from: "2025-04-01", to: "2025-06-15" },
      { from: "2025-06-16", to: "2025-09-15" },
      { from: "2025-09-16", to: "2025-12-15" },
      { from: "2025-12-16", to: "2026-03-15" },
      { from: "2026-03-16", to: "2026-03-31" },
    ]);
    expect(["2025-04-01", "2025-06-15", "2025-06-16", "2025-09-15", "2025-09-16", "2025-12-15", "2025-12-16", "2025-12-31", "2026-01-01", "2026-03-15", "2026-03-16", "2026-03-31", "2026-04-01"].map(returnPeriodOf)).toEqual([0, 0, 1, 1, 2, 2, 3, 3, 3, 3, 4, 4, 0]);
  });

  it("a dividend on each boundary day goes to the period that day closes or opens", () => {
    const days: [string, number][] = [
      ["2025-06-15", 1],
      ["2025-06-16", 20],
      ["2025-09-15", 300],
      ["2025-09-16", 4000],
      ["2025-12-15", 50_000],
      ["2025-12-16", 600_000],
      ["2026-03-15", 7_000_000],
      ["2026-03-16", 80_000_000],
      ["2026-03-31", 900_000_000],
      ["2026-04-01", 5],
    ];
    const r = incomeOf(days.map(([day, amount]) => row("bank", "DIVIDEND", day, amount, { instrumentId: "SHARE" })));
    expect(year(r, 2025).dividends.periods.map((p) => p.indian.toFixed())).toEqual(["1", "320", "54000", "7600000", "980000000"]);
    expect(year(r, 2025).dividends.indian.toFixed()).toBe("987654321");
    expect(year(r, 2026).dividends.periods.map((p) => p.indian.toFixed())).toEqual(["5", "0", "0", "0", "0"]);
  });

  it("Indian and foreign apart: a foreign dividend's tax is withheld abroad, an Indian one's is TDS; a registrar's rounding is neither", () => {
    const r = incomeOf([
      row("bank", "DIVIDEND", "2025-07-01", 12_000, { instrumentId: "SHARE", taxes: 1200 }),
      row("abroad", "DIVIDEND", "2025-07-02", 100, { instrumentId: "USSHARE", currency: "USD", taxes: 25 }),
      // with no instrument, the currency says where it is from
      row("abroad", "DIVIDEND", "2025-10-01", 10, { currency: "USD" }),
      // 37.28 paid as 37: the 28 paise are booked as taxes, and are no TDS
      row("bank", "DIVIDEND", "2025-07-03", "37.28", { instrumentId: "SHARE", taxes: "0.28" }),
    ]);
    const y = year(r, 2025);
    expect([y.dividends.indian.toFixed(), y.dividends.foreign.toFixed(), y.dividends.foreignTaxWithheld.toFixed(), y.roundingKept.toFixed()]).toEqual(["12037.28", "8800", "2000", "0.28"]);
    expect(y.dividends.periods.map((p) => [p.indian.toFixed(), p.foreign.toFixed()])).toEqual([["0", "0"], ["12037.28", "8000"], ["0", "800"], ["0", "0"], ["0", "0"]]);
    expect([y.tds.total.toFixed(), y.tds.byKind.dividend.toFixed(), y.tds.byKind.interest.toFixed()]).toEqual(["1200", "1200", "0"]);
    expect(y.reasons).toEqual(["fx_conversion_rule"]);
  });

  it("an Indian dividend received before 1 Apr 2020 is kept apart; a foreign one of the same day counts; over ₹10 lakh of them is not sure", () => {
    const r = incomeOf([
      row("bank", "DIVIDEND", "2020-03-31", 500, { instrumentId: "SHARE" }),
      row("abroad", "DIVIDEND", "2020-03-31", 10, { instrumentId: "USSHARE", currency: "USD" }),
      row("bank", "DIVIDEND", "2020-04-01", 700, { instrumentId: "SHARE" }),
      row("bank", "DIVIDEND", "2018-08-01", 1_000_001, { instrumentId: "SHARE" }),
    ]);
    expect(r.years.map((y) => [y.fy, y.dividends.indian.toFixed(), y.dividends.foreign.toFixed(), y.dividends.exemptBefore2020.toFixed(), y.reasons])).toEqual([
      [2018, "0", "0", "1000001", ["dividends_exempt_before_2020", "dividends_over_10_lakh_before_2020"]],
      [2019, "0", "800", "500", ["dividends_exempt_before_2020", "fx_conversion_rule"]],
      [2020, "700", "0", "0", []],
    ]);
  });
});

describe("TDS recorded in the ledger, by kind", () => {
  it("a bank's own TDS line, a broker's; a charge that is a tax of another kind is none", () => {
    const r = incomeOf([
      row("bank", "TAX", "2025-06-30", 130, { narration: "TDS ON INTEREST" }),
      row("broker", "TAX", "2025-07-01", 60, { narration: "TDS deducted" }),
      // taken in a currency the app has no rate of
      row("abroad", "TAX", "2025-07-01", 12, { currency: "SEK", narration: "TDS on a dividend" }),
      row("broker", "TAX", "2025-07-02", 900, { narration: "Securities Transaction Tax" }),
      row("broker", "FEE", "2025-05-04", 15, { narration: "Trading fee" }),
    ]);
    const y = year(r, 2025);
    expect(Object.fromEntries(Object.entries(y.tds.byKind).map(([k, v]) => [k, v.toFixed()]))).toMatchObject({ interest: "130", dividend: "0", other: "60" });
    expect([y.tds.total.toFixed(), y.tds.unvalued, y.reasons]).toEqual(["190", 1, ["tds_not_valued"]]);
    expect(y.tds.byPayer.map((p) => [p.kind, p.accountId, p.amount.toFixed()])).toEqual([
      ["interest", "bank", "130"],
      ["other", "broker", "60"],
    ]);
    // the bank's TDS line is tax deducted, not tax the owner paid
    expect(y.taxPaid.payments).toEqual([]);
  });
});

describe("tax the owner paid", () => {
  it("income tax from the bank or by card, by date; GST and refunds apart; a bank's charge is not tax", () => {
    const r = incomeOf([
      row("bank", "WITHDRAWAL", "2025-06-14", 20_000, { narration: "CBDT TAX PAYMENT ADVANCE TAX" }),
      row("bank", "WITHDRAWAL", "2025-12-15", 45_000, { narration: "NETBANKING INCOME TAX CHALLAN" }),
      row("card", "CARD_SPEND", "2026-03-10", 9000, { narration: "INCOME TAX DEPARTMENT MUMBAI" }),
      row("bank", "WITHDRAWAL", "2025-07-20", 18_000, { narration: "GST PAYMENT CPIN 25070000001" }),
      row("bank", "DEPOSIT", "2025-08-05", 3200, { narration: "INCOME TAX REFUND AY 2025-26" }),
      row("bank", "FEE", "2025-08-06", 118, { narration: "SMS CHARGES INCL GST" }),
      row("bank", "WITHDRAWAL", "2025-08-07", 5000, { narration: "UPI/A PERSON/advance tax share" }),
    ]);
    const y = year(r, 2025);
    expect(y.taxPaid.payments.map((p) => [p.date, p.accountId, p.amount.toFixed()])).toEqual([
      ["2025-06-14", "bank", "20000"],
      ["2025-12-15", "bank", "45000"],
      ["2026-03-10", "card", "9000"],
    ]);
    expect([y.taxPaid.incomeTax.toFixed(), y.taxPaid.incomeTaxRefunds.toFixed(), y.taxPaid.gst.toFixed(), y.reasons]).toEqual(["74000", "3200", "18000", ["tax_payment_year_not_known"]]);
    expect(r.taxPaid.map((p) => `${p.what}${p.refund ? " refund" : ""}`)).toEqual(["income_tax", "gst", "income_tax refund", "income_tax", "income_tax"]);
  });

  it("is what Cash flow counts as tax: income tax paid − refunds + GST is its figure for the year", () => {
    const txns = [
      row("bank", "WITHDRAWAL", "2025-06-14", 20_000, { narration: "CBDT TAX PAYMENT" }),
      row("bank", "WITHDRAWAL", "2025-07-20", 18_000, { narration: "GST PAYMENT CPIN 25070000001" }),
      row("bank", "DEPOSIT", "2025-08-05", 3200, { narration: "INCOME TAX REFUND" }),
    ];
    const a = analytics(txns);
    const y = year(investmentIncome(a, taxLines(a), { links: [] }), 2025);
    const flow = cashFlowTotals(cashFlow({ accounts: ACCOUNTS, transactions: txns, links: [], marks: {}, rate: () => null }).entries, "2025-04-01", "2026-03-31");
    expect(y.taxPaid.incomeTax.minus(y.taxPaid.incomeTaxRefunds).plus(y.taxPaid.gst).toFixed()).toBe(flow.tax.toFixed());
  });
});

describe("the years", () => {
  it("every financial year from the first with anything to the last, empty ones too; rewards are kept apart", () => {
    const r = incomeOf([row("bank", "INTEREST", "2022-05-01", 100), row("broker", "REWARD", "2024-06-01", 250, { instrumentId: "SHARE", quantity: 5 }), row("bank", "DIVIDEND", "2025-05-01", 40, { instrumentId: "SHARE" })]);
    expect(r.years.map((y) => [y.fy, y.interest.total.toFixed(), y.dividends.indian.toFixed(), y.rewards.amount.toFixed(), y.reasons])).toEqual([
      [2022, "100", "0", "0", []],
      [2023, "0", "0", "0", []],
      [2024, "0", "0", "250", ["rewards_apart"]],
      [2025, "0", "40", "0", []],
    ]);
    expect(incomeOf([]).years).toEqual([]);
  });
});
