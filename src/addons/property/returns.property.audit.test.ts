// AUDIT. A property's arrival is booked at the previous owner's cost (or at nothing) while it is valued at its
// estimate from that day on (the first estimate is carried back), and every holding is inside the portfolio scope
// (`isPortfolio` is true for any instrument position, although `property` is not in PORTFOLIO_ACCOUNT_TYPES). The
// difference between the estimate and the booked cost is reported as the PORTFOLIO's gain on the arrival day.
// Synthetic data only.
import { describe, expect, it } from "vitest";
import type { EngineInput } from "@/core/engine/valuation";
import { buy, deposit, mkAccount, mkInstrument, mkPrice, mkTxn } from "@/core/engine/testutil";
import { D } from "@/core/model/decimal";
import { buildAnalytics } from "@/core/analytics/context";
import { returnsReport } from "@/core/analytics/returns";

const ledger = (o: Partial<EngineInput>): EngineInput => ({ accounts: [], instruments: [], transactions: [], prices: [], fxRates: [], valuations: [], ...o });

const broker = mkAccount({ id: "pa-broker", type: "broker" });
const property = mkAccount({ id: "pa-property", type: "property" });
const FUND = mkInstrument({ id: "pa-fund", kind: "mf" });
const HOUSE = mkInstrument({ id: "pa-house", kind: "real_estate", assetClass: "real_estate", liquidity: "illiquid" });

// A fund that never moves: 10,000 units at 100 = 10,00,000 from 2020 to 2026.
// A 30% share of a house arrives on 2023-06-20 (inherited), as PropertyDialog books it: an in-kind DEPOSIT of 0.3 units.
// The only estimate, 80,00,000 for the whole house, is dated 2026-10-05 and carried back: the share is worth
// 24,00,000 on every day it is held. Nothing in this ledger ever changes in value.
const input = (arrivalAmount: number): EngineInput =>
  ledger({
    accounts: [broker, property],
    instruments: [FUND, HOUSE],
    prices: [mkPrice(FUND.id, "2020-01-01", 100), mkPrice(FUND.id, "2026-12-01", 100), mkPrice(HOUSE.id, "2026-10-05", 8_000_000)],
    transactions: [
      deposit(broker.id, "2020-01-01", 1_000_000),
      buy(broker.id, FUND.id, "2020-01-01", 10_000, 100),
      mkTxn({ accountId: property.id, instrumentId: HOUSE.id, type: "DEPOSIT", tradeDate: "2023-06-20", quantity: "0.3", amount: arrivalAmount, raw: { property: "inherited", acquiredDate: "1998-11-10" } }),
    ],
  });

describe("an inherited property and the portfolio's return", () => {
  it("arrival booked at the share of the original price (90,000): the portfolio earned nothing, not 23,10,000", () => {
    const p = returnsReport(buildAnalytics(input(90_000)), "2019-12-31", "2026-12-01").portfolio;
    // by hand: end 10,00,000 + 24,00,000 = 34,00,000. The fund is flat and the share is worth 24,00,000 on the day it
    // arrives and on the last day, so the gain is 0 and the TWR is 0, whether the house is counted in the portfolio
    // (its arrival is then 24,00,000 of new money) or left out of it.
    // as built: net contributions 10,90,000, gain 23,10,000, XIRR 18.5%/yr, TWR (10,00,000 + 24,00,000) / (10,00,000 + 90,000) - 1 = +211.93%
    expect(p.gainInr.toFixed(0)).toBe("0");
    expect(p.twr.cumulative!.abs().lt("0.000001")).toBe(true);
  });

  it("arrival booked with no original price: the flow is 'counted as zero' while the valuation carries the estimate back", () => {
    const p = returnsReport(buildAnalytics(input(0)), "2019-12-31", "2026-12-01").portfolio;
    // flows.ts prices an in-kind row with prices.latest (nothing on or before 2023-06-20); valuation.ts prices the holding with
    // prices.estimate (the first estimate, carried back). as built: gain 24,00,000, TWR +240%
    expect(p.gainInr.toFixed(0)).toBe("0");
    expect(p.twr.cumulative!.abs().lt("0.000001")).toBe(true);
    expect(D(p.endValueInr).toFixed(0)).toBe("3400000");
  });
});
