// A holding left out of the value at both ends of a sub-period (zero cost, no price) does not stop the time-weighted return
// (review of E9: any unpriced point skipped every sub-period, so one free entitlement held all year gave no TWR at all).
// Synthetic data only.
import { describe, expect, it } from "vitest";
import type { EngineInput } from "@/core/engine/valuation";
import { buy, deposit, mkAccount, mkInstrument, mkPrice, mkTxn } from "@/core/engine/testutil";
import { buildAnalytics } from "./context";
import { scopeReturns } from "./returns";

const ledger = (o: Partial<EngineInput>): EngineInput => ({ accounts: [], instruments: [], transactions: [], prices: [], fxRates: [], valuations: [], ...o });
describe("a holding nothing prices, held all along", () => {
  it("a zero-cost holding with no price held all along does not stop the TWR", () => {
    const broker = mkAccount({ id: "e9-broker", type: "broker" });
    const F = mkInstrument({ id: "e9-fund", kind: "etf" });
    const RE = mkInstrument({ id: "e9-re", kind: "equity" });
    const input = ledger({
      accounts: [broker],
      instruments: [F, RE],
      prices: [mkPrice(F.id, "2024-01-01", 100), mkPrice(F.id, "2024-12-31", 110)],
      transactions: [deposit(broker.id, "2024-01-01", 1000), buy(broker.id, F.id, "2024-01-01", 10, 100), mkTxn({ accountId: broker.id, instrumentId: RE.id, type: "BONUS", tradeDate: "2024-01-01", quantity: 5, amount: 0 })],
    });
    const r = scopeReturns(buildAnalytics(input), { kind: "portfolio" }, "2024-01-01", "2024-12-31");
    expect(r.twr.cumulative?.toFixed(4)).toBe("0.1000");
  });
});
