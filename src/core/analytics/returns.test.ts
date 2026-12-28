import { describe, it, expect } from "vitest";
import type { EngineInput } from "@/core/engine/valuation";
import { buy, deposit, mkAccount, mkFx, mkInstrument, mkPrice, sell, withdrawal } from "@/core/engine/testutil";
import { buildAnalytics, scopeSeries } from "./context";
import { returnsReport, scopeReturns } from "./returns";

const hdfc = mkAccount({ id: "hdfc", type: "bank" });
const zerodha = mkAccount({ id: "zerodha", type: "broker" });
const indmoney = mkAccount({ id: "indmoney", type: "broker", currency: "USD", country: "US" });
const INFY = mkInstrument({ id: "INFY" });
const NIFTY = mkInstrument({ id: "NIFTY", kind: "index", identifiers: { benchmark: "nifty50" } });
const SPX = mkInstrument({ id: "SPX", kind: "index", symbol: "^GSPC", currency: "USD" });

const input: EngineInput = {
  accounts: [hdfc, zerodha, indmoney],
  instruments: [INFY, NIFTY, SPX],
  transactions: [
    deposit("hdfc", "2023-12-15", 500000),
    deposit("zerodha", "2024-01-01", 100000),
    buy("zerodha", "INFY", "2024-01-01", 50, 1000),
    sell("zerodha", "INFY", "2024-07-01", 20, 1200),
    withdrawal("zerodha", "2024-07-02", 10000),
    deposit("indmoney", "2024-03-01", 100, { currency: "USD", fxRateToInr: 83 }),
  ],
  prices: [
    mkPrice("INFY", "2024-01-01", 1000),
    mkPrice("INFY", "2024-07-01", 1200),
    mkPrice("INFY", "2024-12-31", 1300),
    mkPrice("NIFTY", "2023-12-31", 21000),
    mkPrice("NIFTY", "2024-01-01", 21000),
    mkPrice("NIFTY", "2024-03-01", 22000),
    mkPrice("NIFTY", "2024-07-01", 24000),
    mkPrice("NIFTY", "2024-07-02", 24000),
    mkPrice("NIFTY", "2024-12-31", 23500),
    mkPrice("SPX", "2024-06-01", 5000, "USD"), // too sparse → gaps
  ],
  fxRates: [mkFx("USD", "INR", "2023-12-01", 83), mkFx("USD", "INR", "2024-12-01", 85)],
  valuations: [],
};

describe("returnsReport", () => {
  const a = buildAnalytics(input);
  const r = returnsReport(a, "2023-12-31", "2024-12-31");

  it("portfolio totals reconcile and both return measures are produced", () => {
    const p = r.portfolio;
    // INFY 30 × 1300 = 39000; zerodha cash 100000 − 50000 + 24000 − 10000 = 64000; 100 USD × 85 = 8500
    expect(p.endValueInr.toFixed()).toBe("111500");
    expect(p.netContributionInr.toFixed()).toBe("98300");
    expect(p.gainInr.toFixed()).toBe("13200"); // 9000 INFY unrealised + 4000 realised + 200 FX
    expect(p.xirr.rate).not.toBeNull();
    expect(p.xirr.rate!.toNumber()).toBeGreaterThan(0.1);
    expect(p.twr.cumulative).not.toBeNull();
    expect(p.twr.cumulative!.toNumber()).toBeGreaterThan(0.1);
    expect(p.series[0]!.date).toBe("2023-12-31");
    expect(p.series[p.series.length - 1]!.value.toFixed()).toBe("111500");
  });

  it("lists only active portfolio accounts and instruments; the bank is absent", () => {
    expect(r.accounts.map((s) => s.key).sort()).toEqual(["account:indmoney", "account:zerodha"]);
    expect(r.instruments.map((s) => s.key)).toEqual(["instrument:INFY"]);
    const infy = r.instruments[0]!;
    expect(infy.endValueInr.toFixed()).toBe("39000");
    expect(infy.gainInr.toFixed()).toBe("13000");
  });

  it("benchmarks: tagged Nifty compares; sparse S&P reports a gap instead of a number", () => {
    const nifty = r.benchmarks.find((b) => b.id === "nifty50")!;
    expect(nifty.twr.kind).toBe("ok");
    if (nifty.twr.kind === "ok") expect(nifty.twr.cumulative.toNumber()).toBeCloseTo(23500 / 21000 - 1, 12);
    expect(nifty.sameFlowsXirr.kind).toBe("ok");
    if (nifty.sameFlowsXirr.kind === "ok") {
      // 100000/21000 + 8300/22000 − 10000/24000 = 4.72251 units × 23500
      expect(nifty.sameFlowsXirr.terminalValueInr.toNumber()).toBeCloseTo((100000 / 21000 + 8300 / 22000 - 10000 / 24000) * 23500, 6);
      expect(nifty.sameFlowsXirr.xirr.rate).not.toBeNull();
    }
    expect(nifty.growth[0]!.toFixed()).toBe("1");
    expect(nifty.growth[nifty.growth.length - 1]!.toNumber()).toBeCloseTo(23500 / 21000, 12);
    // the test prices are sparse: stretches more than 7 days from a print are explicit nulls, not stale carries
    expect(nifty.growth.some((g) => g === null)).toBe(true);
    expect(nifty.growth[r.dates.indexOf("2024-01-05")]).not.toBeNull();
    expect(nifty.growth[r.dates.indexOf("2024-02-15")]).toBeNull();

    const spx = r.benchmarks.find((b) => b.id === "sp500")!;
    expect(spx.twr.kind).toBe("gap");
    expect(spx.sameFlowsXirr.kind).toBe("gap");
    expect(spx.growth[0]).toBeNull();
  });

  it("scopeReturns on its own computes a series when none is supplied", () => {
    const s = scopeReturns(a, { kind: "account", accountId: "zerodha" }, "2023-12-31", "2024-12-31");
    expect(s.series.length).toBeGreaterThan(300);
    expect(s.endValueInr.toFixed()).toBe("103000");
    const [series] = scopeSeries(a, [{ kind: "account", accountId: "zerodha" }], ["2024-01-01", "2024-07-01"]);
    // 2024-07-01: cash 100000 − 50000 + 24000 = 74000, INFY 30 × 1200 = 36000
    expect(series!.map((p) => p.value.toFixed())).toEqual(["100000", "110000"]);
  });

  it("empty ledger", () => {
    const empty = returnsReport(buildAnalytics({ ...input, transactions: [] }), "2024-01-01", "2024-12-31");
    expect(empty.accounts).toEqual([]);
    expect(empty.instruments).toEqual([]);
    expect(empty.portfolio.xirr.rate).toBeNull();
    expect(empty.portfolio.twr.cumulative).toBeNull();
  });
});
