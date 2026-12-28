// Review of the TWR cut at every day with a flow: synthetic ledgers through buildAnalytics + scopeReturns, every expected
// figure worked out by hand in the comments.
import { describe, expect, it } from "vitest";
import type { Transaction } from "@/core/db/schema";
import type { EngineInput } from "@/core/engine/valuation";
import { buy, deposit, mkAccount, mkFx, mkInstrument, mkPrice, mkTxn, mkValuation, sell, withdrawal } from "@/core/engine/testutil";
import { D, type Dec } from "@/core/model/decimal";
import { buildAnalytics } from "./context";
import { scopeReturns } from "./returns";
import type { Scope } from "./scope";

const near = (actual: Dec | null, expected: Dec): boolean => actual !== null && actual.minus(expected).abs().lt("1e-30");
const ledger = (o: Partial<EngineInput>): EngineInput => ({ accounts: [], instruments: [], transactions: [], prices: [], fxRates: [], valuations: [], ...o });
const PORTFOLIO: Scope = { kind: "portfolio" };
const cum = (input: EngineInput, scope: Scope, from: string, to: string) => scopeReturns(buildAnalytics(input), scope, from, to).twr;
const expectTwr = (actual: Dec | null, expected: Dec): void => {
  expect(actual?.toFixed(12) ?? null).toBe(expected.toFixed(12));
};

