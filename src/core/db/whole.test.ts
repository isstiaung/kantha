// Work that fails takes back its own writes and nobody else's. Invented data.
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import type { Db } from "./drizzle";
import { corporateActions, reportedIncome, transactions } from "./schema";
import { testDb } from "./testing";
import { wholeOrNothing } from "./whole";

const share = (name: string) => ({ kind: "equity", name, currency: "INR", assetClass: "equity", geography: "india" }) as const;
const price = (instrumentId: string, date: string, p: number, source: string) => ({ instrumentId, date, price: D(p), currency: "INR", source });
const pricesOf = async (db: Db, id: string) => (await repo.pricesFor(db, id)).map((p) => `${p.date} ${p.price.toFixed()} ${p.source}`).sort();
const failing = (db: Db, work: (d: Db) => Promise<unknown>) =>
  expect(
    wholeOrNothing(db, async (d) => {
      await work(d);
      throw new Error("disk full");
    }),
  ).rejects.toThrow("disk full");

describe("wholeOrNothing", () => {
  it("leaves what a price refresh wrote meanwhile: another instrument's feed, its splits, the market settings, prices", async () => {
    const { db } = await testDb();
    const [a, b] = [await repo.createInstrument(db, share("Sample A")), await repo.createInstrument(db, share("Sample B"))];
    await repo.upsertPrices(db, [price(a.id, "2026-01-05", 100, "yahoo"), price(a.id, "2026-01-06", 7, "manual"), price(b.id, "2026-01-05", 50, "yahoo")]);
    await repo.setSetting(db, "market", { lastErrors: ["x"] });
    await repo.setSetting(db, "deposits.appAdded", ["one"]);
    await failing(db, async (d) => {
      await repo.updateInstrument(d, a.id, { name: "Renamed" });
      await repo.setSetting(d, "deposits.appAdded", []);
      await repo.upsertPrices(d, [price(a.id, "2026-01-06", 8, "manual"), price(a.id, "2026-01-07", 9, "manual")]);
      // the refresh, beside it
      await repo.updateInstrument(db, b.id, { identifiers: { yahoo: "SAMPLEB.NS" } });
      await repo.setSetting(db, "market", { lastErrors: [] });
      await repo.upsertPrices(db, [price(a.id, "2026-01-08", 101, "yahoo"), price(b.id, "2026-01-06", 51, "yahoo")]);
      await db.insert(corporateActions).values({ id: "s1", instrumentId: b.id, date: "2026-01-06", kind: "split", ratio: "2:1", source: "yahoo", createdAt: "2026-01-06T00:00:00Z" });
    });
    expect((await repo.getInstrument(db, a.id))!.name).toBe("Sample A");
    expect((await repo.getInstrument(db, b.id))!.identifiers).toEqual({ yahoo: "SAMPLEB.NS" });
    expect([await repo.getSetting(db, "deposits.appAdded"), await repo.getSetting(db, "market")]).toEqual([["one"], { lastErrors: [] }]);
    expect(await pricesOf(db, a.id)).toEqual(["2026-01-05 100 yahoo", "2026-01-06 7 manual", "2026-01-08 101 yahoo"]);
    expect(await pricesOf(db, b.id)).toEqual(["2026-01-05 50 yahoo", "2026-01-06 51 yahoo"]);
    expect(await db.select().from(corporateActions)).toHaveLength(1);
  });

  it("a new instrument goes with the prices a refresh stored for it, and one deleted comes back with its own", async () => {
    const { db } = await testDb();
    const old = await repo.createInstrument(db, share("Sample old"));
    await repo.upsertPrices(db, [price(old.id, "2026-01-05", 100, "yahoo")]);
    await failing(db, async (d) => {
      await repo.deleteInstrument(d, old.id);
      const made = await repo.createInstrument(d, share("Sample new"));
      await repo.upsertPrices(db, [price(made.id, "2026-01-05", 1, "yahoo")]);
    });
    expect((await repo.listInstruments(db)).map((i) => i.name)).toEqual(["Sample old"]);
    expect((await repo.allPrices(db)).map((p) => p.instrumentId)).toEqual([old.id]);
  });

  it("a row deleted and written again under its statement's mark comes back as itself, with what a delete cleared elsewhere", async () => {
    const { db } = await testDb();
    const bank = await repo.createAccount(db, { institution: "Testbank", name: "Savings", type: "bank", currency: "INR", country: "IN" });
    const row = { accountId: bank.id, instrumentId: null, type: "DEPOSIT" as const, tradeDate: "2026-01-05", quantity: null, price: null, amount: D(500), fees: D(0), taxes: D(0), currency: "INR", narration: "DIVIDEND", sourceRowHash: "h1" };
    const t = await repo.createTransaction(db, row);
    await db.insert(reportedIncome).values({ id: "r1", accountId: bank.id, kind: "DIVIDEND", date: "2026-01-04", amount: D(500), currency: "INR", source: "report", matchedTxnId: t.id, createdAt: "2026-01-05T00:00:00Z" });
    await failing(db, async (d) => {
      await d.delete(transactions).where(eq(transactions.id, t.id));
      await repo.createTransaction(d, { ...row, amount: D(700) });
    });
    expect(await repo.allTransactions(db)).toEqual([t]);
    expect((await db.select().from(reportedIncome))[0]!.matchedTxnId).toBe(t.id);
  });

  it("puts back many rows at once", async () => {
    const { db } = await testDb();
    const i = await repo.createInstrument(db, share("Sample"));
    const days = Array.from({ length: 2_500 }, (_, k) => new Date(Date.UTC(2018, 0, 1 + k)).toISOString().slice(0, 10));
    await repo.upsertPrices(db, days.map((d, k) => price(i.id, d, k + 1, "accrual")));
    const was = await pricesOf(db, i.id);
    await failing(db, async (d) => {
      await repo.deletePricesBySource(d, i.id, "accrual");
      await repo.upsertPrices(d, days.slice(0, 10).map((x) => price(i.id, x, 3, "accrual")));
    });
    expect(await pricesOf(db, i.id)).toEqual(was);
  });

  it("work that ends well is left as it is", async () => {
    const { db } = await testDb();
    expect((await wholeOrNothing(db, (d) => repo.createInstrument(d, share("Sample")))).name).toBe("Sample");
    expect(await repo.listInstruments(db)).toHaveLength(1);
  });
});
