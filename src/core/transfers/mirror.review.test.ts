// One-sided transfers.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { buildPositions } from "@/core/engine/positions";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { commitImport } from "@/core/importers/commit";
import { hashRows } from "@/core/importers/hash";
import type { CanonicalRow } from "@/core/importers/types";
import { mirrorAll, mirrorTransfer, suggestMirrors } from "./index";

type Db = Awaited<ReturnType<typeof testDb>>["db"];
const cash = async (db: Db, accountId: string) => buildPositions(await repo.allTransactions(db)).find((p) => p.accountId === accountId && p.instrumentId === null)?.quantity.toFixed() ?? "0";
const mk = (db: Db, accountId: string, type: repo.TransactionInput["type"], tradeDate: string, amount: string, narration: string) =>
  repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration });

describe("one-sided transfers when both statements are on the ledger", () => {
  it("a transfer whose legs settle more than the matcher's window apart is not mirrored on both sides", async () => {
    const { db, close } = await testDb();
    const hdfc = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const axis = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    // both statements imported; a cheque / long-weekend NEFT lands five days later, outside the 3-day window
    await mk(db, hdfc.id, "WITHDRAWAL", "2024-01-05", "50000", "CHQ PAID-000123-SELF AXIS BANK");
    await mk(db, axis.id, "DEPOSIT", "2024-01-10", "50000", "CLG/CHQ 000123/HDFC BANK/SELF");
    const before = [await cash(db, hdfc.id), await cash(db, axis.id)];
    await mirrorAll(db); // "Create all" on the Transfers page
    // each statement already shows its own side: nothing should be created
    expect([await cash(db, hdfc.id), await cash(db, axis.id)]).toEqual(before);
    close();
  });
});

