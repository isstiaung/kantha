// Time-weighted return end to end: synthetic ledgers through the engine's valuation (the one net worth
// uses) and returnsReport / scopeReturns. Every expected figure is worked out by hand in the comments.
import { describe, expect, it } from "vitest";
import type { Transaction } from "@/core/db/schema";
import type { EngineInput } from "@/core/engine/valuation";
import { buy, deposit, mkAccount, mkInstrument, mkPrice, mkTxn, mkValuation, sell, withdrawal } from "@/core/engine/testutil";
import { D, type Dec } from "@/core/model/decimal";
import { buildAnalytics } from "./context";
import { returnsReport, scopeReturns } from "./returns";

const near = (actual: Dec | null, expected: Dec): boolean => actual !== null && actual.minus(expected).abs().lt("1e-30");

const ledger = (o: Partial<EngineInput>): EngineInput => ({ accounts: [], instruments: [], transactions: [], prices: [], fxRates: [], valuations: [], ...o });

const dividend = (accountId: string, instrumentId: string, tradeDate: string, amount: number): Transaction =>
  mkTxn({ accountId, instrumentId, type: "DIVIDEND", tradeDate, amount });

describe("portfolio TWR does not depend on the size of external flows", () => {
  // A broker holds one fund. Every deposit buys units at that day's price; a sale's proceeds are withdrawn
  // the same day; the price moves again before each month ends. Over a four-year window (month-end report
  // dates) the TWR must be the fund's own price ratio, 159.72 / 110 = 1.452, whatever the amounts. The
  // month-end method with flows at the month's end gave +27.9% for the small flows and +6,388.7% for the
  // large ones: it credited each month's move after a purchase to the money that was there before it.
  const broker = mkAccount({ id: "tw-broker", type: "broker" });
  const FUND = mkInstrument({ id: "tw-fund", kind: "etf" });
  const prices = [
    mkPrice(FUND.id, "2020-06-01", 100),
    mkPrice(FUND.id, "2020-12-31", 110),
    mkPrice(FUND.id, "2021-03-17", 121),
    mkPrice(FUND.id, "2021-03-31", "133.1"),
    mkPrice(FUND.id, "2022-08-09", "96.8"),
    mkPrice(FUND.id, "2022-08-31", "87.12"),
    mkPrice(FUND.id, "2023-05-23", "145.2"),
    mkPrice(FUND.id, "2023-05-31", "152.46"),
    mkPrice(FUND.id, "2024-12-31", "159.72"),
  ];
  const book = (units: [number, number], sold: number): EngineInput =>
    ledger({
      accounts: [broker],
      instruments: [FUND],
      prices,
      transactions: [
        deposit(broker.id, "2020-06-01", 1000),
        buy(broker.id, FUND.id, "2020-06-01", 10, 100),
        deposit(broker.id, "2021-03-17", D(units[0]).times(121)),
        buy(broker.id, FUND.id, "2021-03-17", units[0], 121),
        deposit(broker.id, "2022-08-09", D(units[1]).times("96.8")),
        buy(broker.id, FUND.id, "2022-08-09", units[1], "96.8"),
        sell(broker.id, FUND.id, "2023-05-23", sold, "145.2"),
        withdrawal(broker.id, "2023-05-23", D(sold).times("145.2")),
      ],
    });
  const small = returnsReport(buildAnalytics(book([5, 20], 8)), "2020-12-31", "2024-12-31").portfolio;
  const large = returnsReport(buildAnalytics(book([5000, 1], 4000)), "2020-12-31", "2024-12-31").portfolio;

  it("small and large flows give the same TWR, the fund's price ratio", () => {
    expect(near(small.twr.cumulative, D("0.452"))).toBe(true);
    expect(near(large.twr.cumulative, D("0.452"))).toBe(true);
    expect(small.twr.skipped).toBe(0);
    expect(large.twr.skipped).toBe(0);
    // ... while the money-weighted return does depend on them
    expect(small.xirr.rate!.minus(large.xirr.rate!).abs().gt("0.001")).toBe(true);
  });

  it("the series carries every report date plus each flow day valued just before its flows", () => {
    const r = returnsReport(buildAnalytics(book([5, 20], 8)), "2020-12-31", "2024-12-31");
    const p = r.portfolio;
    expect(r.dates.length).toBeLessThan(60); // month-ends
    const flowDay = p.series.find((s) => s.date === "2022-08-09")!;
    // 15 units at 96.8 before the deposit-and-buy of 20; 35 after
    expect(flowDay.before!.toFixed()).toBe("1452");
    expect(flowDay.value.toFixed()).toBe("3388");
    expect(p.series.filter((s) => s.before !== undefined).map((s) => s.date)).toEqual(["2021-03-17", "2022-08-09", "2023-05-23"]);
    // the chart reads the growth index on the report dates
    const growthDates = new Set(p.twr.growth.map((g) => g.date));
    expect(r.dates.every((d) => growthDates.has(d))).toBe(true);
  });
});

