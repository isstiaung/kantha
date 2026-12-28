// AUDIT. A foreign holding is converted at the last FX rate on or before the day, however old (market.ts
// FxIndex.rate carries a rate forward without limit and returns no date). `stale` on the valued position reflects only the
// price's age, so a value resting on a year-old rate is shown as current. Synthetic data only.
import { describe, expect, it } from "vitest";
import { buy, deposit, mkAccount, mkFx, mkInstrument, mkPrice } from "./testutil";
import { netWorthAt } from "./networth";

describe("a USD share valued with a fresh price and a year-old exchange rate", () => {
  it("is flagged stale (or unpriced), not shown as a current value", () => {
    const us = mkAccount({ id: "fx-us", type: "broker", currency: "USD", country: "US" });
    const S = mkInstrument({ id: "fx-share", currency: "USD", geography: "us" });
    const { valued } = netWorthAt(
      {
        accounts: [us],
        instruments: [S],
        prices: [mkPrice(S.id, "2024-01-02", 100, "USD"), mkPrice(S.id, "2024-12-31", 100, "USD")],
        // the last rate the table holds is 364 days before the valuation day
        fxRates: [mkFx("USD", "INR", "2024-01-02", 80)],
        valuations: [],
        transactions: [deposit(us.id, "2024-01-02", 1000, { currency: "USD", fxRateToInr: 80 }), buy(us.id, S.id, "2024-01-02", 10, 100, { currency: "USD", fxRateToInr: 80 })],
      },
      "2024-12-31",
    );
    const v = valued.find((x) => x.position.instrumentId === S.id)!;
    // 10 x 100 USD x 80 = 80,000, at a rate from 2024-01-02. as built: stale false, unpriced false
    expect(v.valueInr!.toFixed()).toBe("80000");
    expect(v.stale || v.unpriced).toBe(true);
  });
});
