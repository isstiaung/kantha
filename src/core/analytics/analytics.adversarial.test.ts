// Adversarial probes for the analytics layer.
// Each test began as a defect that was found and fixed, and keeps it from coming back.

import { describe, it, expect } from "vitest";
import type { EngineInput } from "@/core/engine/valuation";
import { buildPositionBook, instrumentKey } from "@/core/engine/positions";
import { buy, deposit, mkAccount, mkFx, mkInstrument, mkPrice, mkTxn, sell } from "@/core/engine/testutil";
import { buildAnalytics, scopeSeries } from "./context";
import { extractFlows } from "./flows";
import { realisedPnl } from "./realised";
import { returnsReport } from "./returns";

const hdfc = mkAccount({ id: "hdfc", type: "bank" });
const zerodha = mkAccount({ id: "zerodha", type: "broker" });
const abroad = mkAccount({ id: "abroad", type: "broker" });
const indmoney = mkAccount({ id: "indmoney", type: "broker", currency: "USD", country: "US" });
const INFY = mkInstrument({ id: "INFY", assetClass: "equity", geography: "india" });
const FUND = mkInstrument({ id: "FUND", kind: "etf", assetClass: "equity", geography: "global" });
const AAPL = mkInstrument({ id: "AAPL", currency: "USD", assetClass: "equity", geography: "us" });

function input(partial: Partial<EngineInput>): EngineInput {
  return { transactions: [], instruments: [INFY, FUND, AAPL], accounts: [hdfc, zerodha, abroad, indmoney], prices: [], fxRates: [], valuations: [], ...partial };
}

describe("realisedPnl vs PositionBook: in-kind FEE rows are ignored by the realised FIFO replay", () => {
  it("per-sale cost basis diverges from the engine after an in-kind fee consumed part of the first lot", () => {
    const txns = [
      buy("abroad", "FUND", "2024-01-01", 1, 100),
      buy("abroad", "FUND", "2024-01-02", 1, 200),
      // 0.5 units paid as fee in kind: engine removes it FIFO (cost 50) with no cash leg
      mkTxn({ accountId: "abroad", instrumentId: "FUND", type: "FEE", tradeDate: "2024-01-03", quantity: "0.5", amount: 0 }),
      sell("abroad", "FUND", "2024-01-04", "1.5", 300),
    ];
    const book = buildPositionBook(txns);
    const engine = book.get(instrumentKey("abroad", "FUND"))!;
    // engine: fee −50; sale consumes 0.5 @100 + 1.0 @200 = 250 cost; proceeds 450 → +200; total 150; nothing oversold
    expect(engine.realizedNative.toFixed()).toBe("150");
    expect(engine.quantity.toFixed()).toBe("0");
    expect(book.warnings).toEqual([]);

    const r = realisedPnl(buildAnalytics(input({ transactions: txns })));
    const sale = r.sales[0]!;
    expect(sale.costNative.toFixed()).toBe("250"); // realised.ts reports 200 (lot 1 untouched by the fee)
    expect(sale.gainNative.toFixed()).toBe("200");
  });

  it("a full disposal after an in-kind fee is an oversell for the engine but not for the realised report", () => {
    const txns = [
      buy("abroad", "FUND", "2024-01-01", 1, 100),
      mkTxn({ accountId: "abroad", instrumentId: "FUND", type: "FEE", tradeDate: "2024-01-02", quantity: "0.1", amount: 0 }),
      sell("abroad", "FUND", "2024-01-03", 1, 200),
    ];
    const book = buildPositionBook(txns);
    expect(book.warnings.length).toBe(1); // engine flags the 0.1 oversell
    const r = realisedPnl(buildAnalytics(input({ transactions: txns })));
    expect(r.sales[0]!.oversold).toBe(true);
    expect(r.sales[0]!.costNative.toFixed()).toBe("90");
  });
});

describe("flows: a dividend credited to the bank with instrument attribution vanishes from portfolio and asset-class scopes", () => {
  const a = buildAnalytics(
    input({
      transactions: [
        deposit("zerodha", "2024-01-02", 10000),
        buy("zerodha", "INFY", "2024-01-03", 10, 1000),
        // Indian dividends are paid to the bank; docs/DESIGN.md has the bank importer link the credit to INFY.
        mkTxn({ accountId: "hdfc", instrumentId: "INFY", type: "DIVIDEND", tradeDate: "2024-02-01", amount: 500 }),
      ],
      prices: [mkPrice("INFY", "2024-03-28", 1000)],
    }),
  );
  const from = "2024-01-01";
  const to = "2024-03-31";

  it("portfolio scope earns the same 500 the instrument scope reports", () => {
    expect(extractFlows(a, { kind: "instrument", instrumentId: "INFY" }, from, to).gainInr.toFixed()).toBe("500"); // control: holds
    const x = extractFlows(a, { kind: "portfolio" }, from, to);
    expect(x.flows.map((f) => f.type)).toContain("DIVIDEND");
    expect(x.gainInr.toFixed()).toBe("500");
  });

  it("asset-class scope (equity) earns the same 500", () => {
    const x = extractFlows(a, { kind: "assetClass", assetClass: "equity" }, from, to);
    expect(x.gainInr.toFixed()).toBe("500");
  });
});

describe("analytics valuedAt / scopeSeries / returnsReport inherit the stale-INR memo defect (valuation.ts toBase)", () => {
  const a = buildAnalytics(
    input({
      transactions: [
        mkTxn({ accountId: "indmoney", instrumentId: "AAPL", type: "OPENING_BALANCE", tradeDate: "2024-01-01", quantity: 10, amount: 1000, currency: "USD", fxRateToInr: 80 }),
      ],
      prices: [mkPrice("AAPL", "2024-01-01", 100, "USD"), mkPrice("AAPL", "2024-01-02", 110, "USD"), mkPrice("AAPL", "2024-01-03", 120, "USD")],
      fxRates: [mkFx("USD", "INR", "2024-01-01", 80)],
    }),
  );

  it("extractFlows end value reflects the day's price", () => {
    const x = extractFlows(a, { kind: "portfolio" }, "2024-01-01", "2024-01-03");
    expect(x.startValueInr.toFixed()).toBe("80000");
    expect(x.endValueInr.toFixed()).toBe("96000"); // 10 × 120 × 80; reported 80000
    expect(x.gainInr.toFixed()).toBe("16000");
  });

  it("scopeSeries daily values follow the price", () => {
    const [s] = scopeSeries(a, [{ kind: "portfolio" }], ["2024-01-01", "2024-01-02", "2024-01-03"]);
    expect(s!.map((p) => p.value.toFixed())).toEqual(["80000", "88000", "96000"]); // reported flat 80000
  });

  it("returnsReport TWR for a buy-and-hold USD stock equals the USD price ratio when FX is flat", () => {
    const r = returnsReport(a, "2024-01-01", "2024-01-03");
    expect(r.portfolio.twr.cumulative!.toNumber()).toBeCloseTo(0.2, 9); // reported 0
  });
});
