// Spending that is to be reimbursed, over whole ledgers: the split against Cash flow, brands, replay, and what pays a mark back.
import { describe, expect, it } from "vitest";
import type { Transaction } from "@/core/db/schema";
import { cashFlow, cashFlowTotals } from "@/core/cashflow";
import { testDb } from "@/core/db/testing";
import { loadSetup, parseSetup, perform, serialiseSetup } from "@/core/decisions";
import { mkAccount } from "@/core/engine/testutil";
import { withLedgerLock } from "@/core/ledgerLock";
import { D } from "@/core/model/decimal";
import { claimMarks, type ClaimMarks } from "./claims";
import { byMonth, claimSplit, ownItems, spending, spendTotal, stillOwed } from "./index";

let seq = 0;
function txn(accountId: string, type: Transaction["type"], tradeDate: string, amount: string, narration: string, o: Partial<Transaction> = {}): Transaction {
  return {
    id: `r${String(++seq).padStart(4, "0")}`, accountId, instrumentId: null, type, tradeDate, tradeAt: null, quantity: null, price: null, amount: D(amount), fees: D(0), taxes: D(0), currency: "INR",
    fxRateToInr: null, narration, notes: null, groupId: null, flowClass: null, importBatchId: null, sourceRowHash: null, raw: null, createdAt: "2025-01-01T00:00:00Z", ...o,
  };
}
const accounts = [
  mkAccount({ id: "bank", type: "bank", institution: "Bank One" }),
  mkAccount({ id: "card", type: "credit_card", institution: "Card Co" }),
  mkAccount({ id: "card2", type: "credit_card", institution: "Other Card" }),
];
const ALL = ["2000-01-01", "2099-12-31"] as const;
const PAYER = "NEFT CR-ABCD0000001-NORTHPEAK PRIVATE LIMITED-A PERSON-N000000000001";
const pay = () => ["2025-04-30", "2025-05-31", "2025-06-30"].map((d) => txn("bank", "DEPOSIT", d, "100000", PAYER));

function read(transactions: Transaction[], claims: ClaimMarks, payers: Record<string, "incomeBack" | "income" | "own" | "other"> = { NORTHPEAK: "incomeBack" }) {
  const cf = cashFlow({ accounts, transactions, links: [], marks: payers, rate: () => D(80) });
  const s = spending({ accounts, transactions, links: [], entries: cf.entries, marks: {}, claims });
  return { cf, s };
}
const fixed = (split: ReturnType<typeof claimSplit>) => Object.fromEntries(Object.entries(split).map(([k, v]) => [k, v.toFixed()]));
const itemOf = (s: ReturnType<typeof read>["s"], t: Transaction) => s.items.find((i) => i.txnId === t.id)!;

