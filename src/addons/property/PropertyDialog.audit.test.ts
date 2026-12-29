// AUDIT (UI): "+ Property" on the Accounts page. The money fields are free text (inputMode="decimal", no check in
// the form), and addProperty creates the account, the instrument and the holding before it reads all of them. A figure typed
// as people write it fails half-way, leaves what was already created, and the retry adds a second property. Synthetic data.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { netWorthAt } from "@/core/engine/networth";
import { loadEngineInput } from "@/core/reconcile/load";
import * as repo from "@/core/repo";
import { addDays, today } from "@/core/model/dates";
import { addProperty, changePropertyShare, updateProperty, type NewProperty } from "./PropertyDialog";

const form = (over: Partial<NewProperty>): NewProperty => ({ name: "Sample house", sharePct: "20", value: "6000000", valueDate: "2025-11-01", how: "bought", cameOn: "2012-08-20", originalDate: "", originalPrice: "350000", valueThen: "", ...over });

describe("AUDIT: Add a property with a figure the form accepts and the core cannot read", () => {
  it("a purchase price typed as words is refused before anything is created", async () => {
    const { db, close } = await testDb();
    await expect(addProperty(db, form({ originalPrice: "3 lakh" }))).rejects.toThrow();
    // nothing should be left behind by an Add that failed
    expect((await repo.listAccounts(db)).map((a) => `${a.institution} · ${a.name}`)).toEqual([]);
    expect((await repo.listInstruments(db)).map((i) => i.name)).toEqual([]);
    close();
  });

  // Every money field reads a rupee sign
  // and "Rs.", so the figure as people write it is read as it is, instead of being refused.
  it("a value typed with a rupee sign is read as it is; one property, counted once", async () => {
    const { db, close } = await testDb();
    await addProperty(db, form({ value: "₹60,00,000" }));
    expect((await repo.listAccounts(db)).filter((a) => a.type === "property").length).toBe(1);
    const { valued } = netWorthAt(await loadEngineInput(db), "2025-11-29");
    const worth = valued.filter((v) => v.assetClass === "real_estate").reduce((s, v) => (v.valueInr ? s + Number(v.valueInr.toFixed(2)) : s), 0);
    // a fifth of ₹60,00,000
    expect(worth).toBe(1_200_000);
    close();
  });
});

describe("Update property (review 4, P1 and P3)", () => {
  const setUp = async () => {
    const t = await testDb();
    await addProperty(t.db, form({}));
    const [account] = await repo.listAccounts(t.db);
    const [instrument] = await repo.listInstruments(t.db);
    return { ...t, accountId: account!.id, instrumentId: instrument!.id };
  };

  it("a share change refused (a date in the future) saves no estimate either", async () => {
    const { db, close, accountId, instrumentId } = await setUp();
    const before = (await repo.pricesFor(db, instrumentId)).length;
    const upd = updateProperty(db, accountId, instrumentId, "20", { value: "9000000", valueDate: today(), change: { sharePct: "50", how: "changed", date: addDays(today(), 30), amount: "" } });
    await expect(upd).rejects.toThrow(/future/);
    expect((await repo.pricesFor(db, instrumentId)).length).toBe(before);
    expect((await repo.allTransactions(db)).length).toBe(1);
    close();
  });

  it("a share change refused for its amount saves no estimate either", async () => {
    const { db, close, accountId, instrumentId } = await setUp();
    const before = (await repo.pricesFor(db, instrumentId)).length;
    await expect(updateProperty(db, accountId, instrumentId, "20", { value: "9000000", valueDate: today(), change: { sharePct: "50", how: "changed", date: today(), amount: "2 lakh" } })).rejects.toThrow(/Paid or received/);
    expect((await repo.pricesFor(db, instrumentId)).length).toBe(before);
    close();
  });

  it("an estimate and a share change that both pass are both saved", async () => {
    const { db, close, accountId, instrumentId } = await setUp();
    await updateProperty(db, accountId, instrumentId, "20", { value: "9000000", valueDate: today(), change: { sharePct: "50", how: "changed", date: today(), amount: "" } });
    expect((await repo.pricesFor(db, instrumentId)).some((p) => p.date === today() && p.price.toFixed() === "9000000")).toBe(true);
    const moved = (await repo.allTransactions(db)).filter((x) => x.tradeDate === today());
    expect(moved.map((x) => [x.type, x.quantity!.toFixed()])).toEqual([["DEPOSIT", "0.3"]]);
    close();
  });

  it("changePropertyShare refuses a date in the future and writes nothing", async () => {
    const { db, close, accountId } = await setUp();
    await expect(changePropertyShare(db, accountId, { sharePct: "50", how: "changed", date: addDays(today(), 1), amount: "" })).rejects.toThrow(/future/);
    expect((await repo.allTransactions(db)).length).toBe(1);
    close();
  });

  it("+ Property refuses a 'When' in the future even with 'Worth then' filled", async () => {
    const { db, close } = await testDb();
    await expect(addProperty(db, form({ cameOn: addDays(today(), 10), valueThen: "5000000" }))).rejects.toThrow(/future/);
    expect(await repo.listAccounts(db)).toEqual([]);
    close();
  });
});