describe("non-flow rows on a flow day (split, bonus, demerger, internal income, internal trades)", () => {
  // A split's SPLIT row is dated the ex-date and prices are traded prices. `before` values the
  // book without the day's rows, i.e. the pre-split units at the post-split price.
  const broker = mkAccount({ id: "rv-sp-broker", type: "broker" });
  const S = mkInstrument({ id: "rv-sp-s" });
  const prices = [mkPrice(S.id, "2024-01-02", 500), mkPrice(S.id, "2024-02-01", 100), mkPrice(S.id, "2024-03-01", 110)];
  const split = (extra: Transaction[]): EngineInput =>
    ledger({
      accounts: [broker],
      instruments: [S],
      prices,
      transactions: [
        deposit(broker.id, "2024-01-02", 50000),
        buy(broker.id, S.id, "2024-01-02", 100, 500),
        mkTxn({ accountId: broker.id, instrumentId: S.id, type: "SPLIT", tradeDate: "2024-02-01", quantity: 400 }),
        ...extra,
      ],
    });

  it("a 5:1 split on a day with a deposit is no return (portfolio)", () => {
    // 01-02 50,000 in, 100 @ 500                              × 1
    // 02-01 500 units @ 100 = 50,000 before; 1,00,000 cash in  × 1 × 1
    // 03-01 55,000 + 1,00,000 on 1,50,000                      × 155/150
    // TWR = 31/30 - 1 = +3.33%. With no deposit that day the same ledger gives exactly that.
    expectTwr(cum(split([]), PORTFOLIO, "2024-01-01", "2024-03-01").cumulative, D(55000).div(50000).minus(1));
    expectTwr(cum(split([deposit(broker.id, "2024-02-01", 100000)]), PORTFOLIO, "2024-01-01", "2024-03-01").cumulative, D(31).div(30).minus(1));
  });

  it("a 5:1 split on the day more is bought is no return (instrument)", () => {
    // 50,000 → 51,000 after 1,000 more at 100 → 510 × 110 = 56,100: TWR = 1.1 - 1
    expectTwr(cum(split([buy(broker.id, S.id, "2024-02-01", 10, 100)]), { kind: "instrument", instrumentId: S.id }, "2024-01-01", "2024-03-01").cumulative, D("0.1"));
  });

  it("a 1:1 bonus on the day more is bought is no return (instrument)", () => {
    const B = mkInstrument({ id: "rv-bo-b" });
    const input = ledger({
      accounts: [broker],
      instruments: [B],
      prices: [mkPrice(B.id, "2024-01-02", 500), mkPrice(B.id, "2024-02-01", 250), mkPrice(B.id, "2024-03-01", 275)],
      transactions: [
        buy(broker.id, B.id, "2024-01-02", 100, 500),
        mkTxn({ accountId: broker.id, instrumentId: B.id, type: "BONUS", tradeDate: "2024-02-01", quantity: 100 }),
        buy(broker.id, B.id, "2024-02-01", 10, 250),
      ],
    });
    // 200 units @ 250 = 50,000 before; + 2,500 at the close's price; × 275/250
    expectTwr(cum(input, { kind: "instrument", instrumentId: B.id }, "2024-01-01", "2024-03-01").cumulative, D("0.1"));
  });

  it("a demerger on a day with a deposit is no return (portfolio)", () => {
    const P = mkInstrument({ id: "rv-dm-parent" });
    const C = mkInstrument({ id: "rv-dm-child" });
    const base = (extra: Transaction[]): EngineInput =>
      ledger({
        accounts: [broker],
        instruments: [P, C],
        prices: [mkPrice(P.id, "2024-01-02", 1000), mkPrice(P.id, "2024-02-01", 950), mkPrice(C.id, "2024-02-01", 50), mkPrice(P.id, "2024-03-01", 1045), mkPrice(C.id, "2024-03-01", 55)],
        transactions: [
          deposit(broker.id, "2024-01-02", 100000),
          buy(broker.id, P.id, "2024-01-02", 100, 1000),
          mkTxn({ accountId: broker.id, instrumentId: P.id, type: "CORP_ACTION", tradeDate: "2024-02-01", quantity: 0, raw: { costFraction: "0.05" } }),
          mkTxn({ accountId: broker.id, instrumentId: C.id, type: "DEPOSIT", tradeDate: "2024-02-01", quantity: 100, amount: 5000, raw: { inKind: "demerger", acquiredDate: "2024-01-02" } }),
          ...extra,
        ],
      });
    // 02-01: 95,000 parent + 5,000 child = 1,00,000 (× 1); 03-01 1,10,000 (× 1.1). With 1,00,000 deposited on
    // 02-01 and held as cash: × 1 up to it, × 1 for it, then 2,10,000 on 2,00,000 (× 1.05).
    expectTwr(cum(base([]), PORTFOLIO, "2024-01-01", "2024-03-01").cumulative, D("0.1"));
    expectTwr(cum(base([deposit(broker.id, "2024-02-01", 100000)]), PORTFOLIO, "2024-01-01", "2024-03-01").cumulative, D("0.05"));
  });

  it("a dividend credited to the broker on a deposit day earns on the money that was there (portfolio)", () => {
    const X = mkInstrument({ id: "rv-dv-x" });
    const input = (extra: Transaction[]): EngineInput =>
      ledger({
        accounts: [broker],
        instruments: [X],
        prices: [mkPrice(X.id, "2024-01-02", 100), mkPrice(X.id, "2024-03-01", 100)],
        transactions: [
          deposit(broker.id, "2024-01-02", 10000),
          buy(broker.id, X.id, "2024-01-02", 100, 100),
          mkTxn({ accountId: broker.id, instrumentId: X.id, type: "DIVIDEND", tradeDate: "2024-02-01", amount: 500 }),
          ...extra,
        ],
      });
    // 500 on the 10,000 held: × 1.05; the 90,000 arrives at the close (× 1)
    expectTwr(cum(input([]), PORTFOLIO, "2024-01-01", "2024-03-01").cumulative, D("0.05"));
    expectTwr(cum(input([deposit(broker.id, "2024-02-01", 90000)]), PORTFOLIO, "2024-01-01", "2024-03-01").cumulative, D("0.05"));
  });

  it("a transfer between two portfolio brokers does not dilute that day's trading loss", () => {
    const A = mkAccount({ id: "rv-tr-a", type: "broker" });
    const B = mkAccount({ id: "rv-tr-b", type: "broker" });
    const X = mkInstrument({ id: "rv-tr-x" });
    const input = (extra: Transaction[]): EngineInput =>
      ledger({
        accounts: [A, B],
        instruments: [X],
        prices: [mkPrice(X.id, "2024-01-02", 100), mkPrice(X.id, "2024-02-01", 100), mkPrice(X.id, "2024-03-01", 100)],
        transactions: [
          deposit(A.id, "2024-01-02", 100000),
          deposit(B.id, "2024-01-02", 21000),
          buy(B.id, X.id, "2024-01-02", 100, 100),
          buy(B.id, X.id, "2024-02-01", 100, 110), // 1,000 above the close
          ...extra,
        ],
      });
    // start 1,21,000 (window opens after the first deposits); 02-01 close 1,20,000: TWR = 120/121 - 1
    const expected = D(120).div(121).minus(1);
    expectTwr(cum(input([]), PORTFOLIO, "2024-01-02", "2024-03-01").cumulative, expected);
    expectTwr(cum(input([withdrawal(A.id, "2024-02-01", 100000), deposit(B.id, "2024-02-01", 100000)]), PORTFOLIO, "2024-01-02", "2024-03-01").cumulative, expected);
  });
});

