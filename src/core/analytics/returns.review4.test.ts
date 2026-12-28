// REVIEW 4: valuation, lots and returns. Each test states a figure worked out by hand.
// Synthetic data only.
import { describe, expect, it } from "vitest";
import type { EngineInput } from "@/core/engine/valuation";
import { buy, deposit, mkAccount, mkFx, mkInstrument, mkPrice, mkTxn, mkValuation } from "@/core/engine/testutil";
import { buildAnalytics } from "./context";
import { scopeReturns } from "./returns";

const ledger = (o: Partial<EngineInput>): EngineInput => ({ accounts: [], instruments: [], transactions: [], prices: [], fxRates: [], valuations: [], ...o });

describe("review4: units that arrive in kind, valued by hand", () => {
  it("a hand-valued holding entered at its old cost on the day of its first valuation: the TWR is the valuations' ratio, +10%, not +65%", () => {
    const other = mkAccount({ id: "r4-other", type: "broker" });
    const H = mkInstrument({ id: "r4-hand", manualValued: true });
    const input = ledger({
      accounts: [other],
      instruments: [H],
      // paid 100 long ago; worth 150 the day it is entered, 165 at the end
      valuations: [mkValuation({ accountId: other.id, instrumentId: H.id, date: "2024-01-01", value: 150 }), mkValuation({ accountId: other.id, instrumentId: H.id, date: "2024-06-30", value: 165 })],
      transactions: [mkTxn({ accountId: other.id, instrumentId: H.id, type: "OPENING_BALANCE", tradeDate: "2024-01-01", quantity: 1, amount: 100 })],
    });
    const r = scopeReturns(buildAnalytics(input), { kind: "portfolio" }, "2023-12-31", "2024-06-30");
    // money put in stays what was paid: gain 165 - 100 = 65
    expect(r.gainInr.toFixed()).toBe("65");
    // by hand: held from 150 to 165 with nothing else: +10%. As built the arrival day links 150/100 first: 1.5 x 1.1 - 1 = +65%
    expect(r.twr.cumulative!.toFixed(4)).toBe("0.1000");
  });
});

describe("review4: a holding nothing ever values arriving in a window sampled by month", () => {
  it("a free entitlement credited in July does not take July's +20% out of the five-year TWR", () => {
    const broker = mkAccount({ id: "r4-broker", type: "broker" });
    const F = mkInstrument({ id: "r4-fund", kind: "etf" });
    const RE = mkInstrument({ id: "r4-re", kind: "equity" });
    const input = ledger({
      accounts: [broker],
      instruments: [F, RE],
      prices: [mkPrice(F.id, "2021-01-01", 100), mkPrice(F.id, "2022-07-31", 120), mkPrice(F.id, "2024-12-31", 120)],
      transactions: [
        deposit(broker.id, "2021-01-01", 1000),
        buy(broker.id, F.id, "2021-01-01", 10, 100),
        // zero cost, no price ever: worth nothing to the valuation before, on and after the day
        mkTxn({ accountId: broker.id, instrumentId: RE.id, type: "BONUS", tradeDate: "2022-07-15", quantity: 5, amount: 0 }),
      ],
    });
    const r = scopeReturns(buildAnalytics(input), { kind: "portfolio" }, "2020-12-31", "2024-12-31");
    // by hand: 1000 becomes 1200 with no flow after the first day: +20%. As built the sub-period 30 June -> 31 July is not
    // measured because the entitlement is "left out" at its end and not at its start: TWR 0%
    expect(r.gainInr.toFixed()).toBe("200");
    expect(r.twr.cumulative!.toFixed(4)).toBe("0.2000");
  });
});

