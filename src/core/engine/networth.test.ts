import { describe, it, expect } from "vitest";
import { D, ZERO, sum, type Dec } from "@/core/model/decimal";
import { earliestDate, netWorthAt, netWorthSeries, type NetWorthInput } from "./networth";
import { buy, datesFrom, deposit, mkAccount, mkFx, mkInstrument, mkPrice, mkTxn, mkValuation, sell } from "./testutil";
import type { Transaction } from "@/core/db/schema";

const zerodha = mkAccount({ id: "zerodha", type: "broker" });
const indmoney = mkAccount({ id: "indmoney", type: "broker", currency: "USD", country: "US" });
const hdfc = mkAccount({ id: "hdfc", type: "bank" });
const amex = mkAccount({ id: "amex", type: "credit_card" });
const INFY = mkInstrument({ id: "INFY", subClass: "india_direct" });
const AAPL = mkInstrument({ id: "AAPL", currency: "USD", subClass: "us_direct", geography: "us" });

const base: NetWorthInput = {
  accounts: [zerodha, indmoney, hdfc, amex],
  instruments: [INFY, AAPL],
  transactions: [
    deposit("hdfc", "2024-01-01", 100000),
    buy("zerodha", "INFY", "2024-01-02", 10, 1400),
    buy("indmoney", "AAPL", "2024-01-02", 2, 180, { currency: "USD" }),
    mkTxn({ accountId: "amex", type: "CARD_SPEND", tradeDate: "2024-01-03", amount: 5000 }),
    sell("zerodha", "INFY", "2024-01-10", 5, 1600),
  ],
  prices: [mkPrice("INFY", "2024-01-02", 1400), mkPrice("INFY", "2024-01-05", 1500), mkPrice("INFY", "2024-01-10", 1600), mkPrice("AAPL", "2024-01-02", 180, "USD")],
  fxRates: [mkFx("USD", "INR", "2024-01-01", 80)],
  valuations: [],
};

function total(rec: Record<string, Dec>) {
  return sum(Object.values(rec));
}

describe("netWorthSeries", () => {
  it("values change as prices and transactions change; breakdowns reconcile to the total", () => {
    const [p1, p2, p3] = netWorthSeries(base, ["2024-01-02", "2024-01-05", "2024-01-12"]);
    // 2024-01-02: bank 100000; zerodha: INFY 14000 + cash -14000; AAPL 360 USD × 80 = 28800 + cash -360 USD × 80 = -28800
    expect(p1!.totalInr.toFixed()).toBe("100000");
    expect(p1!.byAssetClass["equity"]!.toFixed()).toBe("42800");
    expect(p1!.byAssetClass["cash"]!.toFixed()).toBe("57200");
    expect(p1!.liabilitiesInr.isZero()).toBe(true);
    expect(p1!.portfolioInr.isZero()).toBe(true); // broker positions net to zero against their cash legs
    expect(p1!.unpricedCount).toBe(0);

    // 2024-01-05: INFY 1500 → +1000; card -5000
    expect(p2!.totalInr.toFixed()).toBe("96000");
    expect(p2!.liabilitiesInr.toFixed()).toBe("-5000");
    expect(p2!.byAccount["amex"]!.toFixed()).toBe("-5000");
    expect(p2!.portfolioInr.toFixed()).toBe("1000");

    // 2024-01-12: sold 5 @ 1600 → cash -14000 + 8000 = -6000; INFY 5 × 1600 = 8000; zerodha = 2000
    expect(p3!.totalInr.toFixed()).toBe("97000");
    expect(p3!.byAccount["zerodha"]!.toFixed()).toBe("2000");
    expect(p3!.byCurrency["USD"]!.isZero()).toBe(true);
    expect(p3!.byGeography["us"]!.isZero()).toBe(true); // AAPL +28800 and its USD cash leg -28800 are both `us`
    expect(p3!.byGeography["india"]!.toFixed()).toBe("97000");
    expect(p3!.bySubClass["india_direct"]!.toFixed()).toBe("8000");

    for (const p of [p1!, p2!, p3!]) {
      expect(total(p.byAssetClass).toFixed()).toBe(p.totalInr.toFixed());
      expect(total(p.byAccount).toFixed()).toBe(p.totalInr.toFixed());
      expect(total(p.byCurrency).toFixed()).toBe(p.totalInr.toFixed());
      expect(total(p.byGeography).toFixed()).toBe(p.totalInr.toFixed());
      expect(total(p.byLiquidity).toFixed()).toBe(p.totalInr.toFixed());
      expect(total(p.bySubClass).toFixed()).toBe(p.totalInr.toFixed());
    }
  });

  it("accepts unsorted dates and returns points in ascending order; empty before the first transaction", () => {
    const pts = netWorthSeries(base, ["2024-01-05", "2023-12-01"]);
    expect(pts.map((p) => p.date)).toEqual(["2023-12-01", "2024-01-05"]);
    expect(pts[0]!.totalInr.isZero()).toBe(true);
    expect(pts[0]!.byAssetClass).toEqual({});
  });

  it("counts unpriced positions and leaves them out of totals", () => {
    const pts = netWorthSeries({ ...base, fxRates: [] }, ["2024-01-05"]);
    expect(pts[0]!.unpricedCount).toBe(2); // AAPL and the USD cash leg
    expect(pts[0]!.totalInr.toFixed()).toBe("96000");
  });

  it("stale flag surfaces through netWorthAt when the price is older than 7 days", () => {
    const { valued } = netWorthAt(base, "2024-01-20");
    const infy = valued.find((v) => v.position.instrumentId === "INFY")!;
    expect(infy.stale).toBe(true);
    expect(infy.priceDate).toBe("2024-01-10");
    const aapl = valued.find((v) => v.position.instrumentId === "AAPL")!;
    expect(aapl.stale).toBe(true);
    expect(netWorthAt(base, "2024-01-12").valued.find((v) => v.position.instrumentId === "INFY")!.stale).toBe(false);
  });

  it("account-level valuations and series agree with netWorthAt", () => {
    const epf = mkAccount({ id: "epf", type: "epf" });
    const inp: NetWorthInput = {
      ...base,
      accounts: [...base.accounts, epf],
      transactions: [...base.transactions, deposit("epf", "2024-01-08", 5000)],
      valuations: [mkValuation({ accountId: "epf", date: "2024-01-04", value: 200000 })],
    };
    const series = netWorthSeries(inp, ["2024-01-03", "2024-01-05", "2024-01-12"]);
    expect(series[0]!.byAccount["epf"]).toBeUndefined();
    expect(series[1]!.byAccount["epf"]!.toFixed()).toBe("200000");
    expect(series[2]!.byAccount["epf"]!.toFixed()).toBe("205000");
    expect(series[2]!.byAssetClass["debt"]!.toFixed()).toBe("205000");
    const at = netWorthAt(inp, "2024-01-12");
    expect(at.point.totalInr.toFixed()).toBe(series[2]!.totalInr.toFixed());
    expect(at.warnings).toEqual([]);
  });

  it("earliestDate", () => {
    expect(earliestDate([])).toBeNull();
    expect(earliestDate(base.transactions)).toBe("2024-01-01");
  });
});

