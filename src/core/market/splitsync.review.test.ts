// Review: syncCorporateActions removing stored splits on a response that carries no events.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Instrument } from "@/core/db/schema";
import { D } from "@/core/model/decimal";
import { addDays, type IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { buildPositionBook } from "@/core/engine/positions";
import { reconstructAfterSplits } from "@/core/holdings/reconstruct";
import { refreshMarketData } from "./refresh";
import type { PriceSource } from "./types";

const eachDay = (from: IsoDate, to: IsoDate): IsoDate[] => {
  const out: IsoDate[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
};
const noNet = async () => {
  throw new Error("no network in tests");
};

describe("a feed response that lists no events", () => {
  it("does not erase a stored split on a full re-fetch (a response that simply omits the events block)", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Broker", type: "broker", currency: "INR", country: "IN" });
    const stock = await repo.createInstrument(db, { kind: "equity", name: "Sample Split", symbol: "SAMPLESPLIT", exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" });
    await repo.createTransaction(db, { accountId: broker.id, instrumentId: stock.id, type: "BUY", tradeDate: "2024-04-08", quantity: D(30), price: D(100), amount: D(3000), fees: D(0), taxes: D(0), currency: "INR" });
    let withEvents = true;
    const feed: PriceSource = {
      id: "yahoo",
      reportsCorporateActions: true,
      supports: () => true,
      fetchDaily: async (_i: Instrument, from: IsoDate, to: IsoDate) => ({
        points: eachDay(from, to).map((date) => ({ date, price: D(20), currency: "INR" })),
        corporateActions: withEvents && from <= "2024-07-29" && "2024-07-29" <= to ? [{ date: "2024-07-29", kind: "split" as const, ratio: "5:1" }] : [],
      }),
    };
    const opts = (asOf: IsoDate, force = false) => ({ sources: [feed], asOf, fx: false, sleep: async () => undefined, delayMs: 0, force });
    await refreshMarketData(db, noNet, opts("2024-08-07"));
    await reconstructAfterSplits(db, "2024-08-07");
    const held = async () => buildPositionBook(await repo.allTransactions(db)).positions().find((p) => p.accountId === broker.id && p.instrumentId === stock.id)?.quantity.toFixed();
    expect(await held()).toBe("150");
    // "Re-fetch full history" on a day the chart comes back with prices but no events block
    withEvents = false;
    const r = await refreshMarketData(db, noNet, opts("2024-08-08", true));
    if (r.instruments.some((x) => (x.splitsRemoved ?? 0) > 0 || (x.splitsStored ?? 0) > 0)) await reconstructAfterSplits(db, "2024-08-08"); // what the hook does
    expect((await repo.allCorporateActions(db)).length).toBe(1);
    expect(await held()).toBe("150");
    close();
  });
});
