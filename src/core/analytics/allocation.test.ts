import { describe, it, expect } from "vitest";
import { D } from "@/core/model/decimal";
import type { Target } from "@/core/db/schema";
import { buildPositions } from "@/core/engine/positions";
import { buildValuationContext, valuePositions, type EngineInput } from "@/core/engine/valuation";
import { buy, deposit, mkAccount, mkFx, mkInstrument, mkPrice } from "@/core/engine/testutil";
import { allocation, rebalanceMoves } from "./allocation";

const zerodha = mkAccount({ id: "zerodha", type: "broker" });
const indmoney = mkAccount({ id: "indmoney", type: "broker", currency: "USD", country: "US" });
const hdfc = mkAccount({ id: "hdfc", type: "bank" });
const INFY = mkInstrument({ id: "INFY", assetClass: "equity", geography: "india" });
const GOLD = mkInstrument({ id: "GOLD", assetClass: "gold", geography: "india" });
const AAPL = mkInstrument({ id: "AAPL", currency: "USD", assetClass: "equity", geography: "us" });

const input: EngineInput = {
  accounts: [zerodha, indmoney, hdfc],
  instruments: [INFY, GOLD, AAPL],
  transactions: [
    deposit("hdfc", "2024-01-01", 100000),
    deposit("zerodha", "2024-01-01", 100000),
    buy("zerodha", "INFY", "2024-01-02", 10, 5000), // 50k
    buy("zerodha", "GOLD", "2024-01-02", 10, 2000), // 20k, 30k cash left
    deposit("indmoney", "2024-01-01", 250, { currency: "USD", fxRateToInr: 80 }),
    buy("indmoney", "AAPL", "2024-01-02", 1, 250, { currency: "USD" }), // 20k INR
  ],
  prices: [mkPrice("INFY", "2024-01-02", 5000), mkPrice("GOLD", "2024-01-02", 2000), mkPrice("AAPL", "2024-01-02", 250, "USD")],
  fxRates: [mkFx("USD", "INR", "2024-01-01", 80)],
  valuations: [],
};
const valued = valuePositions(buildPositions(input.transactions, "2024-01-05"), "2024-01-05", buildValuationContext(input));
const target = (dimension: Target["dimension"], key: string, pct: number): Target => ({ dimension, key, targetPct: D(pct) });

describe("allocation", () => {
  it("portfolio universe by asset class with targets: pcts, gaps, and a missing-target row", () => {
    const a = allocation(valued, [target("asset_class", "equity", 60), target("asset_class", "gold", 10), target("asset_class", "debt", 20), target("asset_class", "cash", 10)], "asset_class");
    expect(a.totalInr.toFixed()).toBe("120000"); // 50k + 20k + 30k + 20k; the bank is outside
    expect(a.targetTotalPct.toFixed()).toBe("100");
    const row = Object.fromEntries(a.rows.map((r) => [r.key, r]));
    expect(row.equity!.valueInr.toFixed()).toBe("70000");
    expect(row.equity!.actualPct.toNumber()).toBeCloseTo(58.3333, 3);
    expect(row.equity!.gapInr!.toFixed()).toBe("2000"); // 72k target − 70k
    expect(row.cash!.gapInr!.toFixed()).toBe("-18000");
    expect(row.debt!.valueInr.toFixed()).toBe("0");
    expect(row.debt!.gapInr!.toFixed()).toBe("24000");
    expect(row.gold!.gapInr!.toFixed()).toBe("-8000");
    expect(a.rows[0]!.key).toBe("equity"); // sorted by value
  });

  it("net-worth universe includes the bank; rows without targets have null gaps", () => {
    const a = allocation(valued, [target("asset_class", "equity", 50)], "asset_class", { universe: "networth" });
    expect(a.totalInr.toFixed()).toBe("220000");
    const cash = a.rows.find((r) => r.key === "cash")!;
    expect(cash.valueInr.toFixed()).toBe("130000");
    expect(cash.targetPct).toBeNull();
    expect(cash.gapInr).toBeNull();
  });

  it("a provident fund's balance is debt, not cash, and locked", () => {
    const pf: EngineInput = { ...input, accounts: [...input.accounts, mkAccount({ id: "ppf", type: "ppf" }), mkAccount({ id: "epf", type: "epf" })], transactions: [...input.transactions, deposit("ppf", "2024-01-01", 9000), deposit("epf", "2024-01-01", 1000)] };
    const v = valuePositions(buildPositions(pf.transactions, "2024-01-05"), "2024-01-05", buildValuationContext(pf));
    const by = Object.fromEntries(allocation(v, [], "asset_class").rows.map((r) => [r.key, r.valueInr.toFixed()]));
    expect([by.debt, by.cash]).toEqual(["10000", "30000"]);
    expect(v.filter((x) => x.assetClass === "debt").map((x) => x.liquidity)).toEqual(["locked", "locked"]);
  });

  it("geography and currency dimensions", () => {
    const geo = allocation(valued, [], "geography");
    expect(Object.fromEntries(geo.rows.map((r) => [r.key, r.valueInr.toFixed()]))).toEqual({ india: "100000", us: "20000" });
    const ccy = allocation(valued, [], "currency");
    expect(Object.fromEntries(ccy.rows.map((r) => [r.key, r.valueInr.toFixed()]))).toEqual({ INR: "100000", USD: "20000" });
  });

  it("rebalance moves pair surpluses with deficits, largest first, and drop noise", () => {
    const a = allocation(valued, [target("asset_class", "equity", 60), target("asset_class", "gold", 10), target("asset_class", "debt", 20), target("asset_class", "cash", 10)], "asset_class");
    const moves = rebalanceMoves(a);
    expect(moves.map((m) => [m.fromKey, m.toKey, m.amountInr.toFixed()])).toEqual([
      ["cash", "debt", "18000"],
      ["gold", "debt", "6000"],
      ["gold", "equity", "2000"],
    ]);
    expect(rebalanceMoves(a, D(10000))).toHaveLength(1);
  });

  it("empty inputs", () => {
    const a = allocation([], [], "asset_class");
    expect(a.rows).toEqual([]);
    expect(a.totalInr.isZero()).toBe(true);
    expect(rebalanceMoves(a)).toEqual([]);
  });
});