describe("a holding sold to zero and bought again", () => {
  // 10 @ 100, sold at 120 (× 1.2); empty while the price falls to 60; 5 bought at 60, worth 66 at the end (× 1.1).
  const broker = mkAccount({ id: "zr-broker", type: "broker" });
  const X = mkInstrument({ id: "zr-x" });
  const input = ledger({
    accounts: [broker],
    instruments: [X],
    prices: [mkPrice(X.id, "2021-01-04", 100), mkPrice(X.id, "2021-06-01", 120), mkPrice(X.id, "2022-02-01", 60), mkPrice(X.id, "2025-06-30", 66)],
    transactions: [buy(broker.id, X.id, "2021-01-04", 10, 100), sell(broker.id, X.id, "2021-06-01", 10, 120), buy(broker.id, X.id, "2022-02-01", 5, 60)],
  });

  it("skips the empty stretch instead of reading it as -100%: 1.2 × 1.1 = 1.32", () => {
    const r = scopeReturns(buildAnalytics(input), { kind: "instrument", instrumentId: X.id }, "2021-01-03", "2025-06-30");
    expect(near(r.twr.cumulative, D("0.32"))).toBe(true);
    expect(r.twr.skipped).toBe(0);
  });
});

describe("instruments whose stored prices are far from what was paid, and one whose are not", () => {
  // The first two: the stored price history is a fifth of the traded price (the source adjusted it for
  // a later 1:5 split the ledger has no row for yet), so the engine values every holding at a fifth of what
  // was paid. The month-end method then saw a month whose purchases exceeded the month-end value, computed a
  // negative factor and floored the whole index at 0: -100%. The flow-day TWR measures exactly what the
  // engine's valuation says; the remaining distortion is the missing split, not the method.
  it("a share split later: two buys, dividends, a sale, a dividend after the sale (was -100%)", () => {
    const broker = mkAccount({ id: "cm-broker", type: "broker" });
    const bank = mkAccount({ id: "cm-bank", type: "bank" });
    const C = mkInstrument({ id: "cm-x" });
    const input = ledger({
      accounts: [broker, bank],
      instruments: [C],
      prices: [
        mkPrice(C.id, "2020-09-14", 400),
        mkPrice(C.id, "2020-11-06", 420),
        mkPrice(C.id, "2021-02-19", 380),
        mkPrice(C.id, "2021-02-26", 360),
        mkPrice(C.id, "2021-03-17", 390),
        mkPrice(C.id, "2021-03-31", 410),
        mkPrice(C.id, "2022-08-22", 620),
        mkPrice(C.id, "2022-09-05", 630),
      ],
      transactions: [
        buy(broker.id, C.id, "2020-09-14", 1, 2000),
        dividend(bank.id, C.id, "2020-11-06", 12),
        dividend(bank.id, C.id, "2021-02-19", 8),
        buy(broker.id, C.id, "2021-03-17", 1, 1950),
        sell(broker.id, C.id, "2022-08-22", 2, 3100),
        dividend(bank.id, C.id, "2022-09-05", 25),
      ],
    });
    // 2020-09-14 buy into nothing      400/2000                = 0.2
    // 2020-11-06 dividend 12           420/400 × (420+12)/420
    // 2021-02-19 dividend 8            380/420 × (380+8)/380
    // 2021-02-26                       360/380
    // 2021-03-17 second buy at 1950    390/360 × (2×390)/(390+1950)
    // 2021-03-31                       820/780
    // 2022-08-22 sale for 6200         1240/820 × (0+6200)/1240
    // 2022-09-05 dividend 25, nothing held: added to the sale's close   6225/6200
    // product = 72459/133000 (≈ 0.544805); the month-end method gave (820 − 1950)/360 < 0 for March 2021 → -100%
    const r = scopeReturns(buildAnalytics(input), { kind: "instrument", instrumentId: C.id }, "2020-09-13", "2024-12-31");
    expect(near(r.twr.cumulative, D(72459).div(133000).minus(1))).toBe(true);
    expect(r.twr.skipped).toBe(0);
  });

  it("a share split later: bought, sold to zero, bought again years later, topped up mid-month (was -100%)", () => {
    const broker = mkAccount({ id: "ap-broker", type: "broker" });
    const A = mkInstrument({ id: "ap-x" });
    const input = ledger({
      accounts: [broker],
      instruments: [A],
      prices: [
        mkPrice(A.id, "2018-10-09", 12),
        mkPrice(A.id, "2018-12-31", 9),
        mkPrice(A.id, "2019-08-20", 8),
        mkPrice(A.id, "2023-05-04", 90),
        mkPrice(A.id, "2024-01-31", 80),
        mkPrice(A.id, "2024-02-12", 84),
        mkPrice(A.id, "2024-02-29", 85),
        mkPrice(A.id, "2024-12-31", 100),
      ],
      transactions: [
        buy(broker.id, A.id, "2018-10-09", 25, 60),
        sell(broker.id, A.id, "2019-08-20", 25, 40),
        buy(broker.id, A.id, "2023-05-04", 80, 450),
        buy(broker.id, A.id, "2024-02-12", 40, 420),
      ],
    });
    // 2018-10-09 buy 1500 into nothing   300/1500                      = 0.2
    // 2018-12-31                         225/300                       = 0.75
    // 2019-08-20 sold for 1000           200/225 × (0+1000)/200        = 200/225 × 5
    // empty until 2023-05-04: not measured
    // 2023-05-04 buy 36000 into nothing  7200/36000                    = 0.2
    // 2024-01-31                         6400/7200
    // 2024-02-12 top-up of 16800         6720/6400 × 10080/(6720+16800) = 6720/6400 × 3/7
    // 2024-02-29, 2024-12-31             10200/10080 × 12000/10200
    // product = 4/63; the month-end method gave (10200 − 16800)/6400 < 0 for February 2024 → -100%
    const r = scopeReturns(buildAnalytics(input), { kind: "instrument", instrumentId: A.id }, "2018-10-08", "2024-12-31");
    expect(near(r.twr.cumulative, D(4).div(63).minus(1))).toBe(true);
    expect(r.twr.skipped).toBe(0);
  });

  it("a gold ETF traded at the stored price: buys in the middle of rising months over a five-year window (was inflated)", () => {
    // Traded at the stored price, so the TWR is the price ratio 150/100 = 1.5 whatever was bought.
    // Month-end sampling with flows at the month's end credited each new purchase's rise to the money already
    // there: March 2020 read (10890 − 9000)/1000 = 1.89 for a month the price rose 10% from 90, June 2021
    // 1.424 for 1.222; the whole window came out at +239.7% instead of +50%.
    const broker = mkAccount({ id: "gb-broker", type: "broker" });
    const G = mkInstrument({ id: "gb-x", kind: "etf" });
    const input = ledger({
      accounts: [broker],
      instruments: [G],
      prices: [
        mkPrice(G.id, "2019-06-10", 100),
        mkPrice(G.id, "2020-03-10", 90),
        mkPrice(G.id, "2020-03-31", 99),
        mkPrice(G.id, "2021-06-15", 110),
        mkPrice(G.id, "2021-06-30", 121),
        mkPrice(G.id, "2022-10-12", 130),
        mkPrice(G.id, "2022-10-31", 117),
        mkPrice(G.id, "2024-12-31", 150),
      ],
      transactions: [
        buy(broker.id, G.id, "2019-06-10", 10, 100),
        buy(broker.id, G.id, "2020-03-10", 100, 90),
        buy(broker.id, G.id, "2021-06-15", 200, 110),
        sell(broker.id, G.id, "2022-10-12", 50, 130),
      ],
    });
    const r = returnsReport(buildAnalytics(input), "2019-12-31", "2024-12-31");
    const g = r.instruments.find((s) => s.key === `instrument:${G.id}`)!;
    expect(near(g.twr.cumulative, D("0.5"))).toBe(true);
    expect(g.twr.annualised!.toNumber()).toBeCloseTo(Math.pow(1.5, 365 / 1827) - 1, 12);
    // the multi-scope sweep and the single-scope call agree
    const alone = scopeReturns(buildAnalytics(input), { kind: "instrument", instrumentId: G.id }, "2019-12-31", "2024-12-31");
    expect(alone.twr.cumulative!.toFixed()).toBe(g.twr.cumulative!.toFixed());
  });
});

