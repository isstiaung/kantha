// Review of the funds statement's reader, rewritten for the fix: a T-bill matures after the import (matureTreasuryBills),
// whatever file shows its purchase and whatever round credits follow; a difference returned in the next file is not lost; the
// shared key reaches rows stored before it. Synthetic data.

import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { brokerOrders } from "@/core/holdings/reconstruct";
import { linkMaturitiesPaidToBank, matureTreasuryBills } from "@/core/holdings/settlement";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { commitImport } from "../commit";
import { hashRow, hashRows, ZERODHA_ACCOUNT_LINES } from "../hash";
import { rehashStoredRows } from "../rehash";
import type { CanonicalRow } from "../types";
import { zerodhaLedger } from "./ledger";

type Line = [particulars: string, date: string, voucher: string, debit: string, credit: string, balance: string];
type Db = Awaited<ReturnType<typeof testDb>>["db"];

function file(from: string, to: string, lines: Line[]) {
  const text = [
    "Client ID,ZZ0000",
    `Ledger for Equity from ${from} to ${to}`,
    "",
    "particulars,posting_date,cost_center,voucher_type,debit,credit,net_balance",
    ...lines.map(([p, d, v, dr, cr, b]) => [p, d, "NSE-EQ", v, dr, cr, b].join(",")),
  ].join("\n");
  return zerodhaLedger.parse({ filename: `ledger-${from}.csv`, bytes: new TextEncoder().encode(text) }, { accountCurrency: "INR" });
}

const BLOCK: Line = ["Funds blocked for T-Bills order - 91T150224", "2023-11-14", "Journal Entry", "60000", "0", "50000"];
const BACK: Line = ["Difference in T-Bills purchase price reversed - 91T150224", "2023-11-16", "Journal Entry", "0", "1020", "51020"];

/** A broker holding `units` of the T-bill `code`, bought on `on`; the import's orders as given. */
async function holding(db: Db, code: string, on: string, units: number, orders: Record<string, unknown>[] = []) {
  const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
  const bill = await repo.createInstrument(db, { kind: "bond", name: `91-day T-bill ${code}`, symbol: code, currency: "INR", assetClass: "debt", geography: "india" });
  await commitImport(db, { source: "zerodha_ledger", accountId: broker.id, currency: "INR", filename: "ledger.csv", sha256: `l-${code}`, storedPath: null, params: { orders }, checkpoint: null, instrumentIdFor: () => bill.id, fresh: [{ row: { tradeDate: on, type: "BUY", amount: D(units * 98.3), quantity: D(units), price: D("98.3"), fees: ZERO, taxes: ZERO, currency: "INR", narration: "T-bill", instrumentRef: { symbol: code }, rowIndex: 0, raw: {} }, hash: `b-${code}` }] });
  return { broker, bill };
}

describe("a T-bill in the funds statement", () => {
  it("the reader books the purchase at the money blocked less returned, and no maturity of its own", async () => {
    const r = await file("2023-04-01", "2024-03-31", [BLOCK, BACK, ["Funds added using UPI", "2024-03-12", "Bank Receipts", "0", "60000", "111020"]]);
    expect(r.rows.map((x) => `${x.tradeDate} ${x.type} ${x.amount.toFixed()}`)).toEqual(["2024-03-12 DEPOSIT 60000", "2023-11-16 BUY 58980"]);
    expect(r.orders!.map((o) => [o.code, o.kind, o.amount.toFixed()])).toEqual([["91T150224", "tbill", "58980"]]);
  });

  it("matures on its day, paid to the bank, whatever round credits come later; and not before its day", async () => {
    const { db, close } = await testDb();
    const { broker } = await holding(db, "91T150224", "2023-11-16", 600);
    expect(await matureTreasuryBills(db, "2024-02-14")).toEqual([]);
    expect((await matureTreasuryBills(db, "2024-06-10")).length).toBe(1);
    const rows = (await repo.allTransactions(db)).filter((t) => t.accountId === broker.id && (t.raw as Record<string, unknown> | null)?.tbill);
    expect(rows.map((t) => `${t.tradeDate} ${t.type} ${t.amount.toFixed()}`).sort()).toEqual(["2024-02-15 MATURITY 60000", "2024-02-15 WITHDRAWAL 60000"]);
    // run again: nothing doubles
    await matureTreasuryBills(db, "2024-06-10");
    expect((await repo.allTransactions(db)).filter((t) => (t.raw as Record<string, unknown> | null)?.tbill)).toHaveLength(2);
    close();
  });

  it("maturing after the statement that shows its purchase ends, it still matures", async () => {
    const { db, close } = await testDb();
    await holding(db, "91T090524", "2024-02-08", 600);
    await matureTreasuryBills(db, "2025-03-31");
    expect((await repo.allTransactions(db)).filter((t) => t.type === "MATURITY").map((t) => t.tradeDate)).toEqual(["2024-05-09"]);
    close();
  });

  it("its face credited back into the account (a line naming its code) is not also paid to the bank", async () => {
    const r = await file("2023-04-01", "2024-03-31", [["T-bill 91T150224 redemption proceeds", "2024-02-15", "Journal Entry", "0", "60000", "60000"]]);
    expect(r.rows).toEqual([]);
    expect(r.orders!.map((o) => [o.code, o.kind, o.credit])).toEqual([["91T150224", "tbill", true]]);
    const { db, close } = await testDb();
    await holding(db, "91T150224", "2023-11-16", 600, [{ date: "2024-02-15", code: "91T150224", kind: "tbill", amount: "60000", credit: true }]);
    await matureTreasuryBills(db, "2024-06-10");
    expect((await repo.allTransactions(db)).filter((t) => (t.raw as Record<string, unknown> | null)?.tbill).map((t) => t.type)).toEqual(["MATURITY"]);
    close();
  });

  it("links the bank's credit only when it names who pays a maturity", async () => {
    const { db, close } = await testDb();
    await holding(db, "91T150224", "2023-11-16", 600);
    const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const credit = (narration: string) => repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2024-02-15", quantity: null, price: null, amount: D(60000), fees: ZERO, taxes: ZERO, currency: "INR", narration });
    await credit("NEFT CR-SAMPLE EMPLOYER-SALARY");
    // the fund rails pay as a clearing corporation: a redemption of the same amount is not the bill's face
    await credit("NEFT CR-INDIAN CLEARING CORPORATION LTD-MF REDEMPTION");
    await matureTreasuryBills(db, "2024-06-10");
    expect(await linkMaturitiesPaidToBank(db)).toEqual([]);
    await credit("NEFT CR-ICIC0000000-CENTRAL DEPOSITORY SERVICES INDIA LIMITED");
    expect(await linkMaturitiesPaidToBank(db)).toHaveLength(1);
    close();
  });
});

