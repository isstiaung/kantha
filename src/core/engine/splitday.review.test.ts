// Review: a SPLIT row shares rank 2 with BUY, so on the split's own date (the ex-date the feed and the
// reconstruction use) the content key decides whether the day's purchase, already in post-split units, is rescaled too.
// Synthetic data only.
import { describe, expect, it } from "vitest";
import { realisedPnl } from "@/core/analytics/realised";
import { buildAnalytics } from "@/core/analytics/context";
import { buildPositionBook } from "./positions";
import type { EngineInput } from "./valuation";
import { buy, deposit, mkAccount, mkInstrument, mkTxn, sell } from "./testutil";

const broker = mkAccount({ id: "sd-broker", type: "broker" });
const STOCK = mkInstrument({ id: "sd-stock", symbol: "SAMPLESPLIT", assetClass: "equity" });
const input = (transactions: EngineInput["transactions"]): EngineInput => ({ transactions, instruments: [STOCK], accounts: [broker], prices: [], fxRates: [], valuations: [] });

// 100 bought at 100 in 2019 (cost 10,000); 10:1 split on 2025-01-10 (+900 units); 1,000 more bought that day at 1 (cost 1,000)
const old = buy("sd-broker", "sd-stock", "2019-06-03", 100, 100);
const split = mkTxn({ accountId: "sd-broker", instrumentId: "sd-stock", type: "SPLIT", tradeDate: "2025-01-10", quantity: 900, amount: 0 });
const exDayBuy = buy("sd-broker", "sd-stock", "2025-01-10", 1000, 1);

describe("a purchase on a split's ex-date is already in post-split units", () => {
  it("keeps its own 1,000 units and cost; the 2019 lot becomes 1,000 units at 10,000", () => {
    const pos = buildPositionBook([old, split, exDayBuy]).get("sd-broker|sd-stock")!;
    expect(pos.quantity.toFixed()).toBe("2000");
    expect(pos.lots.map((l) => [l.date, l.quantity.toFixed(), l.costNative.toFixed()])).toEqual([
      ["2019-06-03", "1000", "10000"],
      ["2025-01-10", "1000", "1000"],
    ]);
  });

  it("selling 1,000 units in 2025 takes exactly the 2019 lot: cost 10,000, all long-term", () => {
    const s = realisedPnl(buildAnalytics(input([deposit("sd-broker", "2019-06-01", 20000), old, split, exDayBuy, sell("sd-broker", "sd-stock", "2025-03-03", 1000, 12)]))).sales[0]!;
    expect(s.costNative.toFixed()).toBe("10000");
    expect(s.shortTermInr!.toFixed()).toBe("0");
  });

  it("units transferred in on the ex-date (in-kind DEPOSIT, rank 1) are not multiplied either", () => {
    const tin = mkTxn({ accountId: "sd-broker", instrumentId: "sd-stock", type: "DEPOSIT", tradeDate: "2025-01-10", quantity: 500, amount: 500 });
    const pos = buildPositionBook([old, split, tin]).get("sd-broker|sd-stock")!;
    expect(pos.lots.map((l) => [l.date, l.quantity.toFixed()])).toEqual([
      ["2019-06-03", "1000"],
      ["2025-01-10", "500"],
    ]);
  });
});

describe("a reverse split on a day more is bought", () => {
  it("1:10 consolidation of 1,000 units (−900) leaves the 2019 lot at 100 and the ex-date purchase of 50 untouched", () => {
    const old2 = buy("sd-broker", "sd-stock", "2019-06-03", 1000, 10);
    const rsplit = mkTxn({ accountId: "sd-broker", instrumentId: "sd-stock", type: "SPLIT", tradeDate: "2025-01-10", quantity: -900, amount: 0 });
    const exDay = buy("sd-broker", "sd-stock", "2025-01-10", 50, 100);
    const pos = buildPositionBook([old2, rsplit, exDay]).get("sd-broker|sd-stock")!;
    expect(pos.quantity.toFixed()).toBe("150");
    expect(pos.lots.map((l) => [l.date, l.quantity.toFixed()])).toEqual([
      ["2019-06-03", "100"],
      ["2025-01-10", "50"],
    ]);
  });
});
