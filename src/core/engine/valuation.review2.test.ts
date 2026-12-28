// Review 2: a position's manual valuation is a figure for the units held on its day. Units sold or bought after it must
// still move the holding's value; otherwise the sale's cash is counted beside the whole old value. Synthetic data.
import { describe, expect, it } from "vitest";
import { netWorthAt } from "./networth";
import { buy, deposit, mkAccount, mkInstrument, mkPrice, mkValuation, sell } from "./testutil";

const accounts = [mkAccount({ id: "plat", type: "bond_platform" })];
const instruments = [mkInstrument({ id: "B", kind: "bond", assetClass: "debt", manualValued: true, priceSource: "accrual" })];
const base = { accounts, instruments, fxRates: [], prices: [mkPrice("B", "2023-12-01", 1000)], valuations: [mkValuation({ accountId: "plat", instrumentId: "B", date: "2024-01-01", value: 10000 })] };

describe("a manual valuation and units that change after it (review 2)", () => {
  it("half the units sold after the valuation: net worth does not grow by the sale's proceeds", () => {
    const transactions = [deposit("plat", "2023-12-01", 10000), buy("plat", "B", "2023-12-01", 10, 1000), sell("plat", "B", "2024-02-01", 5, 1000)];
    expect(netWorthAt({ ...base, transactions }, "2024-01-31").point.totalInr.toFixed()).toBe("10000");
    expect(netWorthAt({ ...base, transactions }, "2024-02-02").point.totalInr.toFixed()).toBe("10000");
  });
  it("units bought after the valuation: the money paid for them is still in net worth", () => {
    const transactions = [deposit("plat", "2023-12-01", 20000), buy("plat", "B", "2023-12-01", 10, 1000), buy("plat", "B", "2024-02-01", 10, 1000)];
    expect(netWorthAt({ ...base, transactions }, "2024-02-02").point.totalInr.toFixed()).toBe("20000");
  });
});
