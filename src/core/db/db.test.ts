import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { testDb } from "./testing";
import { accounts, instruments, transactions } from "./schema";
import { D } from "@/core/model/decimal";

const now = new Date().toISOString();

describe("drizzle over the Executor proxy", () => {
  let close: () => void = () => {};
  afterEach(() => close());

  it("migrates, inserts, selects, gets, joins, round-trips decimals", async () => {
    const t = await testDb();
    close = t.close;
    const { db } = t;

    await db.insert(accounts).values({
      id: "a1", name: "HDFC Savings", institution: "HDFC Bank", type: "bank",
      currency: "INR", country: "IN", createdAt: now, updatedAt: now,
    });
    await db.insert(instruments).values({
      id: "i1", kind: "equity", name: "Infosys", symbol: "INFY", isin: "INE009A01021", exchange: "NSE",
      currency: "INR", assetClass: "equity", geography: "india", identifiers: { yahoo: "INFY.NS" },
      createdAt: now, updatedAt: now,
    });
    await db.insert(transactions).values({
      id: "t1", accountId: "a1", instrumentId: "i1", type: "BUY", tradeDate: "2024-01-05",
      quantity: D("10.5"), price: D("1500.123456789"), amount: D("15751.2962962845"),
      fees: D("20"), taxes: D("1.5"), currency: "INR", createdAt: now,
    });

    const all = await db.select().from(accounts);
    expect(all).toHaveLength(1);
    expect(all[0]?.status).toBe("active");

    const one = await db.query.instruments.findFirst({ where: eq(instruments.id, "i1") });
    expect(one?.identifiers).toEqual({ yahoo: "INFY.NS" });
    expect(one?.manualValued).toBe(false);

    const none = await db.query.instruments.findFirst({ where: eq(instruments.id, "nope") });
    expect(none).toBeUndefined();

    const [txn] = await db.select().from(transactions);
    expect(txn?.quantity?.toFixed()).toBe("10.5");
    expect(txn?.price?.toFixed()).toBe("1500.123456789");
    expect(txn?.amount.times(2).toFixed()).toBe("31502.592592569");

    // join with duplicate column names (id) — the array-row contract must keep them apart
    const joined = await db
      .select({ txnId: transactions.id, acct: accounts.name, inst: instruments.name, accountId: accounts.id })
      .from(transactions)
      .innerJoin(accounts, eq(transactions.accountId, accounts.id))
      .innerJoin(instruments, eq(transactions.instrumentId, instruments.id));
    expect(joined).toEqual([{ txnId: "t1", acct: "HDFC Savings", inst: "Infosys", accountId: "a1" }]);

    // unique source hash
    await db.insert(transactions).values({
      id: "t2", accountId: "a1", type: "DEPOSIT", tradeDate: "2024-01-01", amount: D(100),
      fees: D(0), taxes: D(0), currency: "INR", sourceRowHash: "h1", createdAt: now,
    });
    await expect(
      db.insert(transactions).values({
        id: "t3", accountId: "a1", type: "DEPOSIT", tradeDate: "2024-01-01", amount: D(100),
        fees: D(0), taxes: D(0), currency: "INR", sourceRowHash: "h1", createdAt: now,
      }),
    ).rejects.toThrow();
  });

  it("re-running migrations is a no-op", async () => {
    const t = await testDb();
    close = t.close;
    const { runMigrations } = await import("./migrate");
    const { loadMigrationsFromDisk } = await import("./testing");
    expect(await runMigrations(t.exec, loadMigrationsFromDisk())).toEqual([]);
  });
});
