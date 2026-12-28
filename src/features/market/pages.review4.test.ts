// Review 4 (pages and forms). Synthetic data only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { perform } from "@/core/decisions";
import { D } from "@/core/model/decimal";
import { addDays, today } from "@/core/model/dates";
import { refreshMarketData } from "@/core/market";
import { fakeHttp, fixtureText, response } from "@/core/market/testutil";
import { netWorthAt } from "@/core/engine/networth";
import { loadEngineInput } from "@/core/reconcile/load";
import * as repo from "@/core/repo";
import { addProperty } from "@/features/accounts/PropertyDialog";

const noSleep = async () => undefined;
const http = () =>
  fakeHttp([
    { match: "/chart/SAMPLE.NS?", respond: () => response(200, fixtureText("yahoo_chart_like.json")) },
    { match: "frankfurter.app/", respond: (url) => {
      const q = new URL(url).searchParams;
      return response(200, fixtureText(`frankfurter_${q.get("from")!.toLowerCase()}_${q.get("to")!.toLowerCase()}_like.json`));
    } },
  ]);

describe("review 4: a manual price taken back", () => {
  it("the day it stood on is filled by the feed again at the next refresh (what the action and the hook say)", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Broker", type: "broker", currency: "INR", country: "IN" });
    const eq = await repo.createInstrument(db, { kind: "equity", name: "Sample Ltd", symbol: "SAMPLE", exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" });
    await repo.createTransaction(db, { accountId: broker.id, instrumentId: eq.id, type: "BUY", tradeDate: "2024-01-03", quantity: D(10), price: D(101.5), amount: D(1015), fees: D(0), taxes: D(0), currency: "INR" });
    await refreshMarketData(db, http(), { asOf: "2024-01-08", sleep: noSleep, instrumentIds: [eq.id] });
    const before = (await repo.pricesFor(db, eq.id)).map((p) => [p.date, p.source]);
    expect(before).toContainEqual(["2024-01-03", "yahoo"]);
    // a price typed over the feed's for a day that is not the latest, then taken back
    await perform(db, "price.manual.add", { instrumentId: eq.id, date: "2024-01-03", price: "999.5", currency: "INR" });
    await perform(db, "price.manual.remove", { instrumentId: eq.id, date: "2024-01-03" });
    await refreshMarketData(db, http(), { asOf: "2024-01-08", sleep: noSleep, instrumentIds: [eq.id] });
    const after = (await repo.pricesFor(db, eq.id)).map((p) => [p.date, p.source]);
    // the feed's close of that day is back; as built the refresh resumes from the latest feed day and the day stays empty
    expect(after).toContainEqual(["2024-01-03", "yahoo"]);
    close();
  });
});

describe("review 4: + Property with a date in the future", () => {
  it("a 'When' in the future is refused before anything is created, as the value's date is", async () => {
    const { db, close } = await testDb();
    const future = addDays(today(), 400);
    // "Worth then" left empty: the only case the form checks the date in is when it is filled
    const added = addProperty(db, { name: "Sample house", sharePct: "20", value: "6000000", valueDate: today(), how: "bought", cameOn: future, originalDate: "", originalPrice: "", valueThen: "" });
    await expect(added).rejects.toThrow();
    expect((await repo.listAccounts(db)).length).toBe(0);
    close();
  });

  it("else the property is saved and counts for nothing in net worth today", async () => {
    const { db, close } = await testDb();
    await addProperty(db, { name: "Sample house", sharePct: "20", value: "6000000", valueDate: today(), how: "bought", cameOn: addDays(today(), 400), originalDate: "", originalPrice: "", valueThen: "" }).catch(() => undefined);
    const { valued } = netWorthAt(await loadEngineInput(db), today());
    const worth = valued.filter((v) => v.assetClass === "real_estate").reduce((s, v) => (v.valueInr ? s + Number(v.valueInr.toFixed(2)) : s), 0);
    // either refused (nothing saved, covered above) or counted: never saved and silently worth nothing
    expect((await repo.listAccounts(db)).length === 0 || worth === 1_200_000).toBe(true);
    close();
  });
});
