// Adversarial probes for src/core/market.
// Each test began as a defect that was found and fixed, and keeps it from coming back.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { refreshMarketData } from "./refresh";
import { addManualPrice } from "./manual";
import { fakeHttp, fixtureText, response } from "./testutil";

let db: Db;
let close: () => void;

beforeEach(async () => {
  const t = await testDb();
  db = t.db;
  close = t.close;
});
afterEach(() => close());

const noSleep = async () => undefined;

/** Yahoo fixture has closes on 2024-01-02, 01-03, 01-05 and 01-08 (01-04 is null). */
function yahooHttp() {
  return fakeHttp([{ match: "/chart/SAMPLE.NS?", respond: () => response(200, fixtureText("yahoo_chart_like.json")) }]);
}

async function seedEquity() {
  const broker = await repo.createAccount(db, { name: "Demat", institution: "Broker", type: "broker", currency: "INR", country: "IN" });
  const eq = await repo.createInstrument(db, { kind: "equity", name: "Sample Ltd", symbol: "SAMPLE", exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" });
  await repo.createTransaction(db, { accountId: broker.id, instrumentId: eq.id, type: "BUY", tradeDate: "2024-01-02", quantity: D(10), price: D(100), amount: D(1000), fees: D(0), taxes: D(0), currency: "INR" });
  return eq;
}

describe("refresh resume point vs manual prices", () => {
  it("a manual price dated after the feed's last row hides the feed gap behind it", async () => {
    const eq = await seedEquity();
    // Feed is current up to 2024-01-03.
    const first = await refreshMarketData(db, yahooHttp(), { asOf: "2024-01-03", sleep: noSleep, instrumentIds: [eq.id] });
    expect(first.instruments[0]).toMatchObject({ fetched: 2 });

    // User keys in today's price by hand while the feed is behind (perfectly normal use of "manual wins").
    await addManualPrice(db, { instrumentId: eq.id, date: "2024-01-08", price: "999", currency: "INR" });

    // Next refresh should still backfill 2024-01-05 from the feed; instead it resumes from the manual
    // row's date (latestPriceDate counts manual rows), fetches [01-08, 01-08] and stores nothing.
    const second = await refreshMarketData(db, yahooHttp(), { asOf: "2024-01-08", sleep: noSleep, instrumentIds: [eq.id] });
    expect(second.instruments[0]).toMatchObject({ from: "2024-01-03" });
    const dates = (await repo.pricesFor(db, eq.id)).map((p) => `${p.date}:${p.source}`).sort();
    expect(dates).toContain("2024-01-05:yahoo");
  });

  it("a future-dated manual price is rejected, so it can never freeze the refresh", async () => {
    const eq = await seedEquity();
    await expect(addManualPrice(db, { instrumentId: eq.id, date: "2099-01-01", price: "1", currency: "INR" })).rejects.toThrow(/future/);
    const report = await refreshMarketData(db, yahooHttp(), { asOf: "2024-01-08", sleep: noSleep, instrumentIds: [eq.id] });
    expect(report.instruments[0]?.skipped).toBeUndefined();
    expect(report.instruments[0]).toMatchObject({ fetched: 4 });
  });
});
