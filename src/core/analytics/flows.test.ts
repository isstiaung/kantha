import { describe, it, expect } from "vitest";
import type { EngineInput } from "@/core/engine/valuation";
import { buy, deposit, mkAccount, mkFx, mkInstrument, mkPrice, mkTxn, mkValuation, sell, withdrawal } from "@/core/engine/testutil";
import { buildAnalytics } from "./context";
import { extractFlows, toCashFlows, type FlowExtraction } from "./flows";
import type { Scope } from "./scope";

const hdfc = mkAccount({ id: "hdfc", type: "bank" });
const zerodha = mkAccount({ id: "zerodha", type: "broker" });
const hdfcsec = mkAccount({ id: "hdfcsec", type: "broker" });
const indmoney = mkAccount({ id: "indmoney", type: "broker", currency: "USD", country: "US" });
const epf = mkAccount({ id: "epf", type: "epf" });
const INFY = mkInstrument({ id: "INFY", assetClass: "equity", geography: "india" });
const GOLD = mkInstrument({ id: "GOLD", kind: "etf", assetClass: "gold", geography: "india" });

function input(partial: Partial<EngineInput>): EngineInput {
  return { transactions: [], instruments: [INFY, GOLD], accounts: [hdfc, zerodha, hdfcsec, indmoney, epf], prices: [], fxRates: [], valuations: [], ...partial };
}

/** [date, amountInr] pairs, chronological, for compact assertions. */
function table(x: FlowExtraction): [string, string][] {
  return x.flows.map((f) => [f.date, f.amountInr.toFixed()]);
}

// The worked scenario: salary lands in the bank, 50k moves to Zerodha, INFY is bought, pays a dividend, is
// partly sold; 20k is withdrawn; 8,300 goes to INDmoney as 100 USD (ledger FX 83); FX later 84.
const scenario = input({
  transactions: [
    deposit("hdfc", "2024-01-01", 100000),
    withdrawal("hdfc", "2024-01-02", 50000),
    deposit("zerodha", "2024-01-02", 50000),
    buy("zerodha", "INFY", "2024-01-03", 10, 1400),
    mkTxn({ accountId: "zerodha", instrumentId: "INFY", type: "DIVIDEND", tradeDate: "2024-02-01", amount: 500, taxes: 50 }),
    sell("zerodha", "INFY", "2024-03-01", 5, 1600, { fees: 10 }),
    withdrawal("zerodha", "2024-03-05", 20000),
    withdrawal("zerodha", "2024-03-10", 8300),
    deposit("indmoney", "2024-03-10", 100, { currency: "USD", fxRateToInr: 83 }),
  ],
  prices: [mkPrice("INFY", "2024-03-28", 1500)],
  fxRates: [mkFx("USD", "INR", "2024-03-01", 84)],
});

