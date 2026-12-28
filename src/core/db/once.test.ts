import { describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { once, onlyReads } from "./once";
import { testDb } from "./testing";

const account = { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" } as repo.AccountInput;
const row = (accountId: string, amount: string) =>
  ({ accountId, type: "DEPOSIT", tradeDate: "2024-01-01", amount: D(amount), fees: D(0), taxes: D(0), currency: "INR" }) as unknown as repo.TransactionInput;

describe("a read is kept until something is written", () => {
  it("asks once between two writes, and again after each kind of write", async () => {
    const { db, exec } = await testDb();
    let asked = 0;
    const read = () => once(db, "count", async () => ++asked);
    await Promise.all([read(), read()]);
    expect(await read()).toBe(1);
    await repo.createAccount(db, account); // insert
    expect(await read()).toBe(2);
    await db.run(sql`UPDATE accounts SET name = 'Other'`);
    expect(await read()).toBe(3);
    await db.all(sql`UPDATE accounts SET name = 'Third' RETURNING id`); // a write that returns rows
    expect(await read()).toBe(4);
    await exec.batch([{ sql: "DELETE FROM accounts", params: [] }]);
    expect(await read()).toBe(5);
    await db.all(sql`SELECT 1`);
    expect(await read()).toBe(5);
  });

  it("does not keep a read that a write overtook, nor one that failed", async () => {
    const { db } = await testDb();
    let release!: () => void;
    const early = once(db, "slow", () => new Promise<string>((r) => (release = () => r("before the write"))));
    await repo.createAccount(db, account);
    expect(await once(db, "slow", async () => "after the write")).toBe("after the write");
    release();
    await early;
    expect(await once(db, "slow", async () => "not asked")).toBe("after the write");

    await expect(once(db, "bad", () => Promise.reject(new Error("no")))).rejects.toThrow("no");
    expect(await once(db, "bad", async () => "fine")).toBe("fine");
  });

  it("two databases never share an answer", async () => {
    const [a, b] = [await testDb(), await testDb()];
    await repo.createAccount(a.db, account);
    expect(await once(a.db, "k", async () => "a")).toBe("a");
    expect(await once(b.db, "k", async () => "b")).toBe("b");
  });

  it("the rows the engine reads follow a row added, changed and deleted", async () => {
    const { db } = await testDb();
    const acc = await repo.createAccount(db, account);
    expect(await repo.allTransactions(db)).toHaveLength(0);
    const t = await repo.createTransaction(db, row(acc.id, "10"));
    expect(await repo.allTransactions(db)).toHaveLength(1);
    expect(await repo.allTransactions(db)).toBe(await repo.allTransactions(db));
    await repo.updateTransaction(db, t.id, { narration: "changed" });
    expect((await repo.allTransactions(db))[0]!.narration).toBe("changed");
    await repo.deleteTransaction(db, t.id);
    expect(await repo.allTransactions(db)).toHaveLength(0);
  });

  it("only a SELECT counts as reading", () => {
    expect(onlyReads(' select "id" from "accounts"')).toBe(true);
    for (const s of ["insert into a values (1) returning id", "WITH x AS (SELECT 1) DELETE FROM a", "PRAGMA user_version = 3", "delete from a"]) expect(onlyReads(s)).toBe(false);
  });
});