describe("income after exit", () => {
  const broker = mkAccount({ id: "rv-ie-broker", type: "broker" });
  const X = mkInstrument({ id: "rv-ie-x" });
  const prices = [mkPrice(X.id, "2024-01-02", 100), mkPrice(X.id, "2024-02-01", 120), mkPrice(X.id, "2024-04-01", 60), mkPrice(X.id, "2024-05-01", 66)];
  const base = [buy(broker.id, X.id, "2024-01-02", 10, 100), sell(broker.id, X.id, "2024-02-01", 10, 120)];
  const div = mkTxn({ accountId: broker.id, instrumentId: X.id, type: "DIVIDEND", tradeDate: "2024-04-01", amount: 30 });
  const scope: Scope = { kind: "instrument", instrumentId: X.id };

  it("a dividend after the sale goes onto the sale's close: 1.2 × 1230/1200", () => {
    const r = cum(ledger({ accounts: [broker], instruments: [X], prices, transactions: [...base, div] }), scope, "2024-01-01", "2024-03-01");
    expectTwr(r.cumulative, D("0.2"));
    const r2 = cum(ledger({ accounts: [broker], instruments: [X], prices, transactions: [...base, div] }), scope, "2024-01-01", "2024-04-15");
    expectTwr(r2.cumulative, D("1.2").times(D(1230).div(1200)).minus(1));
    expect(r2.skipped).toBe(0);
  });

  it("... also when the holding is bought again on the day the dividend is paid", () => {
    // 1.2 × 1230/1200 (the old holding's income) × 300/300 (5 bought at the close's 60) × 66/60
    const r = cum(ledger({ accounts: [broker], instruments: [X], prices, transactions: [...base, div, buy(broker.id, X.id, "2024-04-01", 5, 60)] }), scope, "2024-01-01", "2024-05-01");
    expectTwr(r.cumulative, D("1.2").times(D(1230).div(1200)).times("1.1").minus(1));
  });
});