describe("a difference returned in the next file", () => {
  it("on a T-bill: earned on it, in that file", async () => {
    const y2 = await file("2023-04-01", "2024-03-31", [["Difference in T-Bills purchase price reversed - 91T290623", "2023-04-03", "Journal Entry", "0", "1240", "51240"]]);
    expect(y2.rows.map((x) => [x.type, x.amount.toFixed(), x.instrumentRef?.symbol])).toEqual([["INTEREST", "1240", "91T290623"]]);
  });

  it("on a G-sec: lowers the order's cost", async () => {
    const y1 = await file("2023-04-01", "2024-03-31", [["Funds blocked for Government Securities order- 718GS33M24", "2024-03-28", "Book Voucher", "48215", "0", "0"]]);
    const y2 = await file("2024-04-01", "2025-03-31", [["Difference in Government securities purchase price reversed- 718GS33M24", "2024-04-02", "Reversal Voucher", "0", "2061.35", "0"]]);
    const asParams = (os: typeof y1.orders) => ({ orders: (os ?? []).map((o) => ({ ...o, amount: o.amount.toFixed() })) });
    const orders = brokerOrders([{ accountId: "a", params: asParams(y1.orders) }, { accountId: "a", params: asParams(y2.orders) }], "a");
    expect(orders.map((o) => [o.code, o.date, o.amount.toFixed()])).toEqual([["718GS33M24", "2024-03-28", "46153.65"]]);
  });
});

describe("the shared key for Zerodha's account lines", () => {
  it("a charge the Tax P&L stored before the key was shared is found by the funds statement's same line once the stored rows are rehashed", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const row: CanonicalRow = { tradeDate: "2023-05-10", type: "FEE", amount: D("354"), fees: ZERO, taxes: ZERO, currency: "INR", narration: "AMC for Demat Account for the period", rowIndex: 0, raw: { sheet: "Other Debits and Credits" } };
    // how an earlier version stored it: hashed under the Tax P&L's own source
    const stored = await hashRow("zerodha_taxpnl", broker.id, row, 0);
    await commitImport(db, { source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: "taxpnl.xlsx", sha256: "tp", storedPath: null, params: { period: { from: "2023-04-01", to: "2024-03-31" } }, checkpoint: null, fresh: [{ row, hash: stored }] });
    await rehashStoredRows(db);
    const [now] = await hashRows("zerodha_ledger", broker.id, [{ ...row, raw: {}, dedupeAs: ZERODHA_ACCOUNT_LINES }]);
    expect((await repo.allTransactions(db))[0]!.sourceRowHash).toBe(now);
    close();
  });
});

describe("two segments' funds statements of one year", () => {
  it("are not one file: the second does not replace the first", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const period = (scope: string) => ({ from: "2023-04-01", to: "2024-03-31", scope });
    await commitImport(db, { source: "zerodha_ledger", accountId: broker.id, currency: "INR", filename: "eq.xlsx", sha256: "e".repeat(64), storedPath: null, params: { period: period("equity") }, fresh: [], checkpoint: { date: "2024-03-31", balance: D(0) } });
    const { importConflicts } = await import("../commit");
    const c = await importConflicts(db, { source: "zerodha_ledger", accountId: broker.id, period: period("commodity"), sha256: "c".repeat(64) });
    expect([c.replaces.length, c.containing ?? null, c.partial.length]).toEqual([0, null, 0]);
    close();
  });
});
