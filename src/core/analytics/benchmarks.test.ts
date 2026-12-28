import { describe, it, expect } from "vitest";
import { D } from "@/core/model/decimal";
import { buildValuationContext, type EngineInput } from "@/core/engine/valuation";
import { mkFx, mkInstrument, mkPrice } from "@/core/engine/testutil";
import { benchmarkLevelInr, benchmarkLevels, benchmarkTwr, benchmarkXirr, resolveBenchmarks } from "./benchmarks";

const NIFTY = mkInstrument({ id: "NIFTY", kind: "index", name: "Nifty 50", identifiers: { benchmark: "nifty50" } });
const SPX = mkInstrument({ id: "SPX", kind: "index", name: "S&P 500", symbol: "^GSPC", currency: "USD", geography: "us" });
const FUND = mkInstrument({ id: "FUND", kind: "etf", name: "Sample S&P 500 fund", identifiers: { yahoo: "^GSPC" }, currency: "USD", geography: "us" });
const OTHER = mkInstrument({ id: "OTHER", symbol: "INFY" });

function ctxOf(partial: Partial<EngineInput>) {
  const input: EngineInput = { transactions: [], instruments: [NIFTY, SPX, FUND, OTHER], accounts: [], prices: [], fxRates: [], valuations: [], ...partial };
  return buildValuationContext(input);
}

describe("resolveBenchmarks", () => {
  it("prefers the explicit tag, falls back to conventional tickers, ignores the rest", () => {
    const r = resolveBenchmarks([NIFTY, FUND, OTHER]);
    expect(r.nifty50?.id).toBe("NIFTY");
    expect(r.sp500?.id).toBe("FUND");
    expect(resolveBenchmarks([OTHER])).toEqual({});
  });
});

describe("benchmarkTwr", () => {
  it("INR index: level ratio, annualised", () => {
    const ctx = ctxOf({ prices: [mkPrice("NIFTY", "2024-01-01", 20000), mkPrice("NIFTY", "2024-12-31", 24000)] });
    const r = benchmarkTwr(ctx, NIFTY, "2024-01-01", "2024-12-31");
    expect(r.kind).toBe("ok");
    if (r.kind !== "ok") return;
    expect(r.cumulative.toFixed()).toBe("0.2");
    expect(r.annualised!.toNumber()).toBeCloseTo(0.2, 9); // 365 days
    expect(r.days).toBe(365);
  });

  it("USD index converts with FX on each date, so a weaker rupee adds to the return", () => {
    const ctx = ctxOf({
      prices: [mkPrice("SPX", "2024-01-01", 4000, "USD"), mkPrice("SPX", "2024-12-31", 4400, "USD")],
      fxRates: [mkFx("USD", "INR", "2024-01-01", 80), mkFx("USD", "INR", "2024-12-31", 84)],
    });
    const r = benchmarkTwr(ctx, SPX, "2024-01-01", "2024-12-31");
    if (r.kind !== "ok") throw new Error("gap");
    expect(r.startLevelInr.toFixed()).toBe("320000");
    expect(r.endLevelInr.toFixed()).toBe("369600");
    expect(r.cumulative.toNumber()).toBeCloseTo(1.1 * 1.05 - 1, 12);
  });

  it("explicit gaps: no price at the start, stale price at the end, missing FX", () => {
    const noStart = ctxOf({ prices: [mkPrice("NIFTY", "2024-06-01", 22000), mkPrice("NIFTY", "2024-12-31", 24000)] });
    expect(benchmarkTwr(noStart, NIFTY, "2024-01-01", "2024-12-31")).toEqual({ kind: "gap", gap: { from: "2024-01-01", to: "2024-01-01", missing: "price" } });

    const staleEnd = ctxOf({ prices: [mkPrice("NIFTY", "2024-01-01", 20000), mkPrice("NIFTY", "2024-09-30", 24000)] });
    expect(benchmarkTwr(staleEnd, NIFTY, "2024-01-01", "2024-12-31")).toEqual({ kind: "gap", gap: { from: "2024-10-01", to: "2024-12-31", missing: "price" } });

    const noFx = ctxOf({ prices: [mkPrice("SPX", "2024-01-01", 4000, "USD"), mkPrice("SPX", "2024-12-31", 4400, "USD")] });
    const r = benchmarkTwr(noFx, SPX, "2024-01-01", "2024-12-31");
    expect(r.kind).toBe("gap");
    if (r.kind === "gap") expect(r.gap.missing).toBe("fx");

    // a price within the stale window (weekend/holiday) is fine
    const weekend = ctxOf({ prices: [mkPrice("NIFTY", "2024-01-01", 20000), mkPrice("NIFTY", "2024-12-27", 24000)] });
    expect(benchmarkTwr(weekend, NIFTY, "2024-01-01", "2024-12-31").kind).toBe("ok");
    expect(benchmarkLevelInr(weekend, NIFTY, "2024-12-31")).toMatchObject({ kind: "ok", priceDate: "2024-12-27" });
  });
});

describe("benchmarkXirr", () => {
  it("buys units with each contribution and marks them to market on `to`", () => {
    const ctx = ctxOf({ prices: [mkPrice("NIFTY", "2024-01-01", 100), mkPrice("NIFTY", "2024-07-01", 110), mkPrice("NIFTY", "2024-12-31", 120)] });
    const flows = [
      { date: "2024-01-01", amount: D(-1000) },
      { date: "2024-07-01", amount: D(-1100) },
    ];
    const r = benchmarkXirr(ctx, NIFTY, flows, "2024-12-31");
    if (r.kind !== "ok") throw new Error("gap");
    expect(r.units.toFixed()).toBe("20");
    expect(r.terminalValueInr.toFixed()).toBe("2400");
    expect(r.cashFlows).toHaveLength(3);
    expect(r.xirr.rate).not.toBeNull();
    // 2100 in, 2400 out within a year → comfortably positive
    expect(r.xirr.rate!.toNumber()).toBeGreaterThan(0.14);
  });

  it("a flow date without a fresh price is a gap, never a NaN", () => {
    const ctx = ctxOf({ prices: [mkPrice("NIFTY", "2024-01-01", 100), mkPrice("NIFTY", "2024-12-31", 120)] });
    const r = benchmarkXirr(ctx, NIFTY, [{ date: "2024-01-01", amount: D(-1000) }, { date: "2024-07-01", amount: D(-1100) }], "2024-12-31");
    expect(r).toEqual({ kind: "gap", gap: { from: "2024-01-02", to: "2024-07-01", missing: "price" } });
  });

  it("levels for charting are null where unknown", () => {
    const ctx = ctxOf({ prices: [mkPrice("NIFTY", "2024-01-01", 100)] });
    expect(benchmarkLevels(ctx, NIFTY, ["2023-12-31", "2024-01-01", "2024-01-05", "2024-03-01"]).map((x) => x?.toFixed() ?? null)).toEqual([null, "100", "100", null]);
  });
});
