import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { buildPositionBook, cashKey } from "@/core/engine/positions";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { balanceCashlessAccounts } from "./cashless";
import { confirmTransfer, doubtfulTransferLinks, keepTransferLink } from "@/core/transfers";
import { deleteImport } from "@/core/importers/commit";
import { transferLinks } from "@/core/db/schema";

describe("an account that holds things, not money, keeps no cash", () => {
  it("gold coins bought into a locker: the money arrives from outside, the cash stays at zero, the cost and date stay with the gold", async () => {
    const { db, close } = await testDb();
    const locker = await repo.createAccount(db, { name: "Physical Gold", institution: "Bank Locker", type: "physical", currency: "INR", country: "IN" });
    const gold = await repo.createInstrument(db, { kind: "gold_physical", name: "Coins and Bars", currency: "INR", assetClass: "gold", geography: "india", identifiers: { gold: "24k" } });
    const buy = (date: string, grams: number, price: number) => repo.createTransaction(db, { accountId: locker.id, instrumentId: gold.id, type: "BUY", tradeDate: date, quantity: D(grams), price: D(price), amount: D(grams * price), fees: ZERO, taxes: ZERO, currency: "INR" });
    const b1 = await buy("2021-03-10", 20, 4500);
    await buy("2021-09-15", 12, 4800);
    expect(await balanceCashlessAccounts(db)).toBe(2);
    const book = () => repo.allTransactions(db).then((t) => buildPositionBook(t));
    expect((await book()).get(cashKey(locker.id, "INR"))!.quantity.toFixed(2)).toBe("0.00");
    const pos = (await book()).get(`${locker.id}|${gold.id}`)!;
    expect([pos.quantity.toFixed(), pos.costNative.toFixed(2), pos.lots[0]!.date]).toEqual(["32", "147600.00", "2021-03-10"]);
    // idempotent; an edit to the purchase moves its companion; a sale realises its gain and the proceeds leave
    expect(await balanceCashlessAccounts(db)).toBe(0);
    await repo.updateTransaction(db, b1.id, { amount: D(91000) });
    expect(await balanceCashlessAccounts(db)).toBe(1);
    await repo.createTransaction(db, { accountId: locker.id, instrumentId: gold.id, type: "SELL", tradeDate: "2026-10-01", quantity: D(10), price: D(12000), amount: D(120000), fees: ZERO, taxes: ZERO, currency: "INR" });
    await balanceCashlessAccounts(db);
    const after = await book();
    expect(after.get(cashKey(locker.id, "INR"))!.quantity.toFixed(2)).toBe("0.00");
    expect(after.get(`${locker.id}|${gold.id}`)!.realizedNative.gt(0)).toBe(true);
    // a deleted purchase takes its companion with it
    await repo.deleteTransaction(db, b1.id);
    await balanceCashlessAccounts(db);
    expect((await book()).get(cashKey(locker.id, "INR"))!.quantity.toFixed(2)).toBe("0.00");
    close();
  });

  it("leaves banks and brokers alone", async () => {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    await repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: "2024-01-01", quantity: null, price: null, amount: D(100), fees: ZERO, taxes: ZERO, currency: "INR" });
    expect(await balanceCashlessAccounts(db)).toBe(0);
    close();
  });

  it("a companion paired with the bank's payment keeps its link; while the two carry different money it is listed as doubtful", async () => {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const locker = await repo.createAccount(db, { name: "Physical Gold", institution: "Bank Locker", type: "physical", currency: "INR", country: "IN" });
    const gold = await repo.createInstrument(db, { kind: "gold_physical", name: "Coins", currency: "INR", assetClass: "gold", geography: "india", identifiers: { gold: "24k" } });
    const b = await repo.createTransaction(db, { accountId: locker.id, instrumentId: gold.id, type: "BUY", tradeDate: "2024-11-20", quantity: D(10), price: D(10000), amount: D(100000), fees: ZERO, taxes: ZERO, currency: "INR" });
    const paid = await repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: "2024-11-19", quantity: null, price: null, amount: D(100000), fees: ZERO, taxes: ZERO, currency: "INR" });
    await balanceCashlessAccounts(db);
    const companion = (await repo.allTransactions(db)).find((t) => (t.raw as Record<string, unknown> | null)?.cashless === b.id)!;
    await confirmTransfer(db, { fromTxnId: paid.id, toTxnId: companion.id, madeBy: "you", reviewed: true });
    const links = () => db.select().from(transferLinks);
    const doubtful = async () => (await doubtfulTransferLinks(db)).map((d) => d.reasons.join(" "));
    // equal money: the link is not second-guessed
    expect(await doubtful()).toEqual([]);
    // the purchase is corrected to 98,000: the bank paid 1,00,000; the link stays and is listed with the difference
    await repo.updateTransaction(db, b.id, { amount: D(98000), price: D(9800) });
    await balanceCashlessAccounts(db);
    expect(await links()).toHaveLength(1);
    expect(await doubtful()).toEqual(["₹1,00,000 left and ₹98,000 arrived: while they stay linked, the ₹2,000 between them counts as neither spending nor income"]);
    // the user looks and keeps it (making charges paid with it, say): not listed again
    await keepTransferLink(db, (await links())[0]!.id);
    expect(await doubtful()).toEqual([]);
    // a date-only correction leaves the kept link alone
    await repo.updateTransaction(db, b.id, { tradeDate: "2024-11-21" });
    await balanceCashlessAccounts(db);
    expect(await doubtful()).toEqual([]);
    // the amount changes again: the earlier Keep no longer covers it
    await repo.updateTransaction(db, b.id, { amount: D(97000), price: D(9700) });
    await balanceCashlessAccounts(db);
    expect(await links()).toHaveLength(1);
    expect((await doubtful())[0]).toMatch(/the ₹3,000 between them/);
    // the purchase becomes a sale: the locker's row now moves money the other way; still the user's call
    await repo.updateTransaction(db, b.id, { type: "SELL" });
    await balanceCashlessAccounts(db);
    expect((await doubtful())[0]).toMatch(/^The locker's row now moves money the other way/);
    // and that link cannot be kept: both rows now move money out
    const [flipped] = await doubtfulTransferLinks(db);
    expect(flipped!.keepable).toBe(false);
    await expect(keepTransferLink(db, flipped!.link.id)).rejects.toThrow(/cannot be kept/);
    close();
  });

  it("deleting the import that held a physical account's purchases takes their companions at once", async () => {
    const { db, close } = await testDb();
    const locker = await repo.createAccount(db, { name: "Physical Gold", institution: "Bank Locker", type: "physical", currency: "INR", country: "IN" });
    const gold = await repo.createInstrument(db, { kind: "gold_physical", name: "Coins", currency: "INR", assetClass: "gold", geography: "india", identifiers: { gold: "24k" } });
    const batch = await repo.createImportBatch(db, { source: "generic_csv", accountId: locker.id, filename: "gold.csv", sha256: "x", storedPath: null, rowCount: 1, params: {} });
    await repo.createTransaction(db, { accountId: locker.id, instrumentId: gold.id, type: "BUY", tradeDate: "2024-11-20", quantity: D(10), price: D(10000), amount: D(100000), fees: ZERO, taxes: ZERO, currency: "INR", importBatchId: batch.id });
    await balanceCashlessAccounts(db);
    expect(await repo.allTransactions(db)).toHaveLength(2);
    await deleteImport(db, batch.id);
    const left = await repo.allTransactions(db);
    expect(left).toHaveLength(0);
    close();
  });
});

