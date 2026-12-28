// More cases of units moved in kind, arrivals with no amount, and old exchange rates. Figures worked out by hand. Synthetic data only.
import { describe, expect, it } from "vitest";
import { buildValuationContext, valuePositions, type EngineInput } from "@/core/engine/valuation";
import { buildPositionBook } from "@/core/engine/positions";
import { buy, deposit, mkAccount, mkFx, mkInstrument, mkPrice, mkTxn, mkValuation } from "@/core/engine/testutil";
import { buildAnalytics } from "./context";
import { extractFlows } from "./flows";
import { scopeReturns } from "./returns";

const ledger = (o: Partial<EngineInput>): EngineInput => ({ accounts: [], instruments: [], transactions: [], prices: [], fxRates: [], valuations: [], ...o });

describe("units moved in kind between two own accounts the same day", () => {
  const a = mkAccount({ id: "f4-from", type: "broker" });
  const b = mkAccount({ id: "f4-to", type: "broker" });
  const S = mkInstrument({ id: "f4-moved" });
  const input = ledger({
    accounts: [a, b],
    instruments: [S],
    prices: [mkPrice(S.id, "2024-01-02", 100), mkPrice(S.id, "2024-06-01", 150), mkPrice(S.id, "2024-12-31", 165)],
    transactions: [
      deposit(a.id, "2024-01-02", 1000),
      buy(a.id, S.id, "2024-01-02", 10, 100),
      mkTxn({ accountId: a.id, instrumentId: S.id, type: "WITHDRAWAL", tradeDate: "2024-06-01", quantity: 10, amount: 0 }),
      mkTxn({ accountId: b.id, instrumentId: S.id, type: "DEPOSIT", tradeDate: "2024-06-01", quantity: 10, amount: 1000 }),
    ],
  });

  it("each account sees the units leave and arrive at the one figure, their worth that day: the sender earned 500, the receiver 150", () => {
    const an = buildAnalytics(input);
    // a: 1,000 in, units worth 10 x 150 = 1,500 out, nothing left: 500 earned
    expect(scopeReturns(an, { kind: "account", accountId: a.id }, "2024-01-01", "2024-12-31").gainInr.toFixed()).toBe("500");
    // b: 1,500 in, worth 10 x 165 = 1,650 at the end: 150 earned
    expect(scopeReturns(an, { kind: "account", accountId: b.id }, "2024-01-01", "2024-12-31").gainInr.toFixed()).toBe("150");
  });

  it("the holding's own scope nets the move to nothing: 1,000 paid, 1,650 held, 650 earned", () => {
    const r = scopeReturns(buildAnalytics(input), { kind: "instrument", instrumentId: S.id }, "2024-01-01", "2024-12-31");
    expect(r.netContributionInr.toFixed()).toBe("1000");
    expect(r.gainInr.toFixed()).toBe("650");
  });
});

describe("an arrival with no amount of a holding with no price but a valuation", () => {
  it("is counted at the valuation, scaled to the units, as the value itself is: 3 of 4 units valued at 400 add 300", () => {
    const acc = mkAccount({ id: "f1-acc", type: "broker" });
    const U = mkInstrument({ id: "f1-unlisted", kind: "equity" });
    const input = ledger({
      accounts: [acc],
      instruments: [U],
      // 1 unit bought for 100; 3 more arrive in kind; the account values all 4 at 400 that day and 480 at the end
      valuations: [mkValuation({ accountId: acc.id, instrumentId: U.id, date: "2024-03-01", value: 400 }), mkValuation({ accountId: acc.id, instrumentId: U.id, date: "2024-12-31", value: 480 })],
      transactions: [deposit(acc.id, "2024-01-02", 100), buy(acc.id, U.id, "2024-01-02", 1, 100), mkTxn({ accountId: acc.id, instrumentId: U.id, type: "DEPOSIT", tradeDate: "2024-03-01", quantity: 3, amount: 0 })],
    });
    const x = extractFlows(buildAnalytics(input), { kind: "portfolio" }, "2024-01-01", "2024-12-31");
    const arrival = x.flows.find((f) => f.type === "DEPOSIT" && f.instrumentId === U.id);
    expect(arrival?.amountInr.toFixed()).toBe("-300");
    // 100 + 300 put in, 480 at the end: 80 earned
    expect(x.gainInr.toFixed()).toBe("80");
  });
});

describe("a value converted at an old exchange rate says so", () => {
  const us = mkAccount({ id: "f5-us", type: "broker", currency: "USD", country: "US" });
  const S = mkInstrument({ id: "f5-share", currency: "USD", geography: "us" });
  const input = ledger({
    accounts: [us],
    instruments: [S],
    prices: [mkPrice(S.id, "2024-12-31", 10, "USD")],
    fxRates: [mkFx("USD", "INR", "2024-10-01", 80)],
    transactions: [mkTxn({ accountId: us.id, instrumentId: S.id, type: "OPENING_BALANCE", tradeDate: "2024-10-01", quantity: 5, amount: 50, currency: "USD", fxRateToInr: 80 })],
  });

  it("the valued holding carries the rate's date and that the rate, not the price, is old", () => {
    const ctx = buildValuationContext(input);
    const [v] = valuePositions(buildPositionBook(input.transactions, "2024-12-31").positions(), "2024-12-31", ctx);
    expect(v?.priceDate).toBe("2024-12-31");
    expect(v?.fxStale).toBe(true);
    expect(v?.fxDate).toBe("2024-10-01");
    expect(v?.stale).toBe(true);
  });

  it("the returns name the old exchange rate, not an old price", () => {
    const x = extractFlows(buildAnalytics(input), { kind: "portfolio" }, "2024-09-30", "2024-12-31");
    // 5 x 10 USD x 80 = 4,000
    expect(x.warnings).toContain("1 holding was converted to INR at an old exchange rate on 31 Dec 2024 (₹4,000).");
    expect(x.warnings.some((w) => w.includes("old price"))).toBe(false);
  });
});