describe("extractFlows", () => {
  const a = buildAnalytics(scenario);
  const from = "2023-12-31";
  const to = "2024-03-31";

  it("portfolio: only money crossing into/out of investment accounts; internal transfers net to zero by date", () => {
    const x = extractFlows(a, { kind: "portfolio" }, from, to);
    expect(table(x)).toEqual([
      ["2024-01-02", "-50000"],
      ["2024-03-05", "20000"],
      ["2024-03-10", "-8300"],
      ["2024-03-10", "8300"],
    ]);
    expect(x.startValueInr.toFixed()).toBe("0");
    // INFY 5 × 1500 + zerodha cash (50000 − 14000 + 450 + 7990 − 20000 − 8300) + 100 USD × 84
    expect(x.endValueInr.toFixed()).toBe("32040");
    expect(x.netContributionInr.toFixed()).toBe("30000");
    expect(x.gainInr.toFixed()).toBe("2040"); // 1490 INFY + 450 dividend + 100 FX
    const cf = toCashFlows(x);
    expect(cf[0]).toMatchObject({ date: "2024-01-02" }); // zero opening value omitted
    expect(cf[cf.length - 1]!.amount.toFixed()).toBe("32040");
    expect(x.unconverted).toHaveLength(0);
  });

  it("account: deposits and withdrawals of that account; trades, dividends and fees are internal", () => {
    const x = extractFlows(a, { kind: "account", accountId: "zerodha" }, from, to);
    expect(table(x)).toEqual([
      ["2024-01-02", "-50000"],
      ["2024-03-05", "20000"],
      ["2024-03-10", "8300"],
    ]);
    expect(x.endValueInr.toFixed()).toBe("23640");
    expect(x.gainInr.toFixed()).toBe("1940");
  });

  it("bank account scope sees its own flows even though it is outside the portfolio", () => {
    const x = extractFlows(a, { kind: "account", accountId: "hdfc" }, from, to);
    expect(table(x)).toEqual([["2024-01-01", "-100000"], ["2024-01-02", "50000"]]);
  });

  it("instrument: BUY out of pocket, dividend and sale proceeds back, closing value marked to market", () => {
    const x = extractFlows(a, { kind: "instrument", instrumentId: "INFY" }, from, to);
    expect(table(x)).toEqual([
      ["2024-01-03", "-14000"],
      ["2024-02-01", "450"],
      ["2024-03-01", "7990"],
    ]);
    expect(x.endValueInr.toFixed()).toBe("7500");
    expect(x.gainInr.toFixed()).toBe("1940");
    expect(x.warnings).toHaveLength(0);
  });

  it("asset class: equity sees trades; cash sees the mirror image plus external money", () => {
    const eq = extractFlows(a, { kind: "assetClass", assetClass: "equity" }, from, to);
    expect(table(eq)).toEqual([
      ["2024-01-03", "-14000"],
      ["2024-02-01", "450"],
      ["2024-03-01", "7990"],
    ]);
    const cash = extractFlows(a, { kind: "assetClass", assetClass: "cash" }, from, to);
    expect(table(cash)).toEqual([
      ["2024-01-02", "-50000"],
      ["2024-01-03", "14000"],
      ["2024-02-01", "-450"],
      ["2024-03-01", "-7990"],
      ["2024-03-05", "20000"],
      ["2024-03-10", "-8300"],
      ["2024-03-10", "8300"],
    ]);
    expect(cash.endValueInr.toFixed()).toBe("24540"); // 16140 + 8400
    expect(cash.gainInr.toFixed()).toBe("100"); // only the FX move on the USD balance
  });

  it("geography: the USD deposit is a `us` flow because the account is in the US", () => {
    const us = extractFlows(a, { kind: "geography", geography: "us" }, from, to);
    expect(table(us)).toEqual([["2024-03-10", "-8300"]]);
    expect(us.endValueInr.toFixed()).toBe("8400");
  });

  it("window is (from, to]: flows on `from` are in the opening value, flows after `to` are ignored", () => {
    const x = extractFlows(a, { kind: "account", accountId: "zerodha" }, "2024-01-02", "2024-03-04");
    expect(table(x)).toEqual([]);
    expect(x.startValueInr.toFixed()).toBe("50000");
  });
});

