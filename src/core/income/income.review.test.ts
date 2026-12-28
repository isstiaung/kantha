// Reported income → bank credit matching, and supersede.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { commitImport, supersedeOverlappingImports } from "@/core/importers/commit";
import type { HashedRow } from "@/core/importers/hash";
import type { CanonicalRow } from "@/core/importers/types";
import { suggestIncomeMatches } from "./index";

function credit(i: number, date: string, amount: string, narration: string, type: CanonicalRow["type"] = "DEPOSIT"): HashedRow {
  return { row: { tradeDate: date, type, amount: D(amount), fees: D(0), taxes: D(0), currency: "INR", narration, rowIndex: i, raw: {} }, hash: `rv-${i}-${date}-${amount}` };
}

async function setup() {
  const { db, close } = await testDb();
  const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC", type: "bank", currency: "INR", country: "IN" });
  const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
  const alpha = await repo.createInstrument(db, { name: "ALPHA LIMITED", symbol: "ALPHA", isin: "INE000A01011", kind: "equity", currency: "INR", assetClass: "equity", geography: "india" });
  const beta = await repo.createInstrument(db, { name: "BETA LIMITED", symbol: "BETA", isin: "INE000B01012", kind: "equity", currency: "INR", assetClass: "equity", geography: "india" });
  const gsec = await repo.createInstrument(db, { name: "725GS2026", symbol: "725GS2026", isin: "IN0000000028", kind: "bond", currency: "INR", assetClass: "debt", geography: "india" });
  return { db, close, bank, broker, alpha, beta, gsec };
}

type Line = { kind: "DIVIDEND" | "INTEREST"; date: string; instrumentId: string; symbol: string; isin: string; amount: string };
async function bank(db: Awaited<ReturnType<typeof testDb>>["db"], accountId: string, rows: HashedRow[]) {
  return commitImport(db, { source: "generic", accountId, currency: "INR", filename: "bank.csv", sha256: "b", storedPath: null, params: {}, checkpoint: null, fresh: rows });
}
async function reported(db: Awaited<ReturnType<typeof testDb>>["db"], accountId: string, lines: Line[], period = { from: "2024-04-01", to: "2025-03-31" }, filename = "taxpnl.xlsx") {
  return commitImport(db, {
    source: "zerodha_taxpnl", accountId, currency: "INR", filename, sha256: `sha-${filename}`, storedPath: null, params: { parser: "zerodha_taxpnl", period }, fresh: [], checkpoint: null,
    reportedIncome: lines.map((l) => ({ ...l, amount: D(l.amount), currency: "INR" })),
  });
}
const matchedTo = async (db: Awaited<ReturnType<typeof testDb>>["db"]) => new Map((await suggestIncomeMatches(db)).map((m) => [m.reported.symbol, m.txn.narration]));

describe("reported income matching: which credit is the dividend", () => {
  it("the payer's own ACH credit beats a nearer NEFT of the same amount from someone else", async () => {
    const { db, close, bank: b, broker, alpha } = await setup();
    await bank(db, b.id, [credit(0, "2024-06-12", "500", "NEFT CR-SBIN0001234-A N OTHER-REFUND"), credit(1, "2024-07-01", "500", "ACH C- ALPHA LIMITED-DIV")]);
    await reported(db, broker.id, [{ kind: "DIVIDEND", date: "2024-06-10", instrumentId: alpha.id, symbol: "ALPHA", isin: "INE000A01011", amount: "500" }]);
    expect((await matchedTo(db)).get("ALPHA")).toBe("ACH C- ALPHA LIMITED-DIV");
    close();
  });
  it("two equal dividends with overlapping windows each get their own payer's credit, not each other's", async () => {
    const { db, close, bank: b, broker, alpha, beta } = await setup();
    await bank(db, b.id, [credit(0, "2024-06-18", "500", "ACH C- BETA LIMITED-DIV"), credit(1, "2024-07-05", "500", "ACH C- ALPHA LIMITED-DIV")]);
    await reported(db, broker.id, [
      { kind: "DIVIDEND", date: "2024-06-10", instrumentId: alpha.id, symbol: "ALPHA", isin: "INE000A01011", amount: "500" },
      { kind: "DIVIDEND", date: "2024-06-15", instrumentId: beta.id, symbol: "BETA", isin: "INE000B01012", amount: "500" },
    ]);
    const m = await matchedTo(db);
    expect([m.get("ALPHA"), m.get("BETA")]).toEqual(["ACH C- ALPHA LIMITED-DIV", "ACH C- BETA LIMITED-DIV"]);
    close();
  });
  it("a ₹1,000 dividend (below the TDS threshold, so paid in full) is not matched to someone's ₹900 NEFT", async () => {
    const { db, close, bank: b, broker, alpha } = await setup();
    await bank(db, b.id, [credit(0, "2024-06-20", "900", "NEFT CR-SBIN0001234-A N OTHER-RENT SHARE")]);
    await reported(db, broker.id, [{ kind: "DIVIDEND", date: "2024-06-10", instrumentId: alpha.id, symbol: "ALPHA", isin: "INE000A01011", amount: "1000" }]);
    expect((await matchedTo(db)).has("ALPHA")).toBe(false);
    close();
  });
  it("G-sec interest (no TDS on government securities) does not take the bank's own consolidated FD interest at 90%", async () => {
    const { db, close, bank: b, broker, gsec } = await setup();
    await bank(db, b.id, [credit(0, "2024-07-01", "1800", "INTEREST PAID TILL 30-JUN-2024", "INTEREST")]);
    await reported(db, broker.id, [{ kind: "INTEREST", date: "2024-07-01", instrumentId: gsec.id, symbol: "725GS2026", isin: "IN0000000028", amount: "2000" }]);
    expect((await matchedTo(db)).has("725GS2026")).toBe(false);
    close();
  });
});