describe("a mirrored leg when the other account's statement arrives later", () => {
  it("importing the broker's own row for that transfer does not leave the money counted twice", async () => {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const leg = await mk(db, bank.id, "WITHDRAWAL", "2024-01-05", "50000", "IMPS-412345-ZERODHA BROKING LTD-FUND TRANSFER");
    expect((await suggestMirrors(db)).map((m) => m.leg.id)).toEqual([leg.id]);
    await mirrorTransfer(db, leg.id, broker.id, { madeBy: "app" });
    expect(await cash(db, broker.id)).toBe("50000");
    // months later the Zerodha ledger is imported after all, with its own row for the same funds
    const row: CanonicalRow = { tradeDate: "2024-01-05", type: "DEPOSIT", amount: D(50000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "Funds added using UPI", rowIndex: 0, raw: {} };
    const [hash] = await hashRows("zerodha_ledger", broker.id, [row]);
    await commitImport(db, { source: "zerodha_ledger", accountId: broker.id, currency: "INR", filename: "ledger.csv", sha256: "l", storedPath: null, params: {}, fresh: [{ row, hash: hash! }], checkpoint: null });
    expect(await cash(db, broker.id)).toBe("50000");
    close();
  });
});

describe("replacing a created counterpart with the statement's own row", () => {
  async function importRow(db: Db, accountId: string, row: CanonicalRow, source: string) {
    const [hash] = await hashRows(source, accountId, [row]);
    return commitImport(db, { source, accountId, currency: "INR", filename: `${source}.csv`, sha256: source, storedPath: null, params: {}, fresh: [{ row, hash: hash! }], checkpoint: null });
  }
  it("the broker's row a few days after the bank's (outside the 3-day window, inside the 14 days suggestMirrors uses) still replaces it", async () => {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const leg = await mk(db, bank.id, "WITHDRAWAL", "2024-01-05", "50000", "NEFT-HDFCN1234-ZERODHA BROKING LTD-FUNDS");
    await mirrorTransfer(db, leg.id, broker.id, { madeBy: "app" });
    await importRow(db, broker.id, { tradeDate: "2024-01-10", type: "DEPOSIT", amount: D(50000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "Funds added", rowIndex: 0, raw: {} }, "zerodha_ledger");
    expect(await cash(db, broker.id)).toBe("50000");
    close();
  });
  it("a card bill paid from the bank: the card statement's own payment row (CARD_PAYMENT) replaces the created one", async () => {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const card = await repo.createAccount(db, { name: "Amazon Pay", institution: "ICICI Bank", type: "credit_card", currency: "INR", country: "IN" });
    const leg = await mk(db, bank.id, "WITHDRAWAL", "2024-01-05", "12000", "BIL/ONL/ICICI CREDIT CARD PAYMENT");
    expect((await suggestMirrors(db)).map((m) => m.toAccount.id)).toEqual([card.id]);
    await mirrorTransfer(db, leg.id, card.id, { madeBy: "app" });
    await importRow(db, card.id, { tradeDate: "2024-01-05", type: "CARD_PAYMENT", amount: D(12000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "PAYMENT RECEIVED - THANK YOU", rowIndex: 0, raw: {} }, "generic");
    expect(await cash(db, card.id)).toBe("12000");
    close();
  });
});

describe("statement coverage counts only sources that list cash movements", () => {
  const row = (type: CanonicalRow["type"], date: string, amount: string, narration: string, extra: Partial<CanonicalRow> = {}): CanonicalRow => ({ tradeDate: date, type, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration, rowIndex: 0, raw: {}, ...extra });
  async function bankAndBroker() {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const legs = [row("WITHDRAWAL", "2024-05-02", "50000", "UPI-ZERODHA BROKING LTD-ZERODHA@HDFCBANK"), row("DEPOSIT", "2024-06-20", "12000", "ACH C- ZERODHA BROKING LTD-PAYOUT")];
    await commitImport(db, { source: "generic", accountId: bank.id, currency: "INR", filename: "bank.csv", sha256: "b", storedPath: null, params: {}, checkpoint: null, fresh: legs.map((r, i) => ({ row: r, hash: `bank-${i}` })) });
    return { db, close, bank, broker };
  }
  it("a tradebook's trades on the same days do not stop the deposits being created", async () => {
    const { db, close, broker } = await bankAndBroker();
    const trades = [row("BUY", "2024-05-03", "49800", "BUY 100 SAMPLE @ 498", { quantity: D(100), price: D(498), instrumentRef: { symbol: "SAMPLE" } }), row("SELL", "2024-06-18", "12100", "SELL 20 SAMPLE @ 605", { quantity: D(20), price: D(605), instrumentRef: { symbol: "SAMPLE" } })];
    await commitImport(db, { source: "zerodha_tradebook", accountId: broker.id, currency: "INR", filename: "tradebook.csv", sha256: "t", storedPath: null, params: {}, checkpoint: null, fresh: trades.map((r, i) => ({ row: r, hash: `tb-${i}` })) });
    // and a Tax P&L's year-end balance
    await commitImport(db, { source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: "taxpnl.xlsx", sha256: "p", storedPath: null, params: {}, checkpoint: { date: "2024-06-25", balance: D(10) }, fresh: [] });
    const s = await suggestMirrors(db);
    expect(s.map((x) => `${x.leg.type} ${x.leg.amount.toFixed()} → ${x.toAccount.name}`).sort()).toEqual(["DEPOSIT 12000 → Demat", "WITHDRAWAL 50000 → Demat"]);
    expect(await mirrorAll(db)).toBe(2);
    close();
  });
  it("the broker's own ledger on those days does stop them", async () => {
    const { db, close, broker } = await bankAndBroker();
    const ledger = [row("FEE", "2024-05-03", "15.93", "DP charges"), row("FEE", "2024-06-18", "88.5", "AMC")];
    await commitImport(db, { source: "zerodha_ledger", accountId: broker.id, currency: "INR", filename: "ledger.xlsx", sha256: "l", storedPath: null, params: {}, checkpoint: null, fresh: ledger.map((r, i) => ({ row: r, hash: `lg-${i}` })) });
    expect(await suggestMirrors(db)).toEqual([]);
    close();
  });
});

describe("a counterpart the account's own statement then disproves", () => {
  it("is removed with its link when the statement covering its date arrives without it; one the statement does show is replaced as before", async () => {
    const { dropMirrorsDisprovedByRows } = await import("./index");
    const { db, close } = await testDb();
    const axis = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    const federal = await repo.createAccount(db, { name: "Savings", institution: "Federal Bank", type: "bank", currency: "INR", country: "IN" });
    const row = (type: CanonicalRow["type"], date: string, amount: string, narration: string): CanonicalRow => ({ tradeDate: date, type, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration, rowIndex: 0, raw: {} });
    await commitImport(db, { source: "generic", accountId: axis.id, currency: "INR", filename: "axis.csv", sha256: "a", storedPath: null, params: {}, checkpoint: null, fresh: [
      { row: row("DEPOSIT", "2020-09-15", "2750", "NEFT/P123/SAMPLE HOUSING SOCIETY/FEDERAL BANK/"), hash: "ax-1" }, // paid by someone else
      { row: row("DEPOSIT", "2020-10-07", "5000", "NEFT/FDRL0001/SELF/FEDERAL BANK/"), hash: "ax-2" }, // between own accounts
    ] });
    expect(await mirrorAll(db)).toBe(2);
    // Federal Bank's own statement arrives: it shows the 5,000 going out, and nothing on 15 September
    const r = await commitImport(db, { source: "generic", accountId: federal.id, currency: "INR", filename: "federal.csv", sha256: "c", storedPath: null, params: {}, checkpoint: null, fresh: [
      { row: row("WITHDRAWAL", "2020-09-11", "120", "LOCKER RENT"), hash: "cn-1" },
      { row: row("WITHDRAWAL", "2020-10-07", "5000", "NEFT to self Axis"), hash: "cn-2" },
    ] });
    expect(r.mirrorsReplaced).toBe(1);
    expect(r.mirrorsDropped).toBe(1);
    const federalRows = (await repo.listTransactions(db, { accountId: federal.id }, { limit: 100, offset: 0 })).rows;
    expect(federalRows.filter((t) => (t.raw as Record<string, unknown> | null)?.mirrorOf)).toEqual([]);
    expect(federalRows.map((t) => `${t.tradeDate} ${t.type} ${t.amount.toFixed()}`).sort()).toEqual(["2020-09-11 WITHDRAWAL 120", "2020-10-07 WITHDRAWAL 5000"]);
    // the third party's credit is unlinked again; the self-transfer is linked to the real row
    const links = await db.select().from((await import("@/core/db/schema")).transferLinks);
    expect(links).toHaveLength(1);
    const axisRows = (await repo.listTransactions(db, { accountId: axis.id }, { limit: 100, offset: 0 })).rows;
    const third = axisRows.find((t) => /SAMPLE HOUSING/.test(t.narration ?? ""))!;
    expect(third.flowClass).toBeNull();
    // a tradebook (no cash movements) never disproves anything
    expect(await dropMirrorsDisprovedByRows(db, federal.id, [])).toBe(0);
    close();
  });
});

describe("a UPI merchant payment read by its merchant field", () => {
  it("an insurance premium to a bank's group company (ICICI Lombard) is not a transfer into the user's ICICI account", async () => {
    const { db, close } = await testDb();
    const axis = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    await repo.createAccount(db, { name: "Old savings", institution: "ICICI Bank", type: "bank", currency: "INR", country: "IN" }); // statements never imported
    await mk(db, axis.id, "WITHDRAWAL", "2024-05-02", "25000", "UPI/P2M/412345678901/ICICI LOMBARD GENERAL INSURANC/Premium/ICICI BANK LTD");
    expect(await suggestMirrors(db)).toEqual([]);
    close();
  });
});

describe("a deposit platform's payouts into the bank", () => {
  it("are never mirrored as withdrawals from the platform: the deposit's other side is created, the interest stays income", async () => {
    const { testDb } = await import("@/core/db/testing");
    const repo = await import("@/core/repo");
    const { D, ZERO } = await import("@/core/model/decimal");
    const { suggestMirrors } = await import("./index");
    const { db } = await testDb();
    const hdfc = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    await repo.createAccount(db, { name: "FD", institution: "Sample Finance", type: "fd_platform", currency: "INR", country: "IN" });
    const row = (type: "DEPOSIT" | "WITHDRAWAL", tradeDate: string, amount: string, narration: string) =>
      repo.createTransaction(db, { accountId: hdfc.id, instrumentId: null, type, tradeDate, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration, notes: null, importBatchId: null, raw: {} });
    await row("WITHDRAWAL", "2023-08-07", "80000", "NEFT DR-UTIB0000001-SAMPLE FINANCE LTD-NETBANK");
    await row("DEPOSIT", "2023-09-22", "573", "NEFT CR-UTIB0000001-SAMPLE FINANCE LTD.ERSTWHILE SAMPL");
    const m = await suggestMirrors(db);
    expect(m.map((s) => [s.leg.tradeDate, s.toAccount.institution])).toEqual([["2023-08-07", "Sample Finance"]]);
  });
  it("a refund of a payment to the platform is mirrored: the money came back out of its cash", async () => {
    const { testDb } = await import("@/core/db/testing");
    const repo = await import("@/core/repo");
    const { D, ZERO } = await import("@/core/model/decimal");
    const { suggestMirrors } = await import("./index");
    const { db } = await testDb();
    const hdfc = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    await repo.createAccount(db, { name: "Bonds", institution: "SampleWealth", type: "bond_platform", currency: "INR", country: "IN" });
    const row = (type: "DEPOSIT" | "WITHDRAWAL", tradeDate: string, amount: string, narration: string) =>
      repo.createTransaction(db, { accountId: hdfc.id, instrumentId: null, type, tradeDate, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration, notes: null, importBatchId: null, raw: {} });
    await row("WITHDRAWAL", "2024-10-14", "50000", "UPI-SAMPLEWEALTH-ORDER");
    await row("DEPOSIT", "2024-10-17", "50000", "NEFT CR-SAMPLEWEALTH-REFUND");
    expect((await suggestMirrors(db)).map((s) => s.leg.tradeDate)).toEqual(["2024-10-14", "2024-10-17"]);
  });
});