describe("extractFlows edge cases", () => {
  it("in-kind transfer between two portfolio accounts nets to zero for the portfolio, is a flow for each account", () => {
    const a = buildAnalytics(
      input({
        transactions: [
          buy("zerodha", "INFY", "2024-01-03", 10, 1400),
          mkTxn({ accountId: "zerodha", instrumentId: "INFY", type: "WITHDRAWAL", tradeDate: "2024-02-01", quantity: 10, amount: 15000 }),
          mkTxn({ accountId: "hdfcsec", instrumentId: "INFY", type: "DEPOSIT", tradeDate: "2024-02-01", quantity: 10, amount: 15000 }),
        ],
        prices: [mkPrice("INFY", "2024-02-01", 1500)],
      }),
    );
    const p = extractFlows(a, { kind: "portfolio" }, "2023-12-31", "2024-02-28");
    // same-day order follows the ledger's canonical order (inflows before outflows)
    expect(table(p)).toEqual([["2024-02-01", "-15000"], ["2024-02-01", "15000"]]);
    expect(table(extractFlows(a, { kind: "account", accountId: "zerodha" }, "2023-12-31", "2024-02-28"))).toEqual([["2024-02-01", "15000"]]);
    expect(table(extractFlows(a, { kind: "account", accountId: "hdfcsec" }, "2023-12-31", "2024-02-28"))).toEqual([["2024-02-01", "-15000"]]);
    // instrument across accounts: the transfer is a matched pair on one day, so it nets to zero once collapsed by date
    const inst = extractFlows(a, { kind: "instrument", instrumentId: "INFY" }, "2023-12-31", "2024-02-28");
    expect(table(inst)).toEqual([["2024-01-03", "-14000"], ["2024-02-01", "-15000"], ["2024-02-01", "15000"]]);
    expect(inst.netContributionInr.toFixed()).toBe("14000");
  });

  it("in-kind rows without an amount are valued at quantity × price on the day", () => {
    const a = buildAnalytics(
      input({
        transactions: [mkTxn({ accountId: "hdfcsec", instrumentId: "INFY", type: "DEPOSIT", tradeDate: "2024-02-01", quantity: 10, amount: 0 })],
        prices: [mkPrice("INFY", "2024-01-30", 1500)],
      }),
    );
    const x = extractFlows(a, { kind: "account", accountId: "hdfcsec" }, "2023-12-31", "2024-02-28");
    expect(table(x)).toEqual([["2024-02-01", "-15000"]]);
    const noPrice = buildAnalytics(input({ transactions: [mkTxn({ accountId: "hdfcsec", instrumentId: "INFY", type: "DEPOSIT", tradeDate: "2024-02-01", quantity: 10, amount: 0 })] }));
    const y = extractFlows(noPrice, { kind: "account", accountId: "hdfcsec" }, "2023-12-31", "2024-02-28");
    expect(y.flows).toHaveLength(0);
    expect(y.warnings[0]).toMatch(/with no amount and no price/);
  });

  it("FEE/TAX with an instrument is a cost of that instrument, not a flow of its account; OPENING_BALANCE is a contribution", () => {
    const a = buildAnalytics(
      input({
        transactions: [
          mkTxn({ accountId: "zerodha", instrumentId: "INFY", type: "OPENING_BALANCE", tradeDate: "2024-01-01", quantity: 10, amount: 12000 }),
          mkTxn({ accountId: "zerodha", instrumentId: "INFY", type: "FEE", tradeDate: "2024-01-15", amount: 100 }),
          mkTxn({ accountId: "zerodha", type: "FEE", tradeDate: "2024-01-16", amount: 50 }),
          mkTxn({ accountId: "zerodha", instrumentId: "INFY", type: "BONUS", tradeDate: "2024-01-20", quantity: 10 }),
        ],
      }),
    );
    expect(table(extractFlows(a, { kind: "instrument", instrumentId: "INFY" }, "2023-12-31", "2024-01-31"))).toEqual([["2024-01-01", "-12000"], ["2024-01-15", "-100"]]);
    expect(table(extractFlows(a, { kind: "account", accountId: "zerodha" }, "2023-12-31", "2024-01-31"))).toEqual([["2024-01-01", "-12000"]]);
  });

  it("missing FX leaves the flow out and says so", () => {
    const a = buildAnalytics(input({ transactions: [deposit("indmoney", "2024-03-10", 100, { currency: "USD" })] }));
    const x = extractFlows(a, { kind: "portfolio" }, "2023-12-31", "2024-03-31");
    expect(x.flows).toHaveLength(0);
    expect(x.unconverted).toEqual([expect.objectContaining({ currency: "USD" })]);
    expect(x.warnings.some((w) => /no exchange rate/.test(w))).toBe(true);
    expect(x.endUnpriced).toBe(1);
  });

  it("ledger FX wins over the table; the table fills in when the ledger has none", () => {
    const a = buildAnalytics(
      input({
        transactions: [deposit("indmoney", "2024-03-10", 100, { currency: "USD", fxRateToInr: 83 }), deposit("indmoney", "2024-03-20", 100, { currency: "USD" })],
        fxRates: [mkFx("USD", "INR", "2024-03-01", 84)],
      }),
    );
    expect(table(extractFlows(a, { kind: "portfolio" }, "2023-12-31", "2024-03-31"))).toEqual([["2024-03-10", "-8300"], ["2024-03-20", "-8400"]]);
  });

  it("account-level valued account: contributions roll the valuation forward; asset class is the account default", () => {
    const a = buildAnalytics(
      input({
        transactions: [deposit("epf", "2024-01-05", 10000), deposit("epf", "2024-02-05", 10000)],
        valuations: [mkValuation({ accountId: "epf", date: "2024-01-31", value: 110000 })],
      }),
    );
    const debt = extractFlows(a, { kind: "assetClass", assetClass: "debt" }, "2023-12-31", "2024-02-29");
    expect(table(debt)).toEqual([["2024-01-05", "-10000"], ["2024-02-05", "-10000"]]);
    expect(debt.endValueInr.toFixed()).toBe("120000");
    const inst = extractFlows(a, { kind: "instrument", instrumentId: "INFY" }, "2023-12-31", "2024-02-29");
    expect(inst.flows).toHaveLength(0);
  });

  it("instrument scope inside an account that is valued as a whole gets a warning", () => {
    const a = buildAnalytics(
      input({
        transactions: [buy("epf", "GOLD", "2024-01-05", 10, 100)],
        valuations: [mkValuation({ accountId: "epf", date: "2024-01-31", value: 1100 })],
      }),
    );
    const x = extractFlows(a, { kind: "instrument", instrumentId: "GOLD" }, "2023-12-31", "2024-02-29");
    expect(x.warnings[0]).toMatch(/valued as a whole/);
  });

  it("scopes with nothing in them yield empty extractions, not errors", () => {
    const a = buildAnalytics(input({}));
    const scopes: Scope[] = [{ kind: "portfolio" }, { kind: "account", accountId: "nope" }, { kind: "geography", geography: "singapore" }];
    for (const s of scopes) {
      const x = extractFlows(a, s, "2024-01-01", "2024-12-31");
      expect(x.flows).toEqual([]);
      expect(x.startValueInr.isZero() && x.endValueInr.isZero()).toBe(true);
    }
  });
});
