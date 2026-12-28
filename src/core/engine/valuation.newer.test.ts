// A value typed by hand and a price the app worked out or fetched: the newer
// figure wins, the hand value when both are of one day. Synthetic data.
import { describe, expect, it } from "vitest";
import { netWorthAt } from "./networth";
import { buy, deposit, mkAccount, mkInstrument, mkPrice, mkValuation } from "./testutil";

const accounts = [mkAccount({ id: "n-plat", type: "bond_platform" })];
const transactions = [deposit("n-plat", "2023-12-01", 100_000), buy("n-plat", "n-B", "2023-12-01", 100, 1000)];
const worth = (manualValued: boolean, prices: ReturnType<typeof mkPrice>[], date: string) =>
  netWorthAt(
    {
      accounts,
      instruments: [mkInstrument({ id: "n-B", kind: "bond", assetClass: "debt", manualValued, priceSource: manualValued ? "accrual" : null })],
      fxRates: [],
      prices,
      valuations: [mkValuation({ accountId: "n-plat", instrumentId: "n-B", date: "2024-01-01", value: 99_000 })],
      transactions,
    },
    date,
  ).point.totalInr.toFixed();

describe("a hand valuation and a calculated price", () => {
  it("an accrual price newer than an old hand valuation wins", () => {
    // 100 units at 1,010 on 1 June beat the 99,000 typed on 1 January
    expect(worth(true, [mkPrice("n-B", "2024-06-01", 1010)], "2024-06-30")).toBe("101000");
  });
  it("a hand valuation newer than the price wins, for a holding with a feed too", () => {
    expect(worth(true, [mkPrice("n-B", "2023-12-15", 1010)], "2024-02-01")).toBe("99000");
    expect(worth(false, [mkPrice("n-B", "2023-12-15", 1010)], "2024-02-01")).toBe("99000");
  });
  it("on one day, the hand value wins", () => {
    expect(worth(true, [mkPrice("n-B", "2024-01-01", 1010)], "2024-01-10")).toBe("99000");
    expect(worth(false, [mkPrice("n-B", "2024-01-01", 1010)], "2024-01-10")).toBe("99000");
  });
});
