import { describe, it, expect } from "vitest";
import { testDb } from "@/core/db/testing";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { commitImport, sha256HexBytes } from "./commit";
import type { HashedRow } from "./hash";
import type { CanonicalRow } from "./types";

function row(i: number, type: CanonicalRow["type"] = "DEPOSIT"): CanonicalRow {
  return { tradeDate: `2024-02-${String(i + 1).padStart(2, "0")}`, type, amount: D(100 + i), fees: D(0), taxes: D(0), currency: "INR", narration: `row ${i}`, balance: D(1000 + i), rowIndex: i, raw: {} };
}

describe("commitImport", () => {
  it("writes batch, transactions and checkpoint", async () => {
    const { db, close } = await testDb();
    const a = await repo.createAccount(db, { name: "Savings", institution: "HDFC", type: "bank", currency: "INR", country: "IN" });
    const fresh: HashedRow[] = [0, 1, 2].map((i) => ({ row: row(i), hash: `h${i}` }));
    const r = await commitImport(db, {
      source: "generic", accountId: a.id, currency: "INR", filename: "x.csv", sha256: "abc", storedPath: null, params: { v: 1 },
      fresh, checkpoint: { date: "2024-02-03", balance: D(1002) },
    });
    expect(r.inserted).toBe(3);
    expect(r.checkpointed).toBe(true);
    expect((await repo.listTransactions(db, { importBatchId: r.batchId })).total).toBe(3);
    expect((await repo.allCheckpoints(db))[0]?.value?.toFixed()).toBe("1002");
    expect((await repo.listImportBatches(db))[0]?.rowCount).toBe(3);
    close();
  });

  it("compensates when an insert fails", async () => {
    const { db, close } = await testDb();
    const a = await repo.createAccount(db, { name: "Savings", institution: "HDFC", type: "bank", currency: "INR", country: "IN" });
    // duplicate hashes violate the unique index on the second row
    const fresh: HashedRow[] = [{ row: row(0), hash: "same" }, { row: row(1), hash: "same" }];
    await expect(
      commitImport(db, { source: "generic", accountId: a.id, currency: "INR", filename: "x.csv", sha256: "abc", storedPath: null, params: {}, fresh, checkpoint: null }),
    ).rejects.toThrow();
    expect((await repo.listTransactions(db)).total).toBe(0);
    expect(await repo.listImportBatches(db)).toHaveLength(0);
    close();
  });

  it("hashes bytes", async () => {
    expect(await sha256HexBytes(new TextEncoder().encode("abc"))).toBe("ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad");
  });
});

describe("closing balances per file and deleting an account with its data", () => {
  it("keeps every file's closing balance once, and a deleted account takes its imports, rows and checkpoints with it", async () => {
    const { deleteAccountWithData } = await import("./commit");
    const { db, close } = await testDb();
    const a = await repo.createAccount(db, { name: "Forex", institution: "Axis", type: "bank", currency: "SGD", country: "IN" });
    const b = await repo.createAccount(db, { name: "Savings", institution: "HDFC", type: "bank", currency: "INR", country: "IN" });
    const jan: HashedRow[] = [{ row: { ...row(0), currency: "SGD" }, hash: "j1" }];
    const feb: HashedRow[] = [{ row: { ...row(5), currency: "SGD" }, hash: "f1" }];
    const r1 = await commitImport(db, { source: "x", accountId: a.id, currency: "SGD", filename: "jan.pdf", sha256: "j", storedPath: null, params: {}, fresh: jan, checkpoint: { date: "2024-01-31", balance: D(900) } });
    const r2 = await commitImport(db, { source: "x", accountId: a.id, currency: "SGD", filename: "feb.pdf", sha256: "f", storedPath: null, params: {}, fresh: feb, checkpoint: { date: "2024-02-29", balance: D(800) } });
    expect([r1.checkpointed, r2.checkpointed]).toEqual([true, true]);
    // the same closing balance again (an overlapping file) is not a second checkpoint
    const r3 = await commitImport(db, { source: "x", accountId: a.id, currency: "SGD", filename: "feb-again.pdf", sha256: "g", storedPath: null, params: {}, fresh: [{ row: { ...row(6), currency: "SGD" }, hash: "f2" }], checkpoint: { date: "2024-02-29", balance: D(800) } });
    expect(r3.checkpointed).toBe(false);
    expect((await repo.allCheckpoints(db)).filter((c) => c.accountId === a.id)).toHaveLength(2);
    await repo.createTransaction(db, { accountId: b.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2024-03-01", quantity: null, price: null, amount: D(1), fees: D(0), taxes: D(0), currency: "INR", narration: "other account" });
    const res = await deleteAccountWithData(db, a.id);
    expect(res.imports).toBe(3);
    expect((await repo.listTransactions(db, { accountId: a.id })).total).toBe(0);
    expect((await repo.allCheckpoints(db)).filter((c) => c.accountId === a.id)).toEqual([]);
    expect((await repo.listImportBatches(db)).filter((x) => x.accountId === a.id)).toEqual([]);
    expect((await repo.listAccounts(db)).map((x) => x.name)).toEqual(["Savings"]);
    expect((await repo.listTransactions(db, { accountId: b.id })).total).toBe(1);
    close();
  });
});
