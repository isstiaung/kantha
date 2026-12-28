// A created counterpart and the row it was created from.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { transferLinks } from "@/core/db/schema";
import { deleteImport } from "@/core/importers/commit";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { confirmTransfer, dropMirrorsDisprovedByStatements, mirrorTransfer } from "./index";

const setup = async () => {
  const t = await testDb();
  const bank = await repo.createAccount(t.db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
  const platform = await repo.createAccount(t.db, { name: "FD", institution: "Sample Deposits", type: "fd_platform", currency: "INR", country: "IN" });
  const statement = (name: string) => repo.createImportBatch(t.db, { source: "generic_csv", accountId: bank.id, filename: name, sha256: name, storedPath: null, rowCount: 1, params: {} });
  const paid = (batchId: string, date = "2025-03-02") =>
    repo.createTransaction(t.db, { accountId: bank.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: date, quantity: null, price: null, amount: D(45000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "UPI-SAMPLE DEPOSITS", importBatchId: batchId });
  const mirrors = async () => (await repo.allTransactions(t.db)).filter((x) => (x.raw as Record<string, unknown> | null)?.mirrorOf);
  const links = async () => (await t.db.select().from(transferLinks)).length;
  return { ...t, bank, platform, statement, paid, mirrors, links };
};

describe("a created counterpart and the row it was created from", () => {
  it("deleting the import takes the counterparts created from its rows, and their links, with it", async () => {
    const { db, close, platform, statement, paid, mirrors, links } = await setup();
    const batch = await statement("jan.csv");
    const out = await paid(batch.id);
    await mirrorTransfer(db, out.id, platform.id, { madeBy: "app" });
    expect(await mirrors()).toHaveLength(1);
    expect(await links()).toBe(1);
    await deleteImport(db, batch.id);
    expect(await repo.allTransactions(db)).toEqual([]);
    expect(await links()).toBe(0);
    await close();
  });

  it("a counterpart whose row was read again under a new identity follows the row it is paired with, and is not dropped", async () => {
    const { db, close, platform, statement, paid, mirrors } = await setup();
    const first = await statement("jan.csv");
    const out = await paid(first.id);
    await mirrorTransfer(db, out.id, platform.id, { madeBy: "app" });
    const [mirror] = await mirrors();
    // as a database written before this rule holds it: the row gone, its counterpart left, then the row read again and paired
    await repo.deleteTransferLinksForTransactions(db, [out.id]);
    await repo.deleteTransaction(db, out.id);
    const again = await paid((await statement("jan-again.csv")).id);
    await confirmTransfer(db, { fromTxnId: again.id, toTxnId: mirror!.id, madeBy: "you", reviewed: true });
    expect(await dropMirrorsDisprovedByStatements(db)).toBe(0);
    const [kept] = await mirrors();
    expect(kept!.id).toBe(mirror!.id);
    expect((kept!.raw as Record<string, unknown>).mirrorOf).toBe(again.id);
    expect(await dropMirrorsDisprovedByStatements(db)).toBe(0);
    await close();
  });

  it("a counterpart whose row is gone and that is paired with nothing stands on nothing: it goes", async () => {
    const { db, close, platform, statement, paid, mirrors } = await setup();
    const out = await paid((await statement("jan.csv")).id);
    await mirrorTransfer(db, out.id, platform.id, { madeBy: "app" });
    await repo.deleteTransferLinksForTransactions(db, [out.id]);
    await repo.deleteTransaction(db, out.id);
    expect(await dropMirrorsDisprovedByStatements(db)).toBe(1);
    expect(await mirrors()).toEqual([]);
    await close();
  });
});
