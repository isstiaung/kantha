// An instrument made by hand, deleted and made again is one, whether its statement or the setup comes first. Invented names.
import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import { loadSetup, parseSetup, perform, serialiseSetup } from "@/core/decisions";
import { withLedgerLock } from "@/core/ledgerLock";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";

const X = { kind: "equity", name: "Sample Limited", symbol: "SAMPLE", isin: "INE000A01010", exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" } as const;

describe("an instrument made, gone, and made again, its statement imported before the setup is loaded", () => {
  /** What an import does: takes the instrument by its ISIN, or makes it. */
  const statement = async (db: Db) => {
    const a = await repo.createAccount(db, { institution: "Testbroker", name: "Demat", type: "broker", currency: "INR", country: "IN" });
    const i = (await repo.listInstruments(db)).find((x) => x.isin === X.isin) ?? (await repo.createInstrument(db, X));
    await repo.createTransaction(db, { accountId: a.id, instrumentId: i.id, type: "BUY", tradeDate: "2025-01-01", quantity: D(10), price: D(100), amount: D(1000), fees: D(0), taxes: D(0), currency: "INR", narration: null });
  };
  const held = async (db: Db) => {
    const rows = await repo.allTransactions(db);
    return (await repo.listInstruments(db)).map((i) => `${i.name}, ${i.assetClass}, ${i.subClass}, rows ${rows.filter((r) => r.instrumentId === i.id).length}`).sort();
  };
  const over = async (one: Db) => {
    const setup = parseSetup(await serialiseSetup(one));
    const two = await testDb();
    await statement(two.db);
    await withLedgerLock(two.db, () => loadSetup(two.db, setup));
    return held(two.db);
  };

  it.each(["once", "twice"])("deleted %s: one holding, with the fields given last", async (times) => {
    const { db } = await testDb();
    for (let i = 0; i < (times === "once" ? 1 : 2); i++) {
      const made = await perform(db, "instrument.create", { ...X, subClass: `Class ${i}` });
      await perform(db, "instrument.delete", { id: made.id });
    }
    await perform(db, "instrument.create", { ...X, assetClass: "debt", subClass: "Right class" });
    await statement(db);
    expect(await held(db)).toEqual(["Sample Limited, debt, Right class, rows 1"]);
    expect(await over(db)).toEqual(await held(db));
  });

  it("two made alike on purpose stay two, one of them edited to be so", async () => {
    const { db } = await testDb();
    const other = await perform(db, "instrument.create", { ...X, isin: null, symbol: "OTHER", subClass: "First" });
    await perform(db, "instrument.update", { id: other.id, patch: { symbol: "SAMPLE" } });
    await perform(db, "instrument.create", { ...X, isin: null, subClass: "Second" });
    const setup = parseSetup(await serialiseSetup(db));
    const two = await testDb();
    await withLedgerLock(two.db, () => loadSetup(two.db, setup));
    expect(await held(two.db)).toEqual(await held(db));
    expect(await held(two.db)).toHaveLength(2);
  });
});