describe("account valued as a whole, FX, window ends, same-day round trip, income booked in a bank, month-end report dates", () => {
  it("EPF partial withdrawal on the day of an end-of-day valuation", () => {
    // 1,00,000 → 1,04,000 just before 20,000 is withdrawn (valuation 84,000 holds it) → 88,200: 1.04 × 1.05
    const epf = mkAccount({ id: "rv-epf", type: "epf" });
    const input = ledger({
      accounts: [epf],
      valuations: [mkValuation({ accountId: epf.id, date: "2024-03-31", value: 100000 }), mkValuation({ accountId: epf.id, date: "2024-09-30", value: 84000 }), mkValuation({ accountId: epf.id, date: "2025-03-31", value: 88200 })],
      transactions: [withdrawal(epf.id, "2024-09-30", 20000)],
    });
    const r = scopeReturns(buildAnalytics(input), PORTFOLIO, "2024-03-31", "2025-03-31");
    expectTwr(r.twr.cumulative, D("1.04").times("1.05").minus(1));
    expect(r.series.find((s) => s.date === "2024-09-30")!.before!.toFixed()).toBe("104000");
  });

  it("a USD holding with a deposit-and-buy and an FX move the same day", () => {
    const us = mkAccount({ id: "rv-us", type: "broker", currency: "USD", country: "US" });
    const U = mkInstrument({ id: "rv-us-u", currency: "USD", geography: "us" });
    const input = ledger({
      accounts: [us],
      instruments: [U],
      prices: [mkPrice(U.id, "2024-01-02", 100, "USD"), mkPrice(U.id, "2024-02-01", 110, "USD"), mkPrice(U.id, "2024-03-01", 121, "USD")],
      fxRates: [mkFx("USD", "INR", "2024-01-01", 80), mkFx("USD", "INR", "2024-02-01", 82)],
      transactions: [
        deposit(us.id, "2024-01-02", 1000, { currency: "USD", fxRateToInr: 80 }),
        buy(us.id, U.id, "2024-01-02", 10, 100, { currency: "USD", fxRateToInr: 80 }),
        deposit(us.id, "2024-02-01", 1100, { currency: "USD", fxRateToInr: 82 }),
        buy(us.id, U.id, "2024-02-01", 10, 110, { currency: "USD", fxRateToInr: 82 }),
      ],
    });
    // 80,000 → 10 × 110 × 82 = 90,200 before (× 1.1275); 90,200 in, close 1,80,400 (× 1); × 1.1
    expectTwr(cum(input, PORTFOLIO, "2024-01-01", "2024-03-01").cumulative, D("1.1275").times("1.1").minus(1));
  });

  it("flows on the window's first and last day; a no-flow window ≥ 365 days: TWR = XIRR = simple return", () => {
    const broker = mkAccount({ id: "rv-ends", type: "broker" });
    const X = mkInstrument({ id: "rv-ends-x" });
    const input = ledger({
      accounts: [broker],
      instruments: [X],
      prices: [mkPrice(X.id, "2023-06-01", 100), mkPrice(X.id, "2024-07-15", 115)],
      transactions: [deposit(broker.id, "2023-06-01", 10000), buy(broker.id, X.id, "2023-06-01", 100, 100), deposit(broker.id, "2024-07-15", 5000)],
    });
    const r = scopeReturns(buildAnalytics(input), PORTFOLIO, "2023-06-01", "2024-07-15");
    expectTwr(r.twr.cumulative, D("0.15")); // the last-day deposit sits as cash at the close
    const noFlow = scopeReturns(buildAnalytics(input), { kind: "instrument", instrumentId: X.id }, "2023-06-01", "2024-07-15");
    const simple = Math.pow(1.15, 365 / 410) - 1;
    expect(noFlow.twr.days).toBe(410);
    expect(noFlow.twr.annualised!.toNumber()).toBeCloseTo(simple, 12);
    expect(noFlow.xirr.rate!.toNumber()).toBeCloseTo(simple, 6);
  });

  it("bought and sold the same day from nothing: the day's own gain (gross flows)", () => {
    const broker = mkAccount({ id: "rv-rt", type: "broker" });
    const X = mkInstrument({ id: "rv-rt-x" });
    const input = ledger({
      accounts: [broker],
      instruments: [X],
      prices: [mkPrice(X.id, "2024-02-01", 103)],
      transactions: [buy(broker.id, X.id, "2024-02-01", 10, 100), sell(broker.id, X.id, "2024-02-01", 10, 105)],
    });
    expectTwr(cum(input, { kind: "instrument", instrumentId: X.id }, "2024-01-01", "2024-03-01").cumulative, D("0.05"));
  });

  it("income booked in a bank counts in the holding's and the portfolio's TWR", () => {
    const broker = mkAccount({ id: "rv-gap-broker", type: "broker" });
    const bank = mkAccount({ id: "rv-gap-bank", type: "bank" });
    const X = mkInstrument({ id: "rv-gap-x" });
    const input = ledger({
      accounts: [broker, bank],
      instruments: [X],
      prices: [mkPrice(X.id, "2024-01-02", 100), mkPrice(X.id, "2024-03-01", 100)],
      transactions: [deposit(broker.id, "2024-01-02", 10000), buy(broker.id, X.id, "2024-01-02", 100, 100), mkTxn({ accountId: bank.id, instrumentId: X.id, type: "DIVIDEND", tradeDate: "2024-02-01", amount: 500 })],
    });
    expectTwr(cum(input, { kind: "instrument", instrumentId: X.id }, "2024-01-02", "2024-03-01").cumulative, D("0.05"));
    expectTwr(cum(input, PORTFOLIO, "2024-01-02", "2024-03-01").cumulative, D("0.05"));
  });

  it("month-end report dates beyond 3 years: a mid-month top-up is timed on its own day", () => {
    const broker = mkAccount({ id: "rv-me", type: "broker" });
    const X = mkInstrument({ id: "rv-me-x" });
    const input = ledger({
      accounts: [broker],
      instruments: [X],
      prices: [mkPrice(X.id, "2020-01-31", 100), mkPrice(X.id, "2022-06-14", 150), mkPrice(X.id, "2022-06-30", 120), mkPrice(X.id, "2024-12-31", 132)],
      transactions: [deposit(broker.id, "2020-01-31", 1000), buy(broker.id, X.id, "2020-01-31", 10, 100), deposit(broker.id, "2022-06-14", 15000), buy(broker.id, X.id, "2022-06-14", 100, 150)],
    });
    // the price ratio 132/100 whatever was bought mid-month
    expect(near(cum(input, PORTFOLIO, "2020-01-31", "2024-12-31").cumulative, D("0.32"))).toBe(true);
  });
});