describe("supersede: a smaller period never replaces a larger one", () => {
  it("re-importing an old part-year download after the full-year report keeps the full year", async () => {
    const { db, close, broker, alpha } = await setup();
    await reported(db, broker.id, [{ kind: "DIVIDEND", date: "2024-11-10", instrumentId: alpha.id, symbol: "ALPHA", isin: "INE000A01011", amount: "500" }], { from: "2024-04-01", to: "2025-03-31" }, "taxpnl-2024-25.xlsx");
    // the folder still holds the October download of the same year; ImportPage supersedes before committing it
    const gone = await supersedeOverlappingImports(db, { source: "zerodha_taxpnl", accountId: broker.id, period: { from: "2024-04-01", to: "2024-10-15" } });
    expect(gone.map((g) => g.filename)).toEqual([]);
    close();
  });
});

describe("re-importing the same Tax P&L (supersede) is a no-op", () => {
  it("an 'Adjust to statements' plug on the report's balance checkpoint survives the re-import", async () => {
    const { adjustToStatementCheckpoints } = await import("@/core/importers/opening");
    const { buildPositions } = await import("@/core/engine/positions");
    const { db, close, broker } = await setup();
    const period = { from: "2024-04-01", to: "2025-03-31" };
    const once = () =>
      commitImport(db, { source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: "taxpnl-2024-25.xlsx", sha256: "same-file", storedPath: null, params: { parser: "zerodha_taxpnl", period }, fresh: [], checkpoint: { date: period.to, balance: D(10000) } });
    const cash = async () => buildPositions(await repo.allTransactions(db)).find((p) => p.accountId === broker.id && p.instrumentId === null)?.quantity.toFixed() ?? "0";
    await once();
    await adjustToStatementCheckpoints(db, broker.id); // the user accepts the bank's figure on Reconcile
    expect(await cash()).toBe("10000");
    // the same file again: ImportPage supersedes the earlier batch first (the report carries a period), then commits
    await supersedeOverlappingImports(db, { source: "zerodha_taxpnl", accountId: broker.id, period });
    await once();
    expect(await cash()).toBe("10000");
    close();
  });
});

describe("a transfer from one of the user's own accounts is not a dividend", () => {
  it("a Zerodha payout to the bank (not yet linked or mirrored) is not taken for a dividend of the same amount", async () => {
    const { db, close, bank: b, broker, alpha } = await setup();
    // matching runs after every import, before the Transfers page is visited: the payout is still an anonymous credit
    await bank(db, b.id, [credit(0, "2024-06-14", "5000", "NEFT CR-YESB0000001-ZERODHA BROKING LTD-PAYOUT")]);
    await reported(db, broker.id, [{ kind: "DIVIDEND", date: "2024-06-10", instrumentId: alpha.id, symbol: "ALPHA", isin: "INE000A01011", amount: "5000" }]);
    expect((await matchedTo(db)).has("ALPHA")).toBe(false);
    close();
  });
});

