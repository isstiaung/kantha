// Adversarial probes for the engine layer (positions / valuation / networth).
// Each test began as a defect that was found and fixed, and keeps it from coming back.

import { describe, it, expect } from "vitest";
import { D } from "@/core/model/decimal";
import { buildPositionBook, instrumentKey } from "./positions";
import { netWorthAt, netWorthSeries, type NetWorthInput } from "./networth";
import { buildValuationContext, valuePositions, ValuationMemo } from "./valuation";
import { buy, mkAccount, mkFx, mkInstrument, mkPrice, mkTxn, mkValuation, sell } from "./testutil";

const indmoney = mkAccount({ id: "indmoney", type: "broker", currency: "USD", country: "US" });
const AAPL = mkInstrument({ id: "AAPL", currency: "USD", assetClass: "equity", geography: "us" });

function input(partial: Partial<NetWorthInput>): NetWorthInput {
  return { transactions: [], instruments: [AAPL], accounts: [indmoney], prices: [], fxRates: [], valuations: [], ...partial };
}

describe("ValuationMemo (valuation.ts multiply/toBase): INR value of a priced non-INR position goes stale when FX is unchanged", () => {
  // 10 AAPL held via OPENING_BALANCE (no cash leg). Price moves 100 → 110 USD; USD/INR has a single row at 80.
  const base = input({
    transactions: [
      mkTxn({ accountId: "indmoney", instrumentId: "AAPL", type: "OPENING_BALANCE", tradeDate: "2024-01-01", quantity: 10, amount: 1000, currency: "USD", fxRateToInr: 80 }),
    ],
    prices: [mkPrice("AAPL", "2024-01-01", 100, "USD"), mkPrice("AAPL", "2024-01-02", 110, "USD")],
    fxRates: [mkFx("USD", "INR", "2024-01-01", 80)],
  });

  it("netWorthSeries agrees with netWorthAt on the second day (price changed, FX did not)", () => {
    const series = netWorthSeries(base, ["2024-01-01", "2024-01-02"]);
    const at = netWorthAt(base, "2024-01-02").point;
    expect(at.totalInr.toFixed()).toBe("88000"); // 10 × 110 × 80 (netWorthAt has no memo: holds)
    expect(series[1]!.totalInr.toFixed()).toBe(at.totalInr.toFixed()); // series reports 80000
  });

  it("quantity change with unchanged price and FX is also reflected", () => {
    const qtyChange = input({
      transactions: [
        mkTxn({ accountId: "indmoney", instrumentId: "AAPL", type: "OPENING_BALANCE", tradeDate: "2024-01-01", quantity: 10, amount: 1000, currency: "USD", fxRateToInr: 80 }),
        mkTxn({ accountId: "indmoney", instrumentId: "AAPL", type: "OPENING_BALANCE", tradeDate: "2024-01-02", quantity: 10, amount: 1000, currency: "USD", fxRateToInr: 80 }),
      ],
      prices: [mkPrice("AAPL", "2024-01-01", 100, "USD")],
      fxRates: [mkFx("USD", "INR", "2024-01-01", 80)],
    });
    const series = netWorthSeries(qtyChange, ["2024-01-01", "2024-01-02"]);
    expect(series[0]!.totalInr.toFixed()).toBe("80000");
    expect(series[1]!.totalInr.toFixed()).toBe("160000"); // 20 × 100 × 80; reported 80000
  });

  it("valuePositions with a shared memo returns the fresh INR value on the second call", () => {
    const ctx = buildValuationContext(base);
    ctx.memo = new ValuationMemo();
    const positions = buildPositionBook(base.transactions).positions();
    const d1 = valuePositions(positions, "2024-01-01", ctx)[0]!;
    const d2 = valuePositions(positions, "2024-01-02", ctx)[0]!;
    expect(d1.valueInr!.toFixed()).toBe("80000");
    expect(d2.valueNative!.toFixed()).toBe("1100"); // native value IS fresh
    expect(d2.valueInr!.toFixed()).toBe("88000"); // INR value is the memoised 80000
  });
});

describe("PositionBook: lot/quantity invariant after an oversell followed by a re-buy", () => {
  it("sum of open-lot quantities equals the position quantity", () => {
    const A = "zerodha";
    const I = "INFY";
    const book = buildPositionBook([
      sell(A, I, "2024-01-01", 10, 100), // nothing held: goes to -10 with a warning
      buy(A, I, "2024-01-02", 10, 100), // back to 0
    ]);
    const pos = book.get(instrumentKey(A, I))!;
    const lotQty = pos.lots.reduce((acc, l) => acc.plus(l.quantity), D(0));
    expect(pos.quantity.toFixed()).toBe("0");
    expect(lotQty.toFixed()).toBe(pos.quantity.toFixed()); // lots still hold 10 units / cost 1000 for a flat position
    expect(pos.costNative.toFixed()).toBe("0");
  });
});

describe("Account-level VALUATION on a credit card: docs/DESIGN.md says value = −(statement balance ± spends/payments since)", () => {
  // The statement (and card checkpoints) express the balance as a positive "amount owed".
  it("a positive statement balance of 5000 followed by a 1000 spend is a liability of −6000", () => {
    const card = mkAccount({ id: "amex", type: "credit_card" });
    const r = netWorthAt(
      {
        transactions: [mkTxn({ accountId: "amex", type: "CARD_SPEND", tradeDate: "2024-02-05", amount: 1000 })],
        instruments: [],
        accounts: [card],
        prices: [],
        fxRates: [],
        valuations: [mkValuation({ accountId: "amex", date: "2024-01-31", value: 5000 })],
      },
      "2024-02-28",
    );
    // reported: liabilitiesInr = +4000 (the spend *reduced* the "liability")
    expect(r.point.liabilitiesInr.toFixed()).toBe("-6000");
    expect(r.point.totalInr.toFixed()).toBe("-6000");
  });
});