describe("spending that is to be reimbursed, over a whole ledger", () => {
  it("own + claim − back is Cash flow's Spending in every month, with refunds, a foreign row, a payee marked and rows said either way", () => {
    const flight = txn("card", "CARD_SPEND", "2025-05-02", "9000", "AN AIRLINE DELHI");
    const second = txn("card", "CARD_SPEND", "2025-05-20", "4000", "AN AIRLINE DELHI");
    const refund = txn("card", "CARD_PAYMENT", "2025-06-03", "4000", "AN AIRLINE DELHI");
    const abroad = txn("card", "CARD_SPEND", "2025-06-10", "60", "GREEN HOTEL LONDON", { currency: "USD" });
    const cafe = txn("card", "CARD_SPEND", "2025-05-03", "600", "BLUE CAFE MUMBAI");
    const friend = txn("bank", "WITHDRAWAL", "2025-07-01", "700", "UPI-R SHARMA-9000000001@YBL-ABCD0000001-000000000001-UPI");
    const transactions = [...pay(), flight, second, refund, abroad, cafe, friend, txn("bank", "DEPOSIT", "2025-06-12", "9000", PAYER), txn("bank", "FEE", "2025-05-08", "18", "SMS CHARGES")];
    const plain = read(transactions, {}).s;
    const airline = plain.parties.get(itemOf(plain, flight).party)!;
    const { cf, s } = read(transactions, {
      ...Object.fromEntries(airline.keys.map((k) => [k, "all" as const])),
      [itemOf(plain, second).rowKey!]: "no",
      [itemOf(plain, abroad).rowKey!]: "yes",
    });
    for (const [from, to] of [ALL, ["2025-05-01", "2025-05-31"], ["2025-06-01", "2025-06-30"], ["2025-07-01", "2025-07-31"], ["2025-04-01", "2026-03-31"]] as const) {
      const split = claimSplit(s.items, from, to);
      expect(split.own.plus(split.claim).minus(split.back).toFixed(2)).toBe(cashFlowTotals(cf.entries, from, to).spending.toFixed(2));
      expect(spendTotal(ownItems(s.items), from, to).toFixed(2)).toBe(split.own.toFixed(2));
    }
    // the refund of a marked payee's row comes off what is to be reimbursed, in its own month; the row said to be the owner's own stays theirs
    expect(byMonth(s.items, ...ALL).map((m) => [m.month, m.claim.toFixed()])).toEqual([["2025-05", "9000"], ["2025-06", "800"], ["2025-07", "0"]]);
    expect(fixed(claimSplit(s.items, "2025-06-01", "2025-06-30"))).toEqual({ own: "0", claim: "800", back: "9000" });
    // a row dated after the day asked about is not owed yet
    expect([stillOwed(s.items, "2025-05-31").toFixed(), stillOwed(s.items, "2025-06-09").toFixed(), stillOwed(s.items, "2025-06-30").toFixed()]).toEqual(["9000", "5000", "800"]);
  });

  it("a brand's payee is marked under the brand, and a row of it under its own line", () => {
    const card = txn("card", "CARD_SPEND", "2025-05-01", "900", "Razorpay*Swiggy Bangalore");
    const upi = txn("bank", "WITHDRAWAL", "2025-05-02", "300", "UPI-SWIGGY-SWIGGYUPI@SOMEBANK-ABCD0000001-000000000001-ORDER");
    const plain = read([card, upi], {}).s;
    const party = plain.parties.get(itemOf(plain, card).party)!;
    const all = read([card, upi], Object.fromEntries(party.keys.map((k) => [k, "all" as const]))).s;
    expect(all.items.map((i) => i.claim)).toEqual([true, true]);
    const one = read([card, upi], { [itemOf(plain, upi).rowKey!]: "yes" }).s;
    expect(one.items.filter((i) => i.claim).map((i) => i.txnId)).toEqual([upi.id]);
  });

  it("the marks hold when the saved setup is loaded into an empty database, a word taken back included", async () => {
    const { db } = await testDb();
    const row = { date: "2025-05-02", amount: "9000.00" };
    await perform(db, "spending.claim", { payee: "AN AIRLINE", keys: ["ANAIR", "ANAIRLINE"], claim: true });
    await perform(db, "spending.claim", { payee: "AN AIRLINE", keys: ["ANAIRLINE|2025-05-20|4000.00"], claim: false, row: { date: "2025-05-20", amount: "4000.00" } });
    await perform(db, "spending.claim", { payee: "BLUE CAFE", keys: ["BLUECAFE|2025-05-02|9000.00"], claim: true, row });
    await perform(db, "spending.claim", { payee: "BLUE CAFE", keys: ["BLUECAFE|2025-05-02|9000.00"], claim: null, row });
    await perform(db, "spending.claim", { payee: "GREEN HOTEL", keys: ["GREENHOTEL"], claim: true });
    await perform(db, "spending.claim", { payee: "GREEN HOTEL", keys: ["GREENHOTEL"], claim: false });
    const before = await claimMarks(db);
    expect(before).toEqual({ ANAIR: "all", ANAIRLINE: "all", "ANAIRLINE|2025-05-20|4000.00": "no" });
    const setup = await serialiseSetup(db);
    const after = await testDb();
    await withLedgerLock(after.db, () => loadSetup(after.db, parseSetup(setup)));
    expect(await claimMarks(after.db)).toEqual(before);
  });
});

describe("what pays a marked spend back", () => {
  // A credit counts as a reimbursement once Cash flow knows it is one (its payer pays back, or the one credit is said to be a
  // reimbursement). Until then it is ordinary money back from whoever sent it, and what was marked is still owed.
  it("a credit Cash flow does not know as a reimbursement leaves the marked spend owed; the payer set to pay back settles it", () => {
    const flight = txn("card", "CARD_SPEND", "2025-05-02", "9000", "AN AIRLINE DELHI");
    const cafe = txn("card", "CARD_SPEND", "2025-05-03", "600", "BLUE CAFE MUMBAI");
    const transactions = [...pay(), flight, cafe, txn("bank", "DEPOSIT", "2025-06-12", "9000", PAYER)];
    const plain = read(transactions, {}, {}).s;
    const claims = { [itemOf(plain, flight).rowKey!]: "yes" as const };
    const unknown = read(transactions, claims, {}).s;
    expect(stillOwed(unknown.items, "2025-12-31").toFixed()).toBe("9000");
    const known = read(transactions, claims).s;
    expect(spendTotal(ownItems(known.items), ...ALL).toFixed()).toBe("600");
    expect(stillOwed(known.items, "2025-12-31").toFixed()).toBe("0");
  });

  // Amounts are kept without a sign, so the direction is part of a row's key.
  it("a purchase said to be reimbursed does not mark a credit from the same payee on the same day for the same amount", () => {
    const paid = txn("bank", "WITHDRAWAL", "2025-05-06", "2000", "UPI-R SHARMA-9000000001@YBL-ABCD0000001-000000000001-UPI");
    const got = txn("bank", "DEPOSIT", "2025-05-06", "2000", "UPI-R SHARMA-9000000001@YBL-ABCD0000001-000000000002-UPI");
    const plain = read([paid, got], {}).s;
    expect(itemOf(plain, paid).rowKey).not.toBe(itemOf(plain, got).rowKey);
    const { s } = read([paid, got], { [itemOf(plain, paid).rowKey!]: "yes" });
    expect(fixed(claimSplit(s.items, ...ALL))).toEqual({ own: "-2000", claim: "2000", back: "0" });
  });
});
