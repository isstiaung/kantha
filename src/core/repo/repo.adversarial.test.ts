// Adversarial probes for src/core/repo and the drizzle proxy.
// Each test began as a defect that was found and fixed, and keeps it from coming back.
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";

let db: Db;
let close: () => void;

beforeEach(async () => {
  const t = await testDb();
  db = t.db;
  close = t.close;
});
afterEach(() => close());

describe("deleteTransactionsByBatch", () => {
  it("reports how many rows it removed (the compensation path of commitImport relies on it)", async () => {
    const acct = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const batch = await repo.createImportBatch(db, { source: "generic", accountId: acct.id, filename: "x.csv", sha256: "0".repeat(64), storedPath: null, rowCount: 2, params: {} });
    await repo.insertTransactions(db, [
      { id: "t1", accountId: acct.id, type: "DEPOSIT", tradeDate: "2024-01-01", amount: D(1), fees: D(0), taxes: D(0), currency: "INR", importBatchId: batch.id, createdAt: "x" },
      { id: "t2", accountId: acct.id, type: "DEPOSIT", tradeDate: "2024-01-02", amount: D(2), fees: D(0), taxes: D(0), currency: "INR", importBatchId: batch.id, createdAt: "x" },
    ]);
    const removed = await repo.deleteTransactionsByBatch(db, batch.id);
    expect((await repo.listTransactions(db)).total).toBe(0);
    // createDb's `run` branch returns `{ rows: [] }`, so drizzle's result never carries `changes`.
    expect(removed).toBe(2);
  });
});

describe("listTransactions search", () => {
  it("treats the user's text literally: '%' and '_' are not LIKE wildcards", async () => {
    const acct = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const mk = (narration: string) =>
      repo.createTransaction(db, { accountId: acct.id, type: "DEPOSIT", tradeDate: "2024-01-01", amount: D(1), fees: D(0), taxes: D(0), currency: "INR", narration });
    await mk("ABC");
    await mk("50% cashback");
    await mk("UPI_REF");
    // whereFor() interpolates the search string straight into `%…%`.
    expect((await repo.listTransactions(db, { search: "_B_" })).total).toBe(0); // matches "ABC"
    expect((await repo.listTransactions(db, { search: "%" })).total).toBe(1); // matches everything
    expect((await repo.listTransactions(db, { search: "UPI_REF" })).total).toBe(1);
  });
});
