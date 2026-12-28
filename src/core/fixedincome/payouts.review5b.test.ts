// Review 5b: a trusted sender, one sender paying two deposits on the same day. Once tax is deducted from both, each
// deposit must keep its own credit (the smaller deposit the smaller credit). Synthetic rows only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { createFixedIncomeHolding } from "./book";
import { attributeInterestPaidToBank } from "./payouts";
import type { FixedIncomeTerms } from "./terms";

const monthly = (principal: number): FixedIncomeTerms => ({ kind: "fd", principal: D(principal), rate: D("8.8"), startDate: "2017-01-05", maturityDate: "2019-11-24", compounding: "quarterly", payout: "monthly", issuer: "Zenith Small Finance Bank", platform: "Orchid Deposits" });
const NAMED = "NEFT/SMPLN0001/A B Sample Holder/ZENITH SMALL FINANCE /";

describe("review 5b: one named sender, two deposits paid the same day, tax deducted from both", () => {
  it("each deposit keeps its own credit after the tax starts: 748 becomes 673.20 for the first, 781 becomes 702.90 for the second", async () => {
    const { db, close } = await testDb();
    const platform = await repo.createAccount(db, { name: "FD", institution: "Orchid Deposits", type: "fd_platform", currency: "INR", country: "IN" });
    const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    // 1,02,000 at 8.8% pays 748.00 a month; 1,06,500 pays 781.00
    const a = await createFixedIncomeHolding(db, { accountId: platform.id, name: "Deposit A", terms: monthly(102000), booking: "opening_balance" });
    const b = await createFixedIncomeHolding(db, { accountId: platform.id, name: "Deposit B", terms: monthly(106500), booking: "opening_balance" });
    const row = (date: string, amount: string) => repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "DEPOSIT", tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration: NAMED, sourceRowHash: `${date}-${amount}` });
    for (const date of ["2017-02-12", "2017-03-12", "2017-04-12"]) for (const amount of ["748", "781"]) await row(date, amount);
    // from May a tenth is deducted at source from both
    for (const date of ["2017-05-12", "2017-06-12"]) for (const amount of ["673.20", "702.90"]) await row(date, amount);
    await attributeInterestPaidToBank(db);
    const names = new Map([[a.instrument.id, "A"], [b.instrument.id, "B"]]);
    const got = (await repo.allTransactions(db)).filter((t) => t.accountId === bank.id && t.tradeDate >= "2017-05-01").map((t) => `${t.tradeDate} ${t.amount.toFixed(2)} ${t.instrumentId ? names.get(t.instrumentId) : "-"}`).sort();
    expect(got).toEqual(["2017-05-12 673.20 A", "2017-05-12 702.90 B", "2017-06-12 673.20 A", "2017-06-12 702.90 B"]);
    close();
  });
});
