// Units given up as a fee are a loss of their cost; the realised report
// shows them as a separate total per year, and sales plus unit fees agree with the position book. Synthetic data.
import { describe, expect, it } from "vitest";
import { buildPositionBook, instrumentKey } from "@/core/engine/positions";
import { buy, mkAccount, mkInstrument, mkTxn, sell } from "@/core/engine/testutil";
import { buildAnalytics } from "./context";
import { realisedPnl } from "./realised";

const broker = mkAccount({ id: "uf-broker", type: "broker" });
const FUND = mkInstrument({ id: "uf-fund", kind: "etf", assetClass: "equity" });
const txns = [
  buy(broker.id, FUND.id, "2024-01-01", 1, 100),
  buy(broker.id, FUND.id, "2024-01-02", 1, 200),
  // 0.5 paid as a fee in units: the first lot's half, cost 50 (FY 2023-24)
  mkTxn({ accountId: broker.id, instrumentId: FUND.id, type: "FEE", tradeDate: "2024-01-03", quantity: "0.5", amount: 0 }),
  // 1 sold for 300: 0.5 @ 100 + 0.5 @ 200 = 150 cost, gain 150
  sell(broker.id, FUND.id, "2024-01-04", 1, 300),
  // 0.1 paid as a fee in the next year: 0.1 @ 200 = 20 (FY 2024-25, a year with no sale)
  mkTxn({ accountId: broker.id, instrumentId: FUND.id, type: "FEE", tradeDate: "2024-05-01", quantity: "0.1", amount: 0 }),
];

describe("unit fees in the realised report", () => {
  it("a separate total per year, and sales less unit fees are the engine's realised figure", () => {
    const r = realisedPnl(buildAnalytics({ accounts: [broker], instruments: [FUND], prices: [], fxRates: [], valuations: [], transactions: txns }));
    expect(r.totalInr.toFixed()).toBe("150");
    expect(r.unitFeesInr.toFixed()).toBe("70");
    expect(r.byFy.map((y) => [y.label, y.totalInr.toFixed(), y.unitFeesInr.toFixed(), y.unitFees.length])).toEqual([
      ["FY 2023-24", "150", "50", 1],
      ["FY 2024-25", "0", "20", 1],
    ]);
    const engine = buildPositionBook(txns).get(instrumentKey(broker.id, FUND.id))!;
    // -50 + 150 - 20
    expect(engine.realizedNative.toFixed()).toBe("80");
    expect(r.totalInr.minus(r.unitFeesInr).toFixed()).toBe(engine.realizedNative.toFixed());
  });
});
