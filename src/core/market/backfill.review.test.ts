// The backfill memo.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Instrument } from "@/core/db/schema";
import { D } from "@/core/model/decimal";
import { addDays, type IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { refreshMarketData } from "./refresh";
import type { PriceSource } from "./types";

function eachDay(from: IsoDate, to: IsoDate): IsoDate[] {
  const out: IsoDate[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

describe("backfilling earlier years", () => {
  it("a backfill that failed (network) is tried again on the next refresh", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Broker", type: "broker", currency: "INR", country: "IN" });
    const stock = await repo.createInstrument(db, { kind: "equity", name: "Sample Co", symbol: "SAMPLECO", currency: "INR", assetClass: "equity", geography: "india", priceSource: "fake" });
    const calls: IsoDate[] = [];
    let down = false;
    const fake: PriceSource = {
      id: "fake",
      supports: () => true,
      fetchDaily: async (_i: Instrument, from: IsoDate, to: IsoDate) => {
        calls.push(from);
        if (down) throw new Error("terminated");
        return { points: eachDay(from, to).map((date) => ({ date, price: D(100), currency: "INR" })) };
      },
    };
    const http = async () => {
      throw new Error("no network in tests");
    };
    const opts = { sources: [fake], fx: false, sleep: async () => undefined, delayMs: 0 };
    await repo.createTransaction(db, { accountId: broker.id, instrumentId: stock.id, type: "SELL", tradeDate: "2023-06-01", quantity: D(10), price: D(100), amount: D(1000), fees: D(0), taxes: D(0), currency: "INR" });
    await refreshMarketData(db, http, { ...opts, asOf: "2023-06-10" });
    await repo.createTransaction(db, { accountId: broker.id, instrumentId: stock.id, type: "BUY", tradeDate: "2020-07-01", quantity: D(10), price: D(50), amount: D(500), fees: D(0), taxes: D(0), currency: "INR" });
    down = true; // the backfill attempt hits a dropped connection
    await refreshMarketData(db, http, { ...opts, asOf: "2023-06-11" });
    expect(calls[1]).toBe("2020-06-24");
    down = false;
    await refreshMarketData(db, http, { ...opts, asOf: "2023-06-12" });
    expect(calls[2]).toBe("2020-06-24"); // retried, not given up on
    close();
  });
});
