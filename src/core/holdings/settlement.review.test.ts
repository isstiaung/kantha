// Redemptions paid straight to the bank. Synthetic data only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { buildPositionBook, cashKey } from "@/core/engine/positions";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { commitImport, deleteImport } from "@/core/importers/commit";
import type { CanonicalRow } from "@/core/importers/types";
import { settleRedemptionsPaidToBank } from "./settlement";

type Db = Awaited<ReturnType<typeof testDb>>["db"];
const cash = async (db: Db, accountId: string) => buildPositionBook(await repo.allTransactions(db)).get(cashKey(accountId, "INR"))?.quantity.toFixed(2);
const credit = (date: string, amount: string, i: number): CanonicalRow => ({ tradeDate: date, type: "DEPOSIT", amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration: `0000${i}23456789-0123456789`, rowIndex: i, raw: {} });
const bankStatement = (db: Db, accountId: string, sha: string, rows: CanonicalRow[]) =>
  commitImport(db, { source: "generic", accountId, currency: "INR", filename: `${sha}.csv`, sha256: sha, storedPath: null, params: {}, checkpoint: null, fresh: rows.map((r, i) => ({ row: r, hash: `${sha}-${r.tradeDate}-${r.amount.toFixed()}-${i}` })) });

async function setup() {
  const { db, close } = await testDb();
  const broker = await repo.createAccount(db, { name: "Kite-Coin", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
  const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
  const fund = await repo.createInstrument(db, { kind: "mf", name: "SAMPLE ABSOLUTE FUND - DIRECT PLAN", currency: "INR", assetClass: "equity", geography: "india" });
  const t = (accountId: string, type: "BUY" | "SELL", date: string, amount: string, extra: Partial<repo.TransactionInput> = {}) =>
    repo.createTransaction(db, { accountId, instrumentId: fund.id, type, tradeDate: date, quantity: D(100), price: D(1), amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", ...extra });
  await t(broker.id, "BUY", "2023-01-10", "50000", { quantity: D(1000), price: D(50) });
  return { db, close, broker, bank, fund, t };
}

describe("a settlement outlives the bank statement it was made from", () => {
  it("deleting the bank import leaves the broker's WITHDRAWAL and TAX behind: the sale's proceeds vanish from net worth", async () => {
    const { db, close, broker, bank, t } = await setup();
    await t(broker.id, "SELL", "2023-04-18", "43718.2391", { quantity: D(1000) });
    const imp = await bankStatement(db, bank.id, "hdfc-apr", [credit("2023-04-21", "43717.80", 1)]);
    expect((await settleRedemptionsPaidToBank(db)).linked).toBe(1);
    await deleteImport(db, imp.batchId);
    // with the bank credit gone, nothing has left the broker: its cash is the sale's proceeds again (less the BUY)
    expect(await cash(db, broker.id)).toBe("-6281.76");
    close();
  });

  it("re-importing the statement after deleting it does not settle the sale again: the credit reads as income once more", async () => {
    const { db, close, broker, bank, t } = await setup();
    await t(broker.id, "SELL", "2023-04-18", "43718.2391", { quantity: D(1000) });
    const imp = await bankStatement(db, bank.id, "hdfc-apr", [credit("2023-04-21", "43717.80", 1)]);
    expect((await settleRedemptionsPaidToBank(db)).linked).toBe(1);
    await deleteImport(db, imp.batchId);
    await bankStatement(db, bank.id, "hdfc-apr-again", [credit("2023-04-21", "43717.80", 1)]);
    // the sale still carries `settles` from the first run, so the fresh credit is never paired (flowClass stays null: income)
    expect((await settleRedemptionsPaidToBank(db)).linked).toBe(1);
    close();
  });
});

describe("two redemptions with the same proceeds", () => {
  it("the first one's settlement does not count as the second one's payout when its credit arrives in the next statement", async () => {
    const { db, close, broker, bank, t } = await setup();
    // two amount-based redemptions of 10,000.10 on consecutive days; the fund house pays each less 0.001% STT
    await t(broker.id, "SELL", "2023-06-13", "10000.10");
    await t(broker.id, "SELL", "2023-06-14", "10000.10");
    // first statement closes on 15 June with the first credit…
    await bankStatement(db, bank.id, "hdfc-1", [credit("2023-06-15", "10000.00", 1)]);
    expect((await settleRedemptionsPaidToBank(db)).linked).toBe(1);
    // …the next one brings the second, two days later and inside the second sale's week
    await bankStatement(db, bank.id, "hdfc-2", [credit("2023-06-19", "10000.00", 2)]);
    // the "already paid out" check finds the FIRST sale's linked WITHDRAWAL (15 June, same figure) inside the second sale's
    // window and skips it: 10,000 stays on the broker and the bank credit reads as income
    expect((await settleRedemptionsPaidToBank(db)).linked).toBe(1);
    close();
  });
});