describe("review4: in-kind arrivals in a foreign currency whose row carries the rate its cost was paid at", () => {
  const us = mkAccount({ id: "r4-us", type: "broker", currency: "USD", country: "US" });
  const S = mkInstrument({ id: "r4-share", currency: "USD", geography: "us" });
  const market = { prices: [mkPrice(S.id, "2024-01-01", 100, "USD"), mkPrice(S.id, "2024-12-31", 100, "USD")], fxRates: [mkFx("USD", "INR", "2024-01-01", 80), mkFx("USD", "INR", "2024-12-31", 80)] };

  it("the TWR links the arrival at the day's worth in rupees (day's rate): flat price, flat rate, 0%, not +14%", () => {
    const input = ledger({
      accounts: [us],
      instruments: [S],
      ...market,
      // 10 shares that cost 500 USD when a dollar was 70; entered when they are worth 1000 USD and a dollar is 80
      transactions: [mkTxn({ accountId: us.id, instrumentId: S.id, type: "OPENING_BALANCE", tradeDate: "2024-01-01", quantity: 10, amount: 500, currency: "USD", fxRateToInr: 70 })],
    });
    const r = scopeReturns(buildAnalytics(input), { kind: "portfolio" }, "2023-12-31", "2024-12-31");
    // money in: 500 x 70 = 35,000; value 1000 x 80 = 80,000 at both ends
    expect(r.gainInr.toFixed()).toBe("45000");
    // as built: the day's worth is turned into rupees at the row's old rate, 1000 x 70 = 70,000, against a value of 80,000
    expect(r.twr.cumulative!.toFixed(4)).toBe("0.0000");
  });

  it("units the row says were acquired earlier add the day's value as money in: no gain on the day", () => {
    const input = ledger({
      accounts: [us],
      instruments: [S],
      ...market,
      transactions: [mkTxn({ accountId: us.id, instrumentId: S.id, type: "OPENING_BALANCE", tradeDate: "2024-01-01", quantity: 10, amount: 500, currency: "USD", fxRateToInr: 70, raw: { acquiredDate: "2015-01-01" } })],
    });
    const r = scopeReturns(buildAnalytics(input), { kind: "portfolio" }, "2023-12-31", "2024-12-31");
    // by hand: worth 1000 USD x 80 = 80,000 in, 80,000 held to the end: gain 0. As built: 1000 x 70 = 70,000 in, gain 10,000
    expect(r.gainInr.toFixed()).toBe("0");
  });
});

describe("review4: units that arrive in kind with no amount, valued by hand", () => {
  it("add the day's value as money put in: gain 15, not the whole 165", () => {
    const other = mkAccount({ id: "r4-other2", type: "broker" });
    const H = mkInstrument({ id: "r4-hand2", manualValued: true });
    const input = ledger({
      accounts: [other],
      instruments: [H],
      valuations: [mkValuation({ accountId: other.id, instrumentId: H.id, date: "2024-01-01", value: 150 }), mkValuation({ accountId: other.id, instrumentId: H.id, date: "2024-06-30", value: 165 })],
      transactions: [mkTxn({ accountId: other.id, instrumentId: H.id, type: "OPENING_BALANCE", tradeDate: "2024-01-01", quantity: 1, amount: 0 })],
    });
    const r = scopeReturns(buildAnalytics(input), { kind: "portfolio" }, "2023-12-31", "2024-06-30");
    // by hand: worth 150 the day it arrives, 165 at the end: 15 earned. As built the arrival is "counted as zero" and all 165 is gain
    expect(r.gainInr.toFixed()).toBe("15");
  });
});

// Not introduced by this change set (the flows were so before); kept here because the position book now pairs these two rows as one move for
// the lots while the flows still count them as two unrelated crossings of the portfolio's edge.
describe("review4: units moved in kind between two own accounts the same day, the rows carrying different amounts", () => {
  it("is no money into or out of the portfolio: net contribution 1,000, gain 650", () => {
    const a = mkAccount({ id: "r4-from", type: "broker" });
    const b = mkAccount({ id: "r4-to", type: "broker" });
    const S = mkInstrument({ id: "r4-moved" });
    const input = ledger({
      accounts: [a, b],
      instruments: [S],
      prices: [mkPrice(S.id, "2024-01-02", 100), mkPrice(S.id, "2024-06-01", 150), mkPrice(S.id, "2024-12-31", 165)],
      transactions: [
        deposit(a.id, "2024-01-02", 1000),
        buy(a.id, S.id, "2024-01-02", 10, 100),
        // the sending side prints no amount; the receiving side lists the units at what was paid for them
        mkTxn({ accountId: a.id, instrumentId: S.id, type: "WITHDRAWAL", tradeDate: "2024-06-01", quantity: 10, amount: 0 }),
        mkTxn({ accountId: b.id, instrumentId: S.id, type: "DEPOSIT", tradeDate: "2024-06-01", quantity: 10, amount: 1000 }),
      ],
    });
    const r = scopeReturns(buildAnalytics(input), { kind: "portfolio" }, "2024-01-01", "2024-12-31");
    // by hand: 1,000 put in, 10 units worth 1,650 at the end: gain 650. As built: out at 1,500 (the day's worth), in at 1,000
    // (the amount): net contribution 500, gain 1,150
    expect(r.netContributionInr.toFixed()).toBe("1000");
    expect(r.gainInr.toFixed()).toBe("650");
  });
});
