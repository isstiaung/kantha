// Bond and FD platforms settle their trades outside: a sale's proceeds go to the bank. Synthetic data only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { buildPositionBook, cashKey } from "@/core/engine/positions";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { suggestTransfers } from "@/core/transfers";
import { balanceCashlessAccounts } from "./cashless";

describe("bond and FD platforms: a sale's proceeds leave for the bank", () => {
  it("a SELL gets its WITHDRAWAL, which pairs with the bank's credit; in-kind arrivals and charges get nothing", async () => {
    const { db, close } = await testDb();
    const platform = await repo.createAccount(db, { name: "Bonds", institution: "Acorn Wealth", type: "bond_platform", currency: "INR", country: "IN" });
    const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    const bond = await repo.createInstrument(db, { kind: "bond", name: "Sample Finserv Limited", symbol: "INE000T07012", isin: "INE000T07012", currency: "INR", assetClass: "debt", geography: "india" });
    const other = await repo.createInstrument(db, { kind: "bond", name: "Sample Capital", symbol: "INE000U07013", isin: "INE000U07013", currency: "INR", assetClass: "debt", geography: "india" });
    const row = (accountId: string, type: "DEPOSIT" | "OPENING_BALANCE" | "SELL" | "FEE", date: string, amount: string, extra: Partial<repo.TransactionInput> = {}) =>
      repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", ...extra });
    // the bonds arrive in kind (bought there, or held when its report starts): no money moves here
    await row(platform.id, "DEPOSIT", "2023-07-19", "89100", { instrumentId: bond.id, quantity: D(9), price: D("9900") });
    await row(platform.id, "OPENING_BALANCE", "2023-05-09", "60000", { instrumentId: other.id, quantity: D(6), price: D("10000") });
    expect(await balanceCashlessAccounts(db)).toBe(0);
    // a sale, and the bank's credit of its proceeds
    await row(platform.id, "SELL", "2024-06-18", "40200", { instrumentId: bond.id, quantity: D(4), price: D(10050) });
    const credit = await row(bank.id, "DEPOSIT", "2024-06-19", "40200", { narration: "NEFT CR-SAMPLE-ACORN WEALTH PAYOUT" });
    expect(await balanceCashlessAccounts(db)).toBe(1);
    const txns = await repo.allTransactions(db);
    const companions = txns.filter((t) => (t.raw as Record<string, unknown> | null)?.cashless !== undefined);
    expect(companions.map((t) => [t.accountId === platform.id, t.type, t.amount.toFixed(), t.tradeDate])).toEqual([[true, "WITHDRAWAL", "40200", "2024-06-18"]]);
    const book = buildPositionBook(txns);
    expect(book.get(cashKey(platform.id, "INR"))!.quantity.toFixed(2)).toBe("0.00");
    const pos = book.get(`${platform.id}|${bond.id}`)!;
    expect(pos.quantity.toFixed()).toBe("5");
    // the sale realises its gain on the units' cost
    expect(pos.realizedNative.toFixed(2)).toBe(D(40200).minus(D("89100").times(4).div(9)).toFixed(2));
    // the companion pairs with the bank's credit
    const pairs = await suggestTransfers(db);
    expect(pairs.some((s) => s.from.id === companions[0]!.id && s.to.id === credit.id)).toBe(true);
    // a platform's own charge is left alone (only an account with no money at all has its charges paid from outside)
    await row(platform.id, "FEE", "2024-07-02", "100");
    expect(await balanceCashlessAccounts(db)).toBe(0);
    close();
  });

  it("an FD platform's sale is settled outside too", async () => {
    const { db, close } = await testDb();
    const fds = await repo.createAccount(db, { name: "FDs", institution: "Acorn Wealth", type: "fd_platform", currency: "INR", country: "IN" });
    const fd = await repo.createInstrument(db, { kind: "fd", name: "Sample Bank FD", symbol: "FD-SAMPLE", currency: "INR", assetClass: "debt", geography: "india" });
    await repo.createTransaction(db, { accountId: fds.id, instrumentId: fd.id, type: "OPENING_BALANCE", tradeDate: "2025-01-01", quantity: D(1), price: D(100000), amount: D(100000), fees: ZERO, taxes: ZERO, currency: "INR" });
    await repo.createTransaction(db, { accountId: fds.id, instrumentId: fd.id, type: "SELL", tradeDate: "2025-06-01", quantity: D(1), price: D(103000), amount: D(103000), fees: ZERO, taxes: ZERO, currency: "INR" });
    expect(await balanceCashlessAccounts(db)).toBe(1);
    expect(buildPositionBook(await repo.allTransactions(db)).get(cashKey(fds.id, "INR"))!.quantity.toFixed(2)).toBe("0.00");
    close();
  });
});
