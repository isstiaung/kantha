// Vested options are worth max(0, fair value - strike) x vested options, the
// fair value per share entered on the grant (its price, a manual price); vesting is value arriving, not gain; the Settings
// toggle decides whether they count in net worth. Synthetic data.
import { describe, expect, it } from "vitest";
import type { EngineInput } from "@/core/engine/valuation";
import { mkAccount, mkFx, mkInstrument, mkPrice, mkTxn } from "@/core/engine/testutil";
import { netWorthAt } from "@/core/engine/networth";
import { buildAnalytics } from "./context";
import { scopeReturns } from "./returns";

const plan = mkAccount({ id: "ev-plan", type: "esop_plan", currency: "USD", country: "US" });
// the instrument form proposes "projected" for a grant: vested options are equity all the same while the toggle is on
const OPT = mkInstrument({ id: "ev-opt", kind: "option_grant", assetClass: "projected", currency: "USD" });
const input = (over: Partial<EngineInput> = {}): EngineInput => ({
  accounts: [plan],
  instruments: [OPT],
  // the fair value per share, entered on the grant
  prices: [mkPrice(OPT.id, "2024-01-01", 40, "USD"), mkPrice(OPT.id, "2024-06-01", 50, "USD")],
  fxRates: [mkFx("USD", "INR", "2023-01-01", 80)],
  valuations: [],
  transactions: [
    mkTxn({ accountId: plan.id, instrumentId: OPT.id, type: "GRANT", tradeDate: "2023-01-01", quantity: 1000, price: 10, amount: 10_000, currency: "USD", raw: { grantId: "G1" } }),
    // a vest that names its grant but no strike takes the grant's
    mkTxn({ accountId: plan.id, instrumentId: OPT.id, type: "VEST", tradeDate: "2024-01-01", quantity: 250, amount: 0, currency: "USD", raw: { grantId: "G1" } }),
  ],
  ...over,
});

describe("vested ESOP options", () => {
  it("are in net worth at (fair value - strike) x vested, as equity", () => {
    const { point } = netWorthAt(input(), "2024-06-01");
    // (50 - 10) x 250 = 10,000 USD at 80 = 8,00,000
    expect(point.totalInr.toFixed()).toBe("800000");
    expect(point.byAssetClass["equity"]?.toFixed()).toBe("800000");
  });

  it("with the Settings toggle off they are shown as projected, outside net worth", () => {
    const { point } = netWorthAt(input({ esopVestedInNetWorth: false }), "2024-06-01");
    expect(point.totalInr.toFixed()).toBe("0");
    expect(point.byAssetClass["projected"]?.toFixed()).toBe("800000");
  });

  it("a fair value below the strike is worth nothing, never less", () => {
    const { point } = netWorthAt(input({ prices: [mkPrice(OPT.id, "2024-06-01", 8, "USD")] }), "2024-06-01");
    expect(point.totalInr.toFixed()).toBe("0");
  });

  it("vesting is value arriving, not gain: only the rise in fair value after the vest is", () => {
    const r = scopeReturns(buildAnalytics(input()), { kind: "portfolio" }, "2023-12-31", "2024-06-01");
    // in on the vest day: (40 - 10) x 250 = 7,500 USD = 6,00,000; worth 8,00,000 at the end: gain 2,00,000
    expect(r.gainInr.toFixed()).toBe("200000");
  });

  it("with the toggle off the portfolio sees neither the value nor the vest", () => {
    const r = scopeReturns(buildAnalytics(input({ esopVestedInNetWorth: false })), { kind: "portfolio" }, "2023-12-31", "2024-06-01");
    expect(r.gainInr.toFixed()).toBe("0");
  });
});
