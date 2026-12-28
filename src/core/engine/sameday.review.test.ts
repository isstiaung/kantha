// A day's fills are matched to lots in the order they happened, and nothing that is new on every import (row ids)
// decides the order, so a rebuild from the same files gives the same realised gains. Synthetic data only.
import { describe, expect, it } from "vitest";
import type { Transaction } from "@/core/db/schema";
import { ZERO } from "@/core/model/decimal";
import { buildAnalytics } from "@/core/analytics/context";
import { realisedPnl } from "@/core/analytics/realised";
import { sortTransactions } from "./positions";
import type { EngineInput } from "./valuation";
import { buy, mkAccount, mkInstrument, mkTxn, sell } from "./testutil";

const broker = mkAccount({ id: "sd-broker", type: "broker" });
const STOCK = mkInstrument({ id: "sd-stock", symbol: "SAMPLECO" });
const input = (transactions: Transaction[]): EngineInput => ({ transactions, instruments: [STOCK], accounts: [broker], prices: [], fxRates: [], valuations: [] });
const BATCH = "2026-10-28T12:00:00.000Z"; // one import: every row shares it

/** 40 units held over a year and 40 bought months before three sales on one day, at three prices. */
function ledger(ids: [string, string, string], timed: boolean): Transaction[] {
  const at = (t: string) => (timed ? { tradeAt: t } : {});
  return [
    buy("sd-broker", "sd-stock", "2023-06-12", 40, 512.4, { createdAt: BATCH }),
    buy("sd-broker", "sd-stock", "2025-02-05", 6, 421.5, { createdAt: BATCH }),
    buy("sd-broker", "sd-stock", "2025-02-10", 10, 433.2, { createdAt: BATCH }),
    buy("sd-broker", "sd-stock", "2025-02-19", 24, 418.75, { createdAt: BATCH }),
    sell("sd-broker", "sd-stock", "2025-05-14", 15, 460, { id: ids[0], createdAt: BATCH, ...at("2025-05-14T04:35:10Z") }),
    sell("sd-broker", "sd-stock", "2025-05-14", 15, 464, { id: ids[1], createdAt: BATCH, ...at("2025-05-14T05:20:05Z") }),
    sell("sd-broker", "sd-stock", "2025-05-14", 50, 467, { id: ids[2], createdAt: BATCH, ...at("2025-05-14T06:41:50Z") }),
  ];
}

function split(txns: Transaction[]): { long: string; short: string } {
  const sales = realisedPnl(buildAnalytics(input(txns))).sales;
  const sum = (f: "longTermInr" | "shortTermInr") => sales.reduce((s, x) => s.plus(x[f] ?? ZERO), ZERO).toFixed(2);
  return { long: sum("longTermInr"), short: sum("shortTermInr") };
}

describe("same-day fills", () => {
  it("are matched to lots in execution order: the morning sales take the year-old lots", () => {
    // 15 @ 460 and 15 @ 464 and then 10 of the 50 @ 467 sell the 40 long-held units: 18,530 − 40 × 512.40 = −1,966; the other
    // 40 of the 50 sell the February units: 18,680 − (6 × 421.50 + 10 × 433.20 + 24 × 418.75) = 1,769
    expect(split(ledger(["z", "y", "a"], true))).toEqual({ long: "-1966.00", short: "1769.00" });
  });

  it("give the same split whatever ids the rows got and in whatever order they were stored", () => {
    const a = split(ledger(["z", "y", "a"], true));
    const b = split(ledger(["a", "b", "c"], true).reverse());
    expect(b).toEqual(a);
  });

  it("without times, still come out the same however the ids fall (the row's content decides, never its id)", () => {
    const a = split(ledger(["z", "y", "a"], false));
    const b = split(ledger(["a", "m", "z"], false).reverse());
    expect(b).toEqual(a);
  });

  it("orders by type before time, so an untimed source still meets the day's rules", () => {
    // a timed purchase and an untimed sale from another source: the sale still comes after the purchase
    const timedBuy = buy("sd-broker", "sd-stock", "2025-05-02", 10, 100, { id: "b", tradeAt: "2025-05-02T05:00:00Z" });
    const untimedSell = sell("sd-broker", "sd-stock", "2025-05-02", 10, 110, { id: "a" });
    // a return of capital comes after the day's purchases even when they carry times
    const returnOfCapital = mkTxn({ id: "0", accountId: "sd-broker", instrumentId: "sd-stock", type: "CORP_ACTION", tradeDate: "2025-05-02", quantity: 0, amount: 0, raw: { costFraction: "0.1", returnOfCapital: true } });
    expect(sortTransactions([untimedSell, returnOfCapital, timedBuy]).map((t) => t.id)).toEqual(["b", "0", "a"]);
  });
});
