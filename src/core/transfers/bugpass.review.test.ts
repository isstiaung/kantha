// Adversarial review: transfers. Synthetic data only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { commitImport } from "@/core/importers/commit";
import { hashRows } from "@/core/importers/hash";
import type { CanonicalRow } from "@/core/importers/types";
import { autoConfirm, listTransferLinks, mirrorAll, mirrorTransfer, suggestMirrors, suggestTransfers } from "./index";
import { buildPositions } from "@/core/engine/positions";

type Db = Awaited<ReturnType<typeof testDb>>["db"];
const mk = (db: Db, accountId: string, type: repo.TransactionInput["type"], tradeDate: string, amount: string, narration: string) =>
  repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration });

describe("last-4 hint (accountLast4) is matched as a bare substring", () => {
  it("a UPI payment to a friend whose 12-digit reference merely contains the card's last four is not auto-linked to the card's payment", async () => {
    const { db, close } = await testDb();
    const hdfc = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const card = await repo.createAccount(db, { name: "Card 5678", institution: "Amex", type: "credit_card", currency: "INR", country: "IN" });
    // the card bill was paid from a bank whose statement is not imported; same day, same amount, the user paid a friend
    const friend = await mk(db, hdfc.id, "WITHDRAWAL", "2025-03-10", "12000", "UPI-A N OTHER-anoth@okicici-ICIC0001234-456780012345-dinner");
    await mk(db, card.id, "CARD_PAYMENT", "2025-03-10", "12000", "PAYMENT RECEIVED - THANK YOU");
    const [s] = await suggestTransfers(db);
    expect(s!.from.id).toBe(friend.id);
    // "5678" sits inside the RRN 456780012345: no word boundary, still a +0.6 hint
    expect((await autoConfirm(db)).linked).toEqual([]);
    close();
  });
});

describe("a created counterpart replaced by the statement's own row", () => {
  async function importRows(db: Db, accountId: string, rows: CanonicalRow[]) {
    const hashes = await hashRows("zerodha_ledger", accountId, rows);
    return commitImport(db, { source: "zerodha_ledger", accountId, currency: "INR", filename: "ledger.csv", sha256: "l1", storedPath: null, params: {}, fresh: rows.map((row, i) => ({ row, hash: hashes[i]! })), checkpoint: null });
  }
  const row = (tradeDate: string, i: number): CanonicalRow => ({ tradeDate, type: "DEPOSIT", amount: D(50000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "Funds added", rowIndex: i, raw: {} });

  it("goes to the row on the mirror's own day, not to whichever equal row the file lists first", async () => {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const leg = await mk(db, bank.id, "WITHDRAWAL", "2024-01-05", "50000", "NEFT-HDFCN1234-ZERODHA BROKING LTD-FUNDS");
    await mirrorTransfer(db, leg.id, broker.id, { madeBy: "app" });
    // the broker's ledger, newest first: a second 50,000 top-up a week later (from another bank) is listed before the 5th
    await importRows(db, broker.id, [row("2024-01-12", 0), row("2024-01-05", 1)]);
    const links = await listTransferLinks(db);
    const link = links.find((l) => l.out.id === leg.id)!;
    expect(link.in.tradeDate).toBe("2024-01-05");
    close();
  });
});

describe("a bill paid to a bank's credit card is not a transfer into that bank's savings account", () => {
  it("'HDFC CREDIT CARD' from Axis, with no card account in the app, offers no counterpart in the HDFC savings account", async () => {
    const { db, close } = await testDb();
    const axis = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    await mk(db, axis.id, "WITHDRAWAL", "2024-04-05", "60000", "BIL/ONL/000123456789/HDFC CREDIT CARD/CCPAY");
    // "Create all" would put 60,000 into the HDFC savings account, money that never arrived there
    expect(await suggestMirrors(db)).toEqual([]);
    close();
  });
});

describe("Coin fund purchases paid through the fund rails, then the broker's trading ledger imported", () => {
  it("the ledger never shows rail money, so it does not disprove the created deposit that pays for the fund BUY", async () => {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const fund = await repo.createInstrument(db, { kind: "mf", name: "Sample Flexi Cap Fund Direct Growth", symbol: "SAMPLEFLEXI", currency: "INR", assetClass: "equity", geography: "india" });
    await mk(db, bank.id, "WITHDRAWAL", "2023-07-05", "10000", "ACH D- BSE STAR MF-ICCL-123456");
    expect(await mirrorAll(db)).toBe(1);
    await repo.createTransaction(db, { accountId: broker.id, instrumentId: fund.id, type: "BUY", tradeDate: "2023-07-06", quantity: D(100), price: D(100), amount: D(10000), fees: ZERO, taxes: ZERO, currency: "INR" });
    // the FY2023-24 funds statement (trading ledger): charges only, nothing of the rail money
    const rows: CanonicalRow[] = [{ tradeDate: "2023-08-01", type: "FEE", amount: D("15.93"), fees: ZERO, taxes: ZERO, currency: "INR", narration: "DP charges", rowIndex: 0, raw: {} }];
    const hashes = await hashRows("zerodha_ledger", broker.id, rows);
    await commitImport(db, { source: "zerodha_ledger", accountId: broker.id, currency: "INR", filename: "ledger.xlsx", sha256: "fy24", storedPath: null, params: { period: { from: "2023-04-01", to: "2024-03-31" } }, fresh: rows.map((row, i) => ({ row, hash: hashes[i]! })), checkpoint: null });
    // the fund BUY still has the money that paid for it: broker cash is the fee only, not -10,000
    const cash = buildPositions(await repo.allTransactions(db)).find((p) => p.accountId === broker.id && p.instrumentId === null)?.quantity.toFixed();
    expect(cash).toBe("-15.93");
    close();
  });
});

describe("a bank debit to a bond platform whose buys arrive in kind", () => {
  it("is not given a created cash deposit in the platform account on top of the bond", async () => {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const stable = await repo.createAccount(db, { name: "Bonds", institution: "SampleWealth", type: "bond_platform", currency: "INR", country: "IN" });
    const bond = await repo.createInstrument(db, { kind: "bond", name: "Sample NCD", symbol: "1050SMPL27", currency: "INR", assetClass: "debt", geography: "india" });
    await mk(db, bank.id, "WITHDRAWAL", "2023-11-21", "50000", "UPI/P2M/512345678901/SAMPLEWEALTH/HDFC BANK");
    // the platform's report (not a cash statement): the bond arriving in kind, no cash leg
    const rows: CanonicalRow[] = [{ tradeDate: "2023-11-21", type: "DEPOSIT", amount: D(50000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "Bond received", rowIndex: 0, raw: {}, quantity: D(50), price: D(1000), instrumentRef: { symbol: bond.symbol! } }];
    const hashes = await hashRows("stable_bonds_report", stable.id, rows);
    await commitImport(db, { source: "stable_bonds_report", accountId: stable.id, currency: "INR", filename: "stable.pdf", sha256: "st", storedPath: null, params: {}, fresh: rows.map((row, i) => ({ row, hash: hashes[i]! })), checkpoint: null });
    // (the generic commit does not resolve the symbol here: put the bond on the row as the Stable parser's mapping does)
    for (const t of await repo.allTransactions(db)) if (t.accountId === stable.id) await repo.updateTransaction(db, t.id, { instrumentId: bond.id, quantity: D(50), price: D(1000) });
    const m = await suggestMirrors(db);
    expect(m.map((x) => x.toAccount.name)).toEqual([]);
    close();
  });
});
