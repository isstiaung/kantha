// Vested ESOP options are in net worth at max(0, FMV - strike) x vested quantity. Synthetic data only.
import { describe, expect, it } from "vitest";
import { mkAccount, mkInstrument, mkPrice, mkTxn } from "./testutil";
import { netWorthAt } from "./networth";

describe("vested ESOP options", () => {
  it("1,000 granted at a strike of 10, 250 vested, FMV 50: (50 - 10) x 250 = 10,000 in net worth", () => {
    const plan = mkAccount({ id: "es-plan", type: "esop_plan" });
    const OPT = mkInstrument({ id: "es-grant", kind: "option_grant", assetClass: "equity" });
    const { point, valued } = netWorthAt(
      {
        accounts: [plan],
        instruments: [OPT],
        prices: [mkPrice(OPT.id, "2024-06-01", 50)],
        fxRates: [],
        valuations: [],
        transactions: [
          // as importers/equitylist/grants.ts writes them
          mkTxn({ accountId: plan.id, instrumentId: OPT.id, type: "GRANT", tradeDate: "2023-01-01", quantity: 1000, price: 10, amount: 10_000 }),
          mkTxn({ accountId: plan.id, instrumentId: OPT.id, type: "VEST", tradeDate: "2024-01-01", quantity: 250, price: 10, amount: 0 }),
        ],
      },
      "2024-06-01",
    );
    expect(valued.length).toBeGreaterThan(0);
    expect(point.totalInr.toFixed()).toBe("10000");
  });
});