describe("a platform's purchase the account's own money covers is paid from it", () => {
  const setup = async () => {
    const t = await testDb();
    const bank = await repo.createAccount(t.db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    const platform = await repo.createAccount(t.db, { name: "FD", institution: "Sample Deposits", type: "fd_platform", currency: "INR", country: "IN" });
    const fd = (name: string) => repo.createInstrument(t.db, { kind: "fd", name, currency: "INR", assetClass: "debt", geography: "india", identifiers: {} });
    const row = (accountId: string, type: "DEPOSIT" | "WITHDRAWAL" | "BUY" | "SELL", date: string, amount: number, instrumentId: string | null = null, raw: Record<string, unknown> = {}) =>
      repo.createTransaction(t.db, { accountId, instrumentId, type, tradeDate: date, quantity: instrumentId ? D(1) : null, price: instrumentId ? D(amount) : null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration: type, raw });
    const cash = async () => buildPositionBook(await repo.allTransactions(t.db)).get(cashKey(platform.id, "INR"))?.quantity.toFixed(2) ?? "0.00";
    const companions = async () => (await repo.allTransactions(t.db)).filter((x) => (x.raw as Record<string, unknown> | null)?.cashless).map((x) => [x.type, x.tradeDate, x.amount.toFixed()]);
    return { ...t, bank, platform, fd, row, cash, companions };
  };

  it("the bank's payment already arrived as the other side of its row: the deposit entered by hand is bought with it, nothing arrives twice", async () => {
    const { db, close, bank, platform, fd, row, cash, companions } = await setup();
    const out = await row(bank.id, "WITHDRAWAL", "2025-02-09", 60000);
    await row(platform.id, "DEPOSIT", "2025-02-09", 60000, null, { mirrorOf: out.id });
    await row(platform.id, "BUY", "2025-02-10", 60000, (await fd("Deposit 1")).id);
    expect(await balanceCashlessAccounts(db)).toBe(0);
    expect(await companions()).toEqual([]);
    expect(await cash()).toBe("0.00");
    await close();
  });

  it("two payments, three purchases: the two the money covers are paid from it in date order, the third from outside", async () => {
    const { db, close, platform, fd, row, cash, companions } = await setup();
    await row(platform.id, "DEPOSIT", "2025-01-15", 60000);
    await row(platform.id, "DEPOSIT", "2025-01-20", 80000);
    await row(platform.id, "BUY", "2025-01-15", 60000, (await fd("A")).id);
    await row(platform.id, "BUY", "2025-01-20", 80000, (await fd("B")).id);
    await row(platform.id, "BUY", "2025-03-01", 50000, (await fd("C")).id);
    expect(await balanceCashlessAccounts(db)).toBe(1);
    expect(await companions()).toEqual([["DEPOSIT", "2025-03-01", "50000"]]);
    expect(await cash()).toBe("0.00");
    expect(await balanceCashlessAccounts(db)).toBe(0);
    await close();
  });

  it("money that arrives after the purchase does not pay for it; a companion made before the money was known goes once it is", async () => {
    const { db, close, platform, fd, row, cash, companions } = await setup();
    await row(platform.id, "BUY", "2025-02-10", 60000, (await fd("A")).id);
    await row(platform.id, "DEPOSIT", "2025-02-12", 60000);
    await balanceCashlessAccounts(db);
    expect(await companions()).toEqual([["DEPOSIT", "2025-02-10", "60000"]]);
    // the payment turns out to have been made the day before the purchase
    const late = (await repo.allTransactions(db)).find((x) => x.type === "DEPOSIT" && x.tradeDate === "2025-02-12")!;
    await repo.updateTransaction(db, late.id, { tradeDate: "2025-02-09" });
    expect(await balanceCashlessAccounts(db)).toBe(1);
    expect(await companions()).toEqual([]);
    expect(await cash()).toBe("0.00");
    await close();
  });

  it("a companion paired with the bank's payment is that purchase's money and stays, whatever else the account holds", async () => {
    const { db, close, bank, platform, fd, row, cash, companions } = await setup();
    const out = await row(bank.id, "WITHDRAWAL", "2025-02-10", 60000);
    await row(platform.id, "BUY", "2025-02-10", 60000, (await fd("A")).id);
    await balanceCashlessAccounts(db);
    const companion = (await repo.allTransactions(db)).find((x) => (x.raw as Record<string, unknown> | null)?.cashless)!;
    await confirmTransfer(db, { fromTxnId: out.id, toTxnId: companion.id, madeBy: "you", reviewed: true });
    await row(platform.id, "DEPOSIT", "2025-02-01", 60000);
    expect(await balanceCashlessAccounts(db)).toBe(0);
    expect(await companions()).toEqual([["DEPOSIT", "2025-02-10", "60000"]]);
    expect(await cash()).toBe("60000.00");
    await close();
  });

  it("a sale's proceeds leave as before and do not pay for a later purchase; a locker's purchase is always paid from outside", async () => {
    const { db, close, platform, fd, row, cash, companions } = await setup();
    const a = await fd("A");
    await row(platform.id, "DEPOSIT", "2025-01-15", 60000);
    await row(platform.id, "BUY", "2025-01-15", 60000, a.id);
    await row(platform.id, "SELL", "2025-06-01", 61000, a.id);
    await row(platform.id, "BUY", "2025-06-02", 61000, (await fd("B")).id);
    await balanceCashlessAccounts(db);
    expect(await companions()).toEqual([["WITHDRAWAL", "2025-06-01", "61000"], ["DEPOSIT", "2025-06-02", "61000"]]);
    expect(await cash()).toBe("0.00");
    const locker = await repo.createAccount(db, { name: "Gold", institution: "Locker", type: "physical", currency: "INR", country: "IN" });
    const gold = await repo.createInstrument(db, { kind: "gold_physical", name: "Coins", currency: "INR", assetClass: "gold", geography: "india", identifiers: { gold: "24k" } });
    await repo.createTransaction(db, { accountId: locker.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2025-01-01", quantity: null, price: null, amount: D(1000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "a stray deposit", raw: {} });
    await repo.createTransaction(db, { accountId: locker.id, instrumentId: gold.id, type: "BUY", tradeDate: "2025-01-02", quantity: D(1), price: D(1000), amount: D(1000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "coin", raw: {} });
    expect(await balanceCashlessAccounts(db)).toBe(1);
    await close();
  });
});
