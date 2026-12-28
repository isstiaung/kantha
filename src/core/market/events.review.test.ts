// Review: the refresh's event memo (`eventsFrom`), the corporate_actions it fills, and when holdings follow.
// Synthetic data only: a share bought at 100 that splits 5:1 on 2024-09-23, served the way Yahoo serves a chart:
// closes adjusted for every split the feed knows of at the time of the request (Yahoo's `close`; `adjclose` adds dividends).
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import type { Instrument } from "@/core/db/schema";
import { D } from "@/core/model/decimal";
import { addDays, type IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { buildPositionBook } from "@/core/engine/positions";
import { reconstructAfterLedgerChange, reconstructAfterSplits } from "@/core/holdings/reconstruct";
import { getMarketSettings, MARKET_SETTINGS_KEY, refreshMarketData } from "./refresh";
import type { PriceSource } from "./types";

const SPLIT_DATE = "2024-09-23";
const eachDay = (from: IsoDate, to: IsoDate): IsoDate[] => {
  const out: IsoDate[] = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
};
const noNet = async () => {
  throw new Error("no network in tests");
};

/** A Yahoo-like feed: before the split is public it serves the printed 100; after, every close is 20 (100 / 5) and the event. */
function splitFeed(id = "yahoo") {
  const state = { splitPublic: false, calls: [] as { from: IsoDate; to: IsoDate }[] };
  const source: PriceSource = {
    id,
    reportsCorporateActions: true,
    supports: () => true,
    fetchDaily: async (_i: Instrument, from: IsoDate, to: IsoDate) => {
      state.calls.push({ from, to });
      const points = eachDay(from, to).map((date) => ({ date, price: D(state.splitPublic ? 20 : 100), currency: "INR" }));
      const corporateActions = state.splitPublic && from <= SPLIT_DATE && SPLIT_DATE <= to ? [{ date: SPLIT_DATE, kind: "split" as const, ratio: "5:1" }] : [];
      return { points, corporateActions };
    },
  };
  return { source, state };
}

async function seed(db: Db) {
  const broker = await repo.createAccount(db, { name: "Demat", institution: "Broker", type: "broker", currency: "INR", country: "IN" });
  const stock = await repo.createInstrument(db, { kind: "equity", name: "Sample Split", symbol: "SAMPLESPLIT", exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" });
  await repo.createTransaction(db, { accountId: broker.id, instrumentId: stock.id, type: "BUY", tradeDate: "2024-06-03", quantity: D(75), price: D(100), amount: D(7500), fees: D(0), taxes: D(0), currency: "INR" });
  return { broker, stock };
}
const priceOn = async (db: Db, instrumentId: string, date: IsoDate) => (await repo.pricesFor(db, instrumentId)).find((p) => p.date === date)?.price.toFixed();
const opts = (sources: PriceSource[], asOf: IsoDate) => ({ sources, asOf, fx: false, sleep: async () => undefined, delayMs: 0 });

describe("prices stored before a split stay the prices the pre-split units traded at", () => {
  it("the incremental refresh that learns of the split re-fetches the overlap day split-adjusted", async () => {
    const { db, close } = await testDb();
    const { broker, stock } = await seed(db);
    const feed = splitFeed();
    await refreshMarketData(db, noNet, opts([feed.source], "2024-09-20"));
    expect(await priceOn(db, stock.id, "2024-09-20")).toBe("100");
    feed.state.splitPublic = true;
    const r = await refreshMarketData(db, noNet, opts([feed.source], "2024-09-27"));
    expect(r.instruments[0]).toMatchObject({ from: "2024-09-20", splitsStored: 1 });
    await reconstructAfterSplits(db, "2024-09-27");
    expect(buildPositionBook(await repo.allTransactions(db)).get(`${broker.id}|${stock.id}`)!.quantity.toFixed()).toBe("375");
    // 75 units were held on 2024-09-20 at a printed 100: 7,500. The stored price is now 20, so that day reads 1,500.
    expect(await priceOn(db, stock.id, "2024-09-20")).toBe("100");
    close();
  });

  it("the one whole-history fetch the memo asks for (a database from before splits were read has none) replaces the pre-split series", async () => {
    const { db, close } = await testDb();
    const { stock } = await seed(db);
    const feed = splitFeed();
    await refreshMarketData(db, noNet, opts([feed.source], "2024-09-20"));
    // the database as it stood before this change: prices fetched daily, no eventsFrom memo
    const s = await getMarketSettings(db);
    await repo.setSetting(db, MARKET_SETTINGS_KEY, { ...s, eventsFrom: {} });
    feed.state.splitPublic = true;
    const r = await refreshMarketData(db, noNet, opts([feed.source], "2024-09-27"));
    expect(r.instruments[0]!.from).toBe("2024-05-27"); // the whole history, once
    // July 2024: 75 units at a printed 100 = 7,500; the series now says 20 → 1,500 (and "Re-fetch full history" does the same)
    expect(await priceOn(db, stock.id, "2024-07-02")).toBe("100");
    close();
  });
});

describe("the eventsFrom memo", () => {
  it("is never written when the leading source reports events but a fallback serves: every refresh refetches the whole history", async () => {
    const { db, close } = await testDb();
    const { stock } = await seed(db);
    const lead: PriceSource = { id: "yahoo", reportsCorporateActions: true, supports: () => true, fetchDaily: async () => ({ points: [] }) }; // "Yahoo had nothing"
    const calls: IsoDate[] = [];
    const fallback: PriceSource = {
      id: "fallback",
      supports: () => true,
      fetchDaily: async (_i: Instrument, from: IsoDate, to: IsoDate) => {
        calls.push(from);
        return { points: eachDay(from, to).map((date) => ({ date, price: D(100), currency: "INR" })) };
      },
    };
    await refreshMarketData(db, noNet, opts([lead, fallback], "2024-09-20"));
    await refreshMarketData(db, noNet, opts([lead, fallback], "2024-09-21"));
    await refreshMarketData(db, noNet, opts([lead, fallback], "2024-09-22"));
    expect(calls[0]).toBe("2024-05-27");
    // the next two runs should resume from the latest stored day
    expect(calls.slice(1)).toEqual(["2024-09-20", "2024-09-21"]);
    expect((await getMarketSettings(db)).eventsFrom?.[stock.id]).toBeUndefined();
    close();
  });
});

describe("corporate_actions rows and instrument deletion", () => {
  it("an instrument whose split was stored can still be deleted once it holds nothing", async () => {
    const { db, close } = await testDb();
    // a listed share with no transactions (added by hand, or a duplicate an import left behind) is still refreshed from 2014
    const stock = await repo.createInstrument(db, { kind: "equity", name: "Unused", symbol: "UNUSED", exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" });
    const feed = splitFeed();
    feed.state.splitPublic = true;
    const r = await refreshMarketData(db, noNet, opts([feed.source], "2024-09-27"));
    expect(r.instruments[0]!.splitsStored).toBe(1);
    await expect(repo.deleteInstrument(db, stock.id)).resolves.toBeUndefined();
    close();
  });
});

describe("holdings follow the stored splits after the ledger changes", () => {
  it("a purchase entered by hand before a split already applied is multiplied by it", async () => {
    const { db, close } = await testDb();
    const { broker, stock } = await seed(db);
    const feed = splitFeed();
    feed.state.splitPublic = true;
    // what useRefreshMarket does: rebuild reconstructions only when this refresh stored a new split
    const refreshAsTheAppDoes = async (asOf: IsoDate) => {
      const report = await refreshMarketData(db, noNet, opts([feed.source], asOf));
      if (report.instruments.some((x) => (x.splitsStored ?? 0) > 0)) await reconstructAfterSplits(db, asOf);
    };
    await refreshAsTheAppDoes("2024-09-27");
    const held = async () => buildPositionBook(await repo.allTransactions(db)).get(`${broker.id}|${stock.id}`)!.quantity.toFixed();
    expect(await held()).toBe("375");
    // the Transactions page: a missed purchase of 50 in July; the page rebuilds the account's reconstruction after the edit (fix for finding 3)
    await repo.createTransaction(db, { accountId: broker.id, instrumentId: stock.id, type: "BUY", tradeDate: "2024-07-02", quantity: D(50), price: D(100), amount: D(5000), fees: D(0), taxes: D(0), currency: "INR" });
    await reconstructAfterLedgerChange(db, broker.id, "2024-09-30");
    await refreshAsTheAppDoes("2024-09-30");
    // 125 held before the split → 625; the SPLIT row still says +300 and nothing in the app rebuilds it
    expect(await held()).toBe("625");
    close();
  });
});
