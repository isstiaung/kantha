// What a full refresh leaves provisional. Synthetic data only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Instrument } from "@/core/db/schema";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { getMarketSettings, refreshMarketData, refreshNeededForFinalPrices, weekdayBetween } from "./refresh";
import { parseIbjaHome, parseIbjaPdfLines } from "./sources/ibja";
import type { PriceSource } from "./types";

const noHttp = async () => {
  throw new Error("no network in tests");
};

describe("final prices after a failed Refresh all", () => {
  it("stay provisional until a full run comes through clean; a run for a few instruments does not clear it", async () => {
    const { db, close } = await testDb();
    const acct = await repo.createAccount(db, { name: "Demat", institution: "Sample Broker", type: "broker", currency: "INR", country: "IN" });
    const stock = await repo.createInstrument(db, { kind: "equity", name: "Sample Co", symbol: "SAMPLECO", currency: "INR", assetClass: "equity", geography: "india", priceSource: "flaky" });
    await repo.createTransaction(db, { accountId: acct.id, instrumentId: stock.id, type: "BUY", tradeDate: "2026-10-26", quantity: D(1), price: D(100), amount: D(100), fees: D(0), taxes: D(0), currency: "INR" });
    let down = true;
    const flaky: PriceSource = {
      id: "flaky",
      supports: () => true,
      fetchDaily: async (_i: Instrument, _from, to) => {
        if (down) throw new Error("HTTP 503");
        return { points: [{ date: to, price: D(100), currency: "INR" }] };
      },
    };
    const run = (extra: object = {}) => refreshMarketData(db, noHttp, { sleep: async () => undefined, delayMs: 0, asOf: "2026-10-29", fx: false, sources: [flaky], now: () => "2026-10-29T02:00:00.000Z", ...extra });
    await run();
    expect((await getMarketSettings(db)).lastFullRefreshFailed).toEqual([stock.id]);
    down = false;
    await run({ instrumentIds: [stock.id] });
    expect(refreshNeededForFinalPrices(await getMarketSettings(db), "2026-10-28")).toBe(true);
    await run();
    expect(refreshNeededForFinalPrices(await getMarketSettings(db), "2026-10-28")).toBe(false);
    close();
  });
});

describe("helpers", () => {
  it("a weekday strictly between two dates", () => {
    expect(weekdayBetween("2026-10-23", "2026-10-26")).toBe(false); // Fri → Mon
    expect(weekdayBetween("2026-10-22", "2026-10-26")).toBe(true); // Thu → Mon: Friday missing
    expect(weekdayBetween("2026-10-26", "2026-10-27")).toBe(false);
  });

  it("IBJA days say their session: the PDF's full rows are closing rates, today's and the home page's opening ones", () => {
    const pdf = parseIbjaPdfLines(["28-Oct-26 121000 121500 120515 121013 110836 111294 90750 91125 70785 71078", "29-Oct-26 121000 120515 110836 90750 70785"]);
    expect([pdf.get("2026-10-28")!.session, pdf.get("2026-10-29")!.session]).toEqual(["pm", "am"]);
    const home = parseIbjaHome("<td>28/10/2026</td><td>121000</td><td>120515</td><td>110836</td><td>90750</td><td>70785</td>", "2026-10-29");
    expect(home.get("2026-10-28")!.session).toBe("am");
  });
});
