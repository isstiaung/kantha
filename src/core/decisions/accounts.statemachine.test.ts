// State-machine audit: account status. active → closed writes the balance off; the
// form also lets the user set the status back to active and clear the closing date, and nothing undoes the write-off.

import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { dataHealth } from "@/core/reconcile";
import { perform } from "./index";

describe("account status", () => {
  it("closed → active (status set back, closing date cleared) removes the closing write-off", async () => {
    const { db } = await testDb();
    const a = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    await repo.createTransaction(db, { accountId: a.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2024-01-02", quantity: null, price: null, amount: D(1000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "SALARY", notes: null, importBatchId: null, raw: {} });
    await perform(db, "account.update", { id: a.id, patch: { status: "closed", closedAt: "2024-12-31" } });
    const writeOff = (await repo.allTransactions(db)).filter((t) => t.accountId === a.id && (t.raw as Record<string, unknown> | null)?.adjustment === "closed");
    expect(writeOff.map((t) => [t.tradeDate, t.amount.toFixed()])).toEqual([["2025-01-01", "-1000"]]);
    // the user reopens it (Accounts → edit: status Active, closing date cleared)
    await perform(db, "account.update", { id: a.id, patch: { status: "active", closedAt: null } });
    expect((await repo.getAccount(db, a.id))?.status).toBe("active");
    // FINDING: the write-off row stays, so an open account reads as empty from 2025-01-01 (Reconcile, net worth)
    expect((await repo.allTransactions(db)).filter((t) => t.accountId === a.id && (t.raw as Record<string, unknown> | null)?.adjustment === "closed")).toEqual([]);
  });

  const base = { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" } as const;
  const deposit = (db: Awaited<ReturnType<typeof testDb>>["db"], accountId: string) =>
    repo.createTransaction(db, { accountId, instrumentId: null, type: "DEPOSIT", tradeDate: "2024-01-02", quantity: null, price: null, amount: D(1000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "SALARY", notes: null, importBatchId: null, raw: {} });

  it("made with a closing date that has passed, it is closed from the start", async () => {
    const { db, close } = await testDb();
    const a = await perform(db, "account.create", { ...base, status: "active", closedAt: "2024-12-31" });
    expect([a.status, a.closedAt]).toEqual(["closed", "2024-12-31"]);
    const open = await perform(db, "account.create", { ...base, name: "Second", status: "active", closedAt: "2999-12-31" });
    expect(open.status).toBe("active");
    close();
  });

  it("set back to active alone, the closing date that has passed goes with it, and the decision says so", async () => {
    const { db, close } = await testDb();
    const a = await repo.createAccount(db, { ...base });
    await deposit(db, a.id);
    await perform(db, "account.update", { id: a.id, patch: { status: "closed", closedAt: "2024-12-31" } });
    await perform(db, "account.update", { id: a.id, patch: { status: "active" } });
    const now = await repo.getAccount(db, a.id);
    expect([now?.status, now?.closedAt]).toEqual(["active", null]);
    expect((await repo.allTransactions(db)).map((t) => t.type)).toEqual(["DEPOSIT"]);
    expect((await repo.listDecisions(db)).at(-1)!.payload).toMatchObject({ patch: { status: "active", closedAt: null } });
    close();
  });

  it("closed with no date is one line on data health, until it has one", async () => {
    const { db, close } = await testDb();
    const a = await repo.createAccount(db, { ...base, status: "closed" });
    const b = await repo.createAccount(db, { ...base, name: "Old", status: "closed" });
    const lines = async () => (await dataHealth(db, "2026-06-30")).filter((i) => i.kind === "closed_no_date");
    expect((await lines()).map((i) => [i.id, i.severity])).toEqual([["closed_no_date", "info"]]);
    await deposit(db, a.id);
    expect((await lines()).map((i) => i.severity)).toEqual(["warn"]);
    await perform(db, "account.update", { id: a.id, patch: { closedAt: "2024-12-31" } });
    await perform(db, "account.update", { id: b.id, patch: { closedAt: "2024-12-31" } });
    expect(await lines()).toEqual([]);
    close();
  });
});