describe("valuing the flow days", () => {
  it("first money into an empty portfolio: the day's fee and close-vs-trade price count", () => {
    // 1010 deposited, 10 bought at 100 + 10 fee, close 105: 1050/1010; then 110: × 1100/1050 → 110/101
    const broker = mkAccount({ id: "fe-broker", type: "broker" });
    const S = mkInstrument({ id: "fe-x" });
    const input = ledger({
      accounts: [broker],
      instruments: [S],
      prices: [mkPrice(S.id, "2024-01-02", 105), mkPrice(S.id, "2024-01-03", 110)],
      transactions: [deposit(broker.id, "2024-01-02", 1010), buy(broker.id, S.id, "2024-01-02", 10, 100, { fees: 10 })],
    });
    const r = scopeReturns(buildAnalytics(input), { kind: "portfolio" }, "2024-01-01", "2024-01-03");
    expect(near(r.twr.cumulative, D(110).div(101).minus(1))).toBe(true);
    expect(r.twr.skipped).toBe(0);
  });

  it("a day with no price uses the engine's value: at cost before the first NAV, the last price after", () => {
    // 1000 units for 10000 a week before the first NAV: at cost, so the buy is worth what it cost (× 1).
    // NAV 10.5, then 11 on Friday; 100 more bought on Saturday at 11 (no price that day: Friday's carries, × 1);
    // 12.1 at the end. 10.5/10 × 11/10.5 × 12.1/11 = 1.21
    const broker = mkAccount({ id: "np-broker", type: "broker" });
    const F = mkInstrument({ id: "np-fund", kind: "mf" });
    const input = ledger({
      accounts: [broker],
      instruments: [F],
      prices: [mkPrice(F.id, "2025-03-10", "10.5"), mkPrice(F.id, "2025-04-04", 11), mkPrice(F.id, "2025-06-30", "12.1")],
      transactions: [buy(broker.id, F.id, "2025-03-03", 1000, 10), buy(broker.id, F.id, "2025-04-05", 100, 11)],
    });
    const r = scopeReturns(buildAnalytics(input), { kind: "instrument", instrumentId: F.id }, "2025-03-02", "2025-06-30");
    expect(near(r.twr.cumulative, D("0.21"))).toBe(true);
  });

  it("an account valued as a whole (EPF): a contribution is money in, not a loss", () => {
    // Valuation 1,00,000 on 2024-03-31; 10,000 contributed on 04-10, 05-10 and on 2025-03-31, the day of the
    // next valuation (1,39,000, an end-of-day figure that holds that day's contribution). Rolled forward the
    // account is 1,20,000 on 2025-03-30, worth 1,29,000 just before the last contribution: 1.075, i.e. 7.5%.
    const epf = mkAccount({ id: "epf-acc", type: "epf" });
    const input = ledger({
      accounts: [epf],
      valuations: [mkValuation({ accountId: epf.id, date: "2024-03-31", value: 100000 }), mkValuation({ accountId: epf.id, date: "2025-03-31", value: 139000 })],
      transactions: [deposit(epf.id, "2024-04-10", 10000), deposit(epf.id, "2024-05-10", 10000), deposit(epf.id, "2025-03-31", 10000)],
    });
    const r = scopeReturns(buildAnalytics(input), { kind: "portfolio" }, "2024-03-31", "2025-03-31");
    expect(near(r.twr.cumulative, D("0.075"))).toBe(true);
    expect(near(r.twr.annualised, D("0.075"))).toBe(true);
    const last = r.series[r.series.length - 1]!;
    expect(last.before!.toFixed()).toBe("129000");
    expect(last.value.toFixed()).toBe("139000");
  });
});