describe("deleting an instrument (Instruments page) that only has reported income or prices", () => {
  it("an instrument with no transactions can be deleted even when a report listed its dividend", async () => {
    const { db, close, broker, alpha } = await setup();
    await reported(db, broker.id, [{ kind: "DIVIDEND", date: "2024-06-10", instrumentId: alpha.id, symbol: "ALPHA", isin: "INE000A01011", amount: "500" }]);
    await expect(repo.deleteInstrument(db, alpha.id)).resolves.toBeUndefined();
    close();
  });
  it("an instrument with no transactions can be deleted even when it has prices", async () => {
    const { db, close, beta } = await setup();
    await repo.upsertPrices(db, [{ instrumentId: beta.id, date: "2024-06-10", price: D(100), currency: "INR", source: "test" }]);
    await expect(repo.deleteInstrument(db, beta.id)).resolves.toBeUndefined();
    close();
  });
});

describe("second pass: what 'names the instrument' means", () => {
  it("a bank stock's dividend is not matched to any credit that merely says 'BANK'", async () => {
    const { db, close, bank: b, broker } = await setup();
    const hdfcb = await repo.createInstrument(db, { name: "HDFC Bank Limited", symbol: "HDFCBANK", isin: "INE040A01034", kind: "equity", currency: "INR", assetClass: "equity", geography: "india" });
    await bank(db, b.id, [credit(0, "2024-06-12", "500", "NEFT CR-KKBK0000123-A N OTHER-KOTAK MAHINDRA BANK"), credit(1, "2024-07-01", "500", "ACH C- HDFC BANK LTD-DIV")]);
    await reported(db, broker.id, [{ kind: "DIVIDEND", date: "2024-06-10", instrumentId: hdfcb.id, symbol: "HDFCBANK", isin: "INE040A01034", amount: "500" }]);
    expect((await matchedTo(db)).get("HDFCBANK")).toBe("ACH C- HDFC BANK LTD-DIV");
    close();
  });
  it("a group word shared by many companies ('TATA') does not make an insurance refund a Tata Motors dividend", async () => {
    const { db, close, bank: b, broker } = await setup();
    const tm = await repo.createInstrument(db, { name: "Tata Motors Limited", symbol: "TATAMOTORS", isin: "INE155A01022", kind: "equity", currency: "INR", assetClass: "equity", geography: "india" });
    await bank(db, b.id, [credit(0, "2024-06-14", "600", "NEFT CR-HDFC0000001-TATA AIG GENERAL INSURANCE-CLAIM"), credit(1, "2024-07-20", "600", "ACH C- TATA MOTORS LIMITED-DIV")]);
    await reported(db, broker.id, [{ kind: "DIVIDEND", date: "2024-06-10", instrumentId: tm.id, symbol: "TATAMOTORS", isin: "INE155A01022", amount: "600" }]);
    expect((await matchedTo(db)).get("TATAMOTORS")).toBe("ACH C- TATA MOTORS LIMITED-DIV");
    close();
  });
  it("an unconfirmed transfer from the user's own Axis account is not taken for an AXISBANK dividend of the same amount", async () => {
    const { db, close, bank: b, broker } = await setup();
    await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    const axisb = await repo.createInstrument(db, { name: "Axis Bank Limited", symbol: "AXISBANK", isin: "INE238A01034", kind: "equity", currency: "INR", assetClass: "equity", geography: "india" });
    // matching runs right after the import, before the Transfers page confirms this as a transfer
    await bank(db, b.id, [credit(0, "2024-06-12", "1000", "NEFT CR-UTIB0000123-SELF-AXIS BANK")]);
    await reported(db, broker.id, [{ kind: "DIVIDEND", date: "2024-06-10", instrumentId: axisb.id, symbol: "AXISBANK", isin: "INE238A01034", amount: "1000" }]);
    expect((await matchedTo(db)).has("AXISBANK")).toBe(false);
    close();
  });
});

describe("second pass: a superseded report's statement-gap plug", () => {
  it("goes with the report that replaced it, so deleting that report removes the adjustment too", async () => {
    const { adjustToStatementCheckpoints } = await import("@/core/importers/opening");
    const { deleteImport } = await import("@/core/importers/commit");
    const { buildPositions } = await import("@/core/engine/positions");
    const { db, close, broker } = await setup();
    const commitReport = (period: { from: string; to: string }, sha: string) =>
      commitImport(db, { source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: `${sha}.xlsx`, sha256: sha, storedPath: null, params: { parser: "zerodha_taxpnl", period }, fresh: [], checkpoint: { date: "2024-10-15", balance: D(10000) } });
    const cash = async () => buildPositions(await repo.allTransactions(db)).find((p) => p.accountId === broker.id && p.instrumentId === null)?.quantity.toFixed() ?? "0";
    await commitReport({ from: "2024-04-01", to: "2024-10-15" }, "part-year");
    await adjustToStatementCheckpoints(db, broker.id);
    expect(await cash()).toBe("10000");
    // the full-year report replaces the part-year one (ImportPage: supersede, then commit)
    await supersedeOverlappingImports(db, { source: "zerodha_taxpnl", accountId: broker.id, period: { from: "2024-04-01", to: "2025-03-31" } });
    const full = await commitReport({ from: "2024-04-01", to: "2025-03-31" }, "full-year");
    // wrong account: the user deletes the full-year import; nothing of either report should remain
    await deleteImport(db, full.batchId);
    expect(await cash()).toBe("0");
    close();
  });
});