describe("performance", () => {
  // Deterministic LCG so the fixture is reproducible.
  function rng(seed: number) {
    let s = seed >>> 0;
    return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  }

  // ~3s alone on this machine; under a loaded machine (another suite running) it has taken 8s, so the budget is checked only on request
  it.skipIf(!process.env.PERF)("3,000 transactions × 3,650 daily dates in under 5s (PERF=1 to run)", () => {
    const rand = rng(42);
    const dates = datesFrom("2015-01-01", 3650);
    const nAccounts = 10;
    const nInstruments = 100;
    const accounts = Array.from({ length: nAccounts }, (_, i) => mkAccount({ id: `acc${i}`, type: i === 0 ? "bank" : i === 1 ? "credit_card" : "broker", currency: i % 3 === 2 ? "USD" : "INR" }));
    const instruments = Array.from({ length: nInstruments }, (_, i) =>
      mkInstrument({ id: `ins${i}`, currency: i % 4 === 3 ? "USD" : "INR", assetClass: i % 5 === 0 ? "debt" : "equity", geography: i % 4 === 3 ? "us" : "india" }),
    );
    const transactions: Transaction[] = [deposit("acc0", "2015-01-01", 10_000_000)];
    for (let i = 0; i < 2999; i++) {
      const date = dates[Math.floor(rand() * dates.length)]!;
      const acct = accounts[2 + Math.floor(rand() * (nAccounts - 2))]!;
      const inst = instruments[Math.floor(rand() * nInstruments)]!;
      const currency = inst.currency;
      const qty = D(Math.floor(rand() * 50) + 1);
      const price = D((rand() * 1000 + 10).toFixed(2));
      const r = rand();
      if (r < 0.6) transactions.push(buy(acct.id, inst.id, date, qty, price, { currency, fees: "1.5", taxes: "0.25" }));
      else if (r < 0.85) transactions.push(sell(acct.id, inst.id, date, qty, price, { currency, fees: "1.5", taxes: "0.25" }));
      else if (r < 0.95) transactions.push(deposit(acct.id, date, D((rand() * 100000).toFixed(2)), { currency }));
      else transactions.push(mkTxn({ accountId: "acc1", type: "CARD_SPEND", tradeDate: date, amount: D((rand() * 5000).toFixed(2)) }));
    }
    const prices = [];
    for (const inst of instruments) {
      let p = rand() * 1000 + 10;
      for (let d = 0; d < dates.length; d += 1) {
        if (d % 7 >= 5) continue; // no weekend prices → exercises the stale path and memo hits
        p = Math.max(1, p * (1 + (rand() - 0.5) * 0.04));
        prices.push(mkPrice(inst.id, dates[d]!, p.toFixed(2), inst.currency));
      }
    }
    const fxRates = dates.filter((_, i) => i % 7 < 5).map((d, i) => mkFx("USD", "INR", d, (60 + i / 100).toFixed(2)));

    const input: NetWorthInput = { accounts, instruments, transactions, prices, fxRates, valuations: [] };
    const t0 = performance.now();
    const series = netWorthSeries(input, dates);
    const elapsed = performance.now() - t0;
    // eslint-disable-next-line no-console
    console.log(`netWorthSeries: ${transactions.length} txns × ${dates.length} dates × ${prices.length} prices in ${elapsed.toFixed(0)}ms`);

    expect(series).toHaveLength(dates.length);
    expect(series[dates.length - 1]!.totalInr.gt(ZERO)).toBe(true);
    const last = series[dates.length - 1]!;
    expect(total(last.byAccount).toFixed()).toBe(last.totalInr.toFixed());
    // ~3s alone; the full suite runs files in parallel and this one has lost by a few hundred ms under that load
    expect(elapsed).toBeLessThan(5000);
  }, 20_000);
});
