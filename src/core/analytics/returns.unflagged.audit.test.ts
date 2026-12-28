// AUDIT. A period whose opening value rests on a fallback: the holding's cost (no price yet) or a price years
// old (the last one on or before the day, carried). The whole move between that figure and the first real price inside the
// window is then the period's gain, and nothing the Returns page reads says so: `startUnpriced` counts only positions with no
// INR value at all, and `warnings` is empty. This is fixed for one kind (a listed fund with an AMFI NAV); every other
// instrument still does it.
// Synthetic data only.
import { describe, expect, it } from "vitest";
import type { EngineInput } from "@/core/engine/valuation";
import { buy, deposit, mkAccount, mkInstrument, mkPrice } from "@/core/engine/testutil";
import { buildAnalytics } from "./context";
import { scopeReturns } from "./returns";

const ledger = (o: Partial<EngineInput>): EngineInput => ({ accounts: [], instruments: [], transactions: [], prices: [], fxRates: [], valuations: [], ...o });
const broker = mkAccount({ id: "ru-broker", type: "broker" });
const S = mkInstrument({ id: "ru-share" });
const transactions = [deposit(broker.id, "2022-01-03", 10_000), buy(broker.id, S.id, "2022-01-03", 100, 100)];

describe("the 1-year return of a share bought in 2022 whose prices begin in June 2025", () => {
  // 100 units bought at 100 on 2022-01-03. The feed's first close is 300 on 2025-06-01; 310 on 2025-12-31.
  // Window 2024-12-31 -> 2025-12-31. What the prices show for the window: 300 -> 310, +3.3% over seven months.
  it("valued at cost on the first day (no price yet): the result must say its opening value is not a price", () => {
    const r = scopeReturns(buildAnalytics(ledger({ accounts: [broker], instruments: [S], prices: [mkPrice(S.id, "2025-06-01", 300), mkPrice(S.id, "2025-12-31", 310)], transactions })), { kind: "portfolio" }, "2024-12-31", "2025-12-31");
    // as built: start 10,000 (cost), end 31,000, gain 21,000, XIRR and TWR +210%, startUnpriced 0, no warning
    expect(r.startValueInr.toFixed()).toBe("10000");
    expect(r.flows.startUnpriced > 0 || r.flows.warnings.length > 0).toBe(true);
  });

  it("valued at a three-year-old price on the first day: the result must say its opening value is stale", () => {
    const r = scopeReturns(buildAnalytics(ledger({ accounts: [broker], instruments: [S], prices: [mkPrice(S.id, "2022-01-03", 100), mkPrice(S.id, "2025-06-01", 300), mkPrice(S.id, "2025-12-31", 310)], transactions })), { kind: "portfolio" }, "2024-12-31", "2025-12-31");
    // as built: the same +210% for the year, startUnpriced 0, no warning
    expect(r.startValueInr.toFixed()).toBe("10000");
    expect(r.flows.startUnpriced > 0 || r.flows.warnings.length > 0).toBe(true);
  });
});
