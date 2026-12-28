// A real folder holds over a hundred statements: the plan and its run stay quick, and the app's own steps after an import
// (afterImport.ts) are not run again for a file that changed nothing. Synthetic data only.

import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { listTransferLinks } from "@/core/transfers";
import { planFolder, runFolderPlan, RunPasswords } from "./folder";
import { afterStatements } from "./statementImport";

/** An HDFC NetBanking-style CSV for the built-in `hdfc_savings` preset: the account's number above the table. */
const csv = (last4: string, rows: [date: string, narration: string, withdrawal: string, deposit: string, balance: string][]) =>
  new TextEncoder().encode(["HDFC Bank Ltd.", `Account No: XXXXXXXX${last4}`, "", "Date,Narration,Withdrawal Amt.,Deposit Amt.,Closing Balance", ...rows.map((r) => r.join(","))].join("\n"));

const pad = (n: number) => String(n).padStart(2, "0");

describe("a folder of 127 statements", () => {
  it("plans and imports in a bounded time, one month per file across three accounts", async () => {
    const { db } = await testDb();
    const tails = ["1111", "2222", "3333"];
    for (const [i, t] of tails.entries()) await repo.createAccount(db, { institution: "HDFC Bank", name: `S${i}`, type: "bank", currency: "INR", country: "IN", identifiers: { last4: t } });
    const files = new Map<string, Uint8Array>();
    let n = 0;
    for (const [a, tail] of tails.entries()) {
      let balance = 1000;
      for (let m = 0; m < 43 && n < 127; m++, n++) {
        const y = 2020 + Math.floor(m / 12);
        const mo = pad((m % 12) + 1);
        const rows: [string, string, string, string, string][] = [];
        for (let d = 1; d <= 20; d += 4) {
          balance += 100;
          rows.push([`${pad(d)}/${mo}/${String(y).slice(2)}`, `CREDIT ${a}-${m}-${d}`, "", "100.00", `${balance}.00`]);
        }
        files.set(`${tail}-${y}-${mo}.csv`, csv(tail, rows));
      }
    }
    const mem = { read: async (p: string) => files.get(p)!, passwords: new RunPasswords(async () => null) };
    const started = Date.now();
    const plan = await planFolder(db, [...files.keys()].map((k) => ({ path: k, relPath: `hdfc/${k}` })), mem);
    expect(plan.lines.filter((l) => l.status === "new")).toHaveLength(127);
    const r = await runFolderPlan(db, plan.lines, { read: mem.read });
    const ms = Date.now() - started;
    expect(r).toMatchObject({ done: 127, failed: [] });
    expect(ms).toBeLessThan(60_000);
  }, 120_000);

  it("a file that wrote nothing new runs no Confirm all, Create all or Add all", async () => {
    const { db } = await testDb();
    const a = await repo.createAccount(db, { institution: "HDFC Bank", name: "A", type: "bank", currency: "INR", country: "IN" });
    const b = await repo.createAccount(db, { institution: "Axis Bank", name: "B", type: "bank", currency: "INR", country: "IN" });
    const row = (accountId: string, type: "WITHDRAWAL" | "DEPOSIT", narration: string) =>
      repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate: "2024-02-10", quantity: null, price: null, amount: D(40000), fees: ZERO, taxes: ZERO, currency: "INR", narration, notes: null });
    await row(a.id, "WITHDRAWAL", "NEFT TO AXIS BANK SELF ACCOUNT");
    await row(b.id, "DEPOSIT", "NEFT FROM HDFC BANK SELF ACCOUNT");
    const quiet = await afterStatements(db, b, { committed: true, changed: false });
    expect(quiet.auto).toBeNull();
    expect(await listTransferLinks(db)).toEqual([]);
    const ran = await afterStatements(db, b, { committed: true });
    expect(ran.auto?.linked).toBe(1);
  });
});
