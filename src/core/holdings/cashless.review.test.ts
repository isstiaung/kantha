// Review: a companion's transfer link the user made by hand.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { confirmTransfer, listTransferLinks } from "@/core/transfers";
import { balanceCashlessAccounts } from "./cashless";

describe("a companion linked by hand to a bank payment of a different amount", () => {
  it("keeps the user's link when only the purchase's date is corrected", async () => {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const locker = await repo.createAccount(db, { name: "Locker", institution: "Home", type: "physical", currency: "INR", country: "IN" });
    const coin = await repo.createInstrument(db, { name: "Gold coin 10g", symbol: null, isin: null, kind: "gold_physical", currency: "INR", assetClass: "gold", geography: "india" });
    const buy = await repo.createTransaction(db, { accountId: locker.id, instrumentId: coin.id, type: "BUY", tradeDate: "2025-03-10", quantity: D(10), price: D(8800), amount: D(88000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "10 g coin" });
    await balanceCashlessAccounts(db, locker.id);
    const companion = (await repo.listTransactions(db, { accountId: locker.id })).rows.find((t) => t.type === "DEPOSIT")!;
    // the bank paid 88,640 (with 3% GST on making charges); the user links the two by hand on the Transfers page
    const pay = await repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: "2025-03-10", quantity: null, price: null, amount: D(88640), fees: ZERO, taxes: ZERO, currency: "INR", narration: "POS 4xxx JEWELLER" });
    await confirmTransfer(db, { fromTxnId: pay.id, toTxnId: companion.id, madeBy: "you" });
    // a typo fixed later: the purchase was on the 11th
    await repo.updateTransaction(db, buy.id, { tradeDate: "2025-03-11" });
    await balanceCashlessAccounts(db, locker.id);
    expect((await listTransferLinks(db)).length).toBe(1);
    close();
  });
});
