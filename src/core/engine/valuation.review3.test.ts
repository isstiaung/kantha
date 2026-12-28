// Review 3: a manual valuation scaled by units held. A bonus or split changes the units, not the holding's worth.
import { describe, expect, it } from "vitest";
import { netWorthAt } from "./networth";
import { buy, deposit, mkAccount, mkInstrument, mkTxn, mkValuation } from "./testutil";

const accounts = [mkAccount({ id: "acc", type: "broker" })];
const instruments = [mkInstrument({ id: "U", kind: "equity", assetClass: "equity", manualValued: true })];
const base = { accounts, instruments, fxRates: [], prices: [], valuations: [mkValuation({ accountId: "acc", instrumentId: "U", date: "2024-01-01", value: 10000 })] };

describe("a manual valuation and a bonus or split after it (review 3)", () => {
  it("a 1:1 bonus after the valuation does not double the holding's value", () => {
    const transactions = [deposit("acc", "2023-12-01", 10000), buy("acc", "U", "2023-12-01", 10, 1000), mkTxn({ accountId: "acc", instrumentId: "U", type: "BONUS", tradeDate: "2024-02-01", quantity: 10, amount: 0 })];
    expect(netWorthAt({ ...base, transactions }, "2024-01-31").point.totalInr.toFixed()).toBe("10000");
    expect(netWorthAt({ ...base, transactions }, "2024-02-02").point.totalInr.toFixed()).toBe("10000");
  });
  it("a 1:10 split after the valuation does not multiply the holding's value by ten", () => {
    const transactions = [deposit("acc", "2023-12-01", 10000), buy("acc", "U", "2023-12-01", 10, 1000), mkTxn({ accountId: "acc", instrumentId: "U", type: "SPLIT", tradeDate: "2024-02-01", quantity: 90, amount: 0 })];
    expect(netWorthAt({ ...base, transactions }, "2024-02-02").point.totalInr.toFixed()).toBe("10000");
  });
});
