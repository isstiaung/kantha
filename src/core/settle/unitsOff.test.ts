// Units off a statement, accepted: judged by the units, whatever a unit is priced at.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import { loadSetup, parseSetup, perform, serialiseSetup } from "@/core/decisions";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { settleList } from "./index";

const DAY = "2026-10-29";
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${DAY}T12:00:00`));
});
afterAll(() => void vi.useRealTimers());

async function unitsOff(db: Db, price: string | null) {
  const z = await repo.createAccount(db, { name: "Kite-Coin", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
  const fund = await repo.createInstrument(db, { kind: "mf", name: "SAMPLE INCOME FUND", isin: "INF000A01012", currency: "INR", assetClass: "debt", geography: "india" });
  await repo.createTransaction(db, { accountId: z.id, instrumentId: fund.id, type: "BUY", tradeDate: "2017-05-08", quantity: D(400), price: D(25), amount: D(10000), fees: ZERO, taxes: ZERO, currency: "INR" });
  if (price) await repo.upsertPrices(db, [{ instrumentId: fund.id, date: "2021-12-17", price: D(price), currency: "INR", source: "amfi" }]);
  await repo.addCheckpoint(db, { accountId: z.id, date: "2026-09-30", kind: "holding", instrumentId: fund.id, quantity: ZERO, currency: "INR", source: "nsdl_cdsl_cas" });
  return fund.id;
}

describe("units off, accepted, on a replay with another price", () => {
  for (const [name, price] of [["the same price", "27.35"], ["a price not fetched yet", null], ["another source's price", "27.40"]] as const)
    it(`${name}: the units are the same, so it stays accepted as it does without a rebuild`, async () => {
      const one = await testDb();
      const fund = await unitsOff(one.db, "27.35");
      const item = (await settleList(one.db, DAY)).open.find((i) => i.id.startsWith("mismatch:"))!;
      await perform(one.db, "settle.accept", { item, reason: "the fund house closed it", asOf: DAY });
      // with no rebuild, the price moving changes nothing: it rests on the units
      await repo.upsertPrices(one.db, [{ instrumentId: fund, date: "2021-12-20", price: D("30"), currency: "INR", source: "amfi" }]);
      expect((await settleList(one.db, DAY)).accepted).toHaveLength(1);
      const two = await testDb();
      await unitsOff(two.db, price);
      await loadSetup(two.db, parseSetup(await serialiseSetup(one.db)));
      expect((await settleList(two.db, DAY)).accepted.map((a) => a.item.kind)).toEqual(["mismatch"]);
    });

  it("another number of units off is another question: it stays open", async () => {
    const one = await testDb();
    await unitsOff(one.db, "27.35");
    await perform(one.db, "settle.accept", { item: (await settleList(one.db, DAY)).open.find((i) => i.id.startsWith("mismatch:"))!, reason: "the fund house closed it", asOf: DAY });
    const two = await testDb();
    const fund = await unitsOff(two.db, "27.35");
    const [z] = await repo.listAccounts(two.db);
    await repo.createTransaction(two.db, { accountId: z!.id, instrumentId: fund, type: "BUY", tradeDate: "2017-06-08", quantity: D(100), price: D(25), amount: D(2500), fees: ZERO, taxes: ZERO, currency: "INR" });
    await loadSetup(two.db, parseSetup(await serialiseSetup(one.db)));
    const list = await settleList(two.db, DAY);
    expect(list.accepted).toHaveLength(0);
    expect(list.open.filter((i) => i.id.startsWith("mismatch:"))).toHaveLength(1);
  });
});