describe("third pass: symbols and pending transfer suggestions", () => {
  it("a symbol that is also a bank's short name (PNB) does not make every NEFT from a PNB customer its dividend", async () => {
    const { db, close, bank: b, broker } = await setup();
    const pnb = await repo.createInstrument(db, { name: "Punjab National Bank", symbol: "PNB", isin: "INE160A01022", kind: "equity", currency: "INR", assetClass: "equity", geography: "india" });
    await bank(db, b.id, [credit(0, "2024-06-12", "500", "NEFT CR-PUNB0123400-A N OTHER-PNB"), credit(1, "2024-07-01", "500", "ACH C- PUNJAB NATIONAL BANK-DIV")]);
    await reported(db, broker.id, [{ kind: "DIVIDEND", date: "2024-06-10", instrumentId: pnb.id, symbol: "PNB", isin: "INE160A01022", amount: "500" }]);
    expect((await matchedTo(db)).get("PNB")).toBe("ACH C- PUNJAB NATIONAL BANK-DIV");
    close();
  });
  it("a dividend credit is still matched when the transfer matcher happens to pair it with an unrelated same-amount withdrawal elsewhere", async () => {
    const { db, close, bank: b, broker, alpha } = await setup();
    const axis = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    await bank(db, b.id, [credit(0, "2024-06-20", "500", "ACH C- ALPHA LIMITED-DIV")]);
    await repo.createTransaction(db, { accountId: axis.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: "2024-06-20", quantity: null, price: null, amount: D(500), fees: D(0), taxes: D(0), currency: "INR", narration: "ATM WDL 123456 SOMEWHERE" });
    await reported(db, broker.id, [{ kind: "DIVIDEND", date: "2024-06-10", instrumentId: alpha.id, symbol: "ALPHA", isin: "INE000A01011", amount: "500" }]);
    expect((await matchedTo(db)).get("ALPHA")).toBe("ACH C- ALPHA LIMITED-DIV");
    close();
  });
});

describe("overnight pass: undoing a match the user has since corrected by hand", () => {
  it("deleting the Tax P&L import leaves alone a bank row the user re-typed to another instrument", async () => {
    const { attributeReportedIncome } = await import("./index");
    const { deleteImport } = await import("@/core/importers/commit");
    const { db, close, bank: b, broker, alpha, beta } = await setup();
    await bank(db, b.id, [credit(0, "2024-07-01", "500", "ACH C- ALPHA LIMITED-DIV")]);
    const rep = await reported(db, broker.id, [{ kind: "DIVIDEND", date: "2024-06-10", instrumentId: alpha.id, symbol: "ALPHA", isin: "INE000A01011", amount: "500" }]);
    const [m] = await attributeReportedIncome(db);
    // the user decides the credit was really BETA's dividend and edits the row on the Transactions page
    await repo.updateTransaction(db, m!.txn.id, { type: "DIVIDEND", instrumentId: beta.id });
    await deleteImport(db, rep.batchId);
    const t = (await repo.getTransaction(db, m!.txn.id))!;
    expect([t.type, t.instrumentId]).toEqual(["DIVIDEND", beta.id]);
    close();
  });
});

describe("several lines paid by one credit", () => {
  it("an ACH dividend that names another company is not taken as the sum of two of this company's lines", async () => {
    const { db, close, bank: b, broker, alpha } = await setup();
    // the other company's shares sit in a demat whose report is not imported, so its credit is free
    await repo.createInstrument(db, { name: "BETA LIMITED", symbol: "BETA", isin: "INE000B01012", kind: "equity", currency: "INR", assetClass: "equity", geography: "india" });
    await bank(db, b.id, [credit(0, "2024-06-25", "225", "ACH C- BETA LIMITED-DIV")]);
    await reported(db, broker.id, [
      { kind: "DIVIDEND", date: "2024-06-10", instrumentId: alpha.id, symbol: "ALPHA", isin: "INE000A01011", amount: "201" },
      { kind: "DIVIDEND", date: "2024-06-12", instrumentId: alpha.id, symbol: "ALPHA", isin: "INE000A01011", amount: "24" },
    ]);
    expect((await suggestIncomeMatches(db)).length).toBe(0);
    close();
  });
});
