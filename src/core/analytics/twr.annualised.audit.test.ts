// AUDIT. Two TWR results that cannot be right.
// (1) `annualised` uses the whole window's days, also the stretch in which the scope held nothing (which the chain rightly does
//     not measure). The Returns page shows the annualised figure whenever the window is 365 days or more
//     (ReturnsPage.twrPct), so a holding bought ten weeks ago and up 10% reads "3.2%" in the 3Y view.
// (2) One flow day on which a foreign holding has no FX rate in the table (the row itself carries its rate) values the scope at
//     zero, the chain multiplies by 0, and the TWR is -100% for the whole window whatever happens after.
// Synthetic data only.
import { describe, expect, it } from "vitest";
import type { EngineInput } from "@/core/engine/valuation";
import { buy, deposit, mkAccount, mkFx, mkInstrument, mkPrice } from "@/core/engine/testutil";
import { buildAnalytics } from "./context";
import { scopeReturns } from "./returns";

const ledger = (o: Partial<EngineInput>): EngineInput => ({ accounts: [], instruments: [], transactions: [], prices: [], fxRates: [], valuations: [], ...o });

describe("annualised TWR of a holding bought late in the window", () => {
  it("up 10% in 73 days inside a 3-year window: an annualised figure below the 10% already earned is impossible", () => {
    const broker = mkAccount({ id: "ta-broker", type: "broker" });
    const S = mkInstrument({ id: "ta-share" });
    const input = ledger({
      accounts: [broker],
      instruments: [S],
      prices: [mkPrice(S.id, "2024-10-19", 100), mkPrice(S.id, "2024-12-31", 110)],
      transactions: [deposit(broker.id, "2024-10-19", 10_000), buy(broker.id, S.id, "2024-10-19", 100, 100)],
    });
    const r = scopeReturns(buildAnalytics(input), { kind: "instrument", instrumentId: S.id }, "2021-12-31", "2024-12-31");
    // by hand: bought at 100 on 2024-10-19, 110 on 2024-12-31: +10% over 73 days.
    expect(r.twr.cumulative!.toFixed(4)).toBe("0.1000");
    // as built: days 1096, annualised 1.1^(365/1096) - 1 = 3.22%, which the page shows as the holding's TWR
    expect(r.twr.annualised === null || r.twr.annualised.gte(r.twr.cumulative!)).toBe(true);
  });
});

describe("a USD holding bought before the FX table begins", () => {
  it("is not a -100% time-weighted return", () => {
    const us = mkAccount({ id: "tb-us", type: "broker", currency: "USD", country: "US" });
    const S = mkInstrument({ id: "tb-share", currency: "USD", geography: "us" });
    const input = ledger({
      accounts: [us],
      instruments: [S],
      prices: [mkPrice(S.id, "2022-01-03", 100, "USD"), mkPrice(S.id, "2024-12-31", 150, "USD")],
      // the table's first rate is a year after the purchase; the purchase rows carry their own rate (75)
      fxRates: [mkFx("USD", "INR", "2023-01-02", 82), mkFx("USD", "INR", "2024-12-31", 85)],
      transactions: [deposit(us.id, "2022-01-03", 1000, { currency: "USD", fxRateToInr: 75 }), buy(us.id, S.id, "2022-01-03", 10, 100, { currency: "USD", fxRateToInr: 75 })],
    });
    const r = scopeReturns(buildAnalytics(input), { kind: "portfolio" }, "2022-01-02", "2024-12-31");
    // by hand: 75,000 in; 10 x 150 x 85 = 1,27,500 at the end; gain 52,500, XIRR 19.4%/yr; USD price x FX gives +70%.
    expect(r.gainInr.toFixed()).toBe("52500");
    // as built: on the purchase day the holding has no INR value, the day's factor is (0 + 0) / (0 + 75,000) = 0, TWR -100%
    expect(r.twr.cumulative === null || r.twr.cumulative.gt(-1)).toBe(true);
  });
});
