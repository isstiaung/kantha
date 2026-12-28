// What a holding is valued by is decided once, by the engine (`ValuedBy`); health, To settle and the exports read it. Synthetic data.
import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import { netWorthAt } from "@/core/engine/networth";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { openItems } from "@/core/settle";
import { dataHealth } from "./index";
import { heldValuedBy, loadEngineInput } from "./load";

const DAY = "2024-06-30";

async function holding(db: Db, over: { manualValued?: boolean; priceSource?: string | null } = {}) {
  const account = await repo.createAccount(db, { name: "Demat", institution: "Sample Broker", type: "broker", currency: "INR", country: "IN" });
  const instrument = await repo.createInstrument(db, { kind: "equity", name: "Sample Ltd", symbol: "SAMPLE", currency: "INR", assetClass: "equity", geography: "india", ...over });
  await repo.createTransaction(db, { accountId: account.id, instrumentId: instrument.id, type: "BUY", tradeDate: "2024-01-01", quantity: D(10), price: D(100), amount: D(1000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "buy" });
  return { account, instrument };
}
const price = (db: Db, instrumentId: string, date: string, source: string) => repo.upsertPrices(db, [{ instrumentId, date, price: D(120), currency: "INR", source }]);
const kindsOf = async (db: Db, id: string) => (await dataHealth(db, DAY)).filter((i) => i.instrumentId === id).map((i) => i.kind);

describe("what a holding is valued by", () => {
  it("nothing prices it: at cost, and an instrument priced by hand is listed as having no value", async () => {
    const { db, close } = await testDb();
    const { instrument } = await holding(db, { manualValued: true });
    expect((await heldValuedBy(db, DAY)).get(instrument.id)).toEqual({ kind: "cost", date: null, stale: false });
    expect((await dataHealth(db, DAY)).filter((i) => i.instrumentId === instrument.id).map((i) => [i.id, i.route])).toEqual([[`no_valuation:${instrument.id}`, "/market"]]);
    close();
  });

  it("a price entered by hand answers 'no value', on health and on To settle, and net worth is what it was", async () => {
    const { db, close } = await testDb();
    const { instrument } = await holding(db, { manualValued: true });
    await price(db, instrument.id, "2024-06-28", "manual");
    expect((await heldValuedBy(db, DAY)).get(instrument.id)).toEqual({ kind: "price", date: "2024-06-28", stale: false });
    expect(await kindsOf(db, instrument.id)).toEqual([]);
    expect((await openItems(db, DAY)).filter((i) => i.id === `doubt:valuation:${instrument.id}`)).toEqual([]);
    const row = netWorthAt(await loadEngineInput(db), DAY).valued.find((v) => v.position.instrumentId === instrument.id)!;
    expect(row.valueInr?.toFixed()).toBe("1200");
    close();
  });

  it("an old price of an instrument priced by hand is listed on To settle, whoever wrote the price", async () => {
    const { db, close } = await testDb();
    const { instrument } = await holding(db, { manualValued: true });
    await price(db, instrument.id, "2024-01-10", "yahoo");
    expect((await openItems(db, DAY)).map((i) => i.id)).toContain(`doubt:stale-value:${instrument.id}`);
    close();
  });

  it("a dated value newer than an old price is what it is counted at: neither 'no price' nor 'old price'", async () => {
    const { db, close } = await testDb();
    const { account, instrument } = await holding(db, { priceSource: "yahoo" });
    await price(db, instrument.id, "2024-02-01", "yahoo");
    expect(await kindsOf(db, instrument.id)).toContain("stale_price");
    await repo.addValuation(db, { accountId: account.id, instrumentId: instrument.id, date: "2024-06-29", value: D(1300), currency: "INR" });
    expect((await heldValuedBy(db, DAY)).get(instrument.id)).toEqual({ kind: "valuation", date: "2024-06-29", stale: false });
    expect(await kindsOf(db, instrument.id)).not.toContain("stale_price");
    close();
  });

  it("a holding in an account valued as a whole is valued by the account's value", async () => {
    const { db, close } = await testDb();
    const { account, instrument } = await holding(db);
    await repo.addValuation(db, { accountId: account.id, instrumentId: null, date: "2024-06-29", value: D(1300), currency: "INR" });
    expect((await heldValuedBy(db, DAY)).get(instrument.id)?.kind).toBe("valuation");
    expect(await kindsOf(db, instrument.id)).not.toContain("no_price");
    close();
  });

  it("a price worked out from the terms is an accrual; one typed on the same instrument is a price", async () => {
    const { db, close } = await testDb();
    const { instrument } = await holding(db, { manualValued: true, priceSource: "accrual" });
    await price(db, instrument.id, "2024-06-29", "accrual");
    expect((await heldValuedBy(db, DAY)).get(instrument.id)?.kind).toBe("accrual");
    await price(db, instrument.id, "2024-06-30", "manual");
    expect((await heldValuedBy(db, DAY)).get(instrument.id)?.kind).toBe("price");
    close();
  });
});
