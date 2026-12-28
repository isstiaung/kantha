import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { resetAllData } from "./maintenance";

describe("resetAllData", () => {
  it("empties every table and leaves the database usable", async () => {
    const { db, close } = await testDb();
    const a = await repo.createAccount(db, { name: "Savings", institution: "HDFC", type: "bank", currency: "INR", country: "IN" });
    await repo.createTransaction(db, { accountId: a.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2024-01-01", quantity: null, price: null, amount: D(100), fees: ZERO, taxes: ZERO, currency: "INR", narration: "x" });
    await repo.addCheckpoint(db, { accountId: a.id, date: "2024-01-31", kind: "balance", value: D(100), currency: "INR", source: "test" });
    await repo.setSetting(db, "deposits.ignored", ["1"]);
    expect((await repo.listTransactions(db)).total).toBe(1);
    await resetAllData(db);
    expect((await repo.listTransactions(db)).total).toBe(0);
    expect(await repo.listAccounts(db)).toEqual([]);
    expect(await repo.allCheckpoints(db)).toEqual([]);
    expect(await repo.getSetting(db, "deposits.ignored")).toBeUndefined();
    // still a working database
    const b = await repo.createAccount(db, { name: "Again", institution: "Axis", type: "bank", currency: "INR", country: "IN" });
    expect(b.name).toBe("Again");
    close();
  });

  it("keeps the one-off maintenance rules already run", async () => {
    const { db, close } = await testDb();
    await repo.setSetting(db, repo.MAINTENANCE_DONE_SETTING, ["a-rule"]);
    await repo.setSetting(db, "app", { x: 1 });
    await resetAllData(db);
    expect(await repo.getSetting(db, repo.MAINTENANCE_DONE_SETTING)).toEqual(["a-rule"]);
    expect(await repo.getSetting(db, "app")).toBeUndefined();
    close();
  });

  it("a failure part-way leaves the data as it was, not half wiped", async () => {
    const { db, exec, close } = await testDb();
    const a = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    await repo.createTransaction(db, { accountId: a.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2024-01-01", quantity: null, price: null, amount: D(100), fees: ZERO, taxes: ZERO, currency: "INR", narration: "x" });
    await repo.setSetting(db, "deposits.ignored", ["1"]);
    // the delete of accounts (near the end) fails, as an IPC or disk error would
    await exec.execute("CREATE TRIGGER no_account_delete BEFORE DELETE ON accounts BEGIN SELECT RAISE(ABORT, 'disk gone'); END");
    await expect(resetAllData(db)).rejects.toThrow(/disk gone/);
    expect((await repo.listTransactions(db)).total).toBe(1);
    expect(await repo.listAccounts(db)).toHaveLength(1);
    expect(await repo.getSetting(db, "deposits.ignored")).toEqual(["1"]);
    close();
  });
});
