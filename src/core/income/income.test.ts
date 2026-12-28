import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { commitImport, deleteImport, deleteAccountWithData, supersedeOverlappingImports } from "@/core/importers/commit";
import type { HashedRow } from "@/core/importers/hash";
import type { CanonicalRow } from "@/core/importers/types";
import { attributeReportedIncome, suggestIncomeMatches, overdueReportedIncome, unattributeReportedIncome } from "./index";

function credit(i: number, date: string, amount: string, narration: string, type: CanonicalRow["type"] = "DEPOSIT"): HashedRow {
  return { row: { tradeDate: date, type, amount: D(amount), fees: D(0), taxes: D(0), currency: "INR", narration, rowIndex: i, raw: {} }, hash: `bank-${i}-${date}-${amount}` };
}

async function setup() {
  const { db, close } = await testDb();
  const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC", type: "bank", currency: "INR", country: "IN" });
  const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
  const tcs = await repo.createInstrument(db, { name: "TCS", symbol: "TCS", isin: "INE467B01029", kind: "equity", currency: "INR", assetClass: "equity", geography: "india" });
  const gsec = await repo.createInstrument(db, { name: "725GS2026", symbol: "725GS2026", isin: "IN0000000028", kind: "bond", currency: "INR", assetClass: "debt", geography: "india" });
  return { db, close, bank, broker, tcs, gsec };
}

const report = (accountId: string, instrumentIds: { tcs: string; gsec: string }, period = { from: "2024-04-01", to: "2025-03-31" }, filename = "taxpnl.xlsx") => ({
  source: "zerodha_taxpnl",
  accountId,
  currency: "INR",
  filename,
  sha256: `sha-${filename}-${period.from}`,
  storedPath: null,
  params: { parser: "zerodha_taxpnl", period },
  fresh: [] as HashedRow[],
  checkpoint: { date: period.to, balance: D("-61.3052") },
  extraBalanceCheckpoints: [{ date: "2024-03-31", balance: D("-73.219") }],
  reportedIncome: [
    { kind: "DIVIDEND" as const, date: "2024-06-10", instrumentId: instrumentIds.tcs, symbol: "TCS", isin: "INE467B01029", quantity: D(9), perUnit: D(10), amount: D(90), currency: "INR" },
    { kind: "DIVIDEND" as const, date: "2024-07-16", instrumentId: instrumentIds.tcs, symbol: "TCS", isin: "INE467B01029", quantity: D(9), perUnit: D(10), amount: D(90), currency: "INR" },
    { kind: "INTEREST" as const, date: "2024-10-02", instrumentId: instrumentIds.gsec, symbol: "725GS2026", isin: "IN0000000028", quantity: D(250), perUnit: D("3.625"), amount: D("906.25"), currency: "INR" },
    { kind: "DIVIDEND" as const, date: "2025-02-18", instrumentId: instrumentIds.tcs, symbol: "TCS", isin: "INE467B01029", quantity: D(100), perUnit: D(60), amount: D(6000), currency: "INR" },
  ],
});

describe("reported income → bank credits", () => {
  it("matches the nearest credit of the same amount after the ex-date, once per credit, skipping person-to-person narrations", async () => {
    const { db, close, bank, broker, tcs, gsec } = await setup();
    const bankBatch = await commitImport(db, {
      source: "generic", accountId: bank.id, currency: "INR", filename: "bank.csv", sha256: "b1", storedPath: null, params: {}, checkpoint: null,
      fresh: [
        credit(0, "2024-06-05", "90", "UPI-FRIEND-REPAY"), // before the ex-date and a UPI credit: never a dividend
        credit(1, "2024-06-28", "90", "ACH C- TATA CONSULTANCY SERV-DIV"), // first TCS dividend
        credit(2, "2024-07-02", "90", "UPI/412345/FRIEND"), // same amount, but UPI
        credit(3, "2024-08-07", "90", "NEFT CR-TCS LTD-DIVIDEND"), // second TCS dividend
        credit(4, "2024-10-21", "906.25", "ACH C- GOVT OF INDIA INTEREST", "INTEREST"), // G-sec coupon, already typed interest by the bank preset
        credit(5, "2025-03-03", "5400", "ACH C- TATA CONSULTANCY SERV"), // 6000 less 10% TDS
      ],
    });
    const r = await commitImport(db, report(broker.id, { tcs: tcs.id, gsec: gsec.id }));
    expect(r.incomeReported).toBe(4);
    expect(r.checkpointed).toBe(true);
    expect((await repo.allCheckpoints(db)).filter((c) => c.accountId === broker.id).map((c) => `${c.date}=${c.value?.toFixed()}`).sort()).toEqual(["2024-03-31=-73.219", "2025-03-31=-61.3052"]);

    const suggestions = await suggestIncomeMatches(db);
    expect(suggestions.map((m) => `${m.reported.date}→${m.txn.tradeDate} ${m.txn.amount.toFixed()} tds=${m.taxes.toFixed()}`)).toEqual([
      "2024-06-10→2024-06-28 90 tds=0",
      "2024-07-16→2024-08-07 90 tds=0",
      "2024-10-02→2024-10-21 906.25 tds=0",
      "2025-02-18→2025-03-03 5400 tds=600",
    ]);
    const applied = await attributeReportedIncome(db);
    expect(applied).toHaveLength(4);
    const rows = (await repo.listTransactions(db, { accountId: bank.id }, { limit: 100, offset: 0 })).rows.sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));
    expect(rows.map((t) => `${t.tradeDate} ${t.type} ${t.amount.toFixed()}-${t.taxes.toFixed()} ${t.instrumentId ? "linked" : "-"}`)).toEqual([
      "2024-06-05 DEPOSIT 90-0 -",
      "2024-06-28 DIVIDEND 90-0 linked",
      "2024-07-02 DEPOSIT 90-0 -",
      "2024-08-07 DIVIDEND 90-0 linked",
      "2024-10-21 INTEREST 906.25-0 linked",
      "2025-03-03 DIVIDEND 6000-600 linked",
    ]);
    expect(rows.find((t) => t.tradeDate === "2025-03-03")!.instrumentId).toBe(tcs.id);
    // running it again changes nothing
    expect(await attributeReportedIncome(db)).toHaveLength(0);
    expect(await overdueReportedIncome(db, "2026-01-01")).toHaveLength(0);

    // deleting the report puts the bank rows back exactly as they were
    const del = await deleteImport(db, r.batchId);
    expect(del.incomeReported).toBe(4);
    const after = (await repo.listTransactions(db, { accountId: bank.id }, { limit: 100, offset: 0 })).rows.sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));
    expect(after.map((t) => `${t.type} ${t.amount.toFixed()}-${t.taxes.toFixed()} ${t.instrumentId ?? "-"}`)).toEqual([
      "DEPOSIT 90-0 -", "DEPOSIT 90-0 -", "DEPOSIT 90-0 -", "DEPOSIT 90-0 -", "INTEREST 906.25-0 -", "DEPOSIT 5400-0 -",
    ]);
    expect(await repo.allReportedIncome(db)).toHaveLength(0);
    expect((await repo.allCheckpoints(db)).filter((c) => c.accountId === broker.id)).toHaveLength(0);
    void bankBatch;
    close();
  });

  it("leaves a credit outside the window or in another currency alone and reports it overdue", async () => {
    const { db, close, bank, broker, tcs, gsec } = await setup();
    await commitImport(db, {
      source: "generic", accountId: bank.id, currency: "INR", filename: "bank.csv", sha256: "b1", storedPath: null, params: {}, checkpoint: null,
      fresh: [credit(0, "2024-09-12", "90", "ACH C- TCS"), credit(1, "2024-06-20", "90", "ACH C- TCS", "DEPOSIT")],
    });
    // the second credit is in SGD on a bank account of its own
    const sgd = await repo.createAccount(db, { name: "SGD", institution: "DBS", type: "bank", currency: "SGD", country: "SG" });
    await commitImport(db, { source: "generic", accountId: sgd.id, currency: "SGD", filename: "sgd.csv", sha256: "s1", storedPath: null, params: {}, checkpoint: null, fresh: [{ row: { tradeDate: "2024-07-25", type: "DEPOSIT", amount: D(90), fees: D(0), taxes: D(0), currency: "SGD", narration: "GIRO", rowIndex: 0, raw: {} }, hash: "sgd-0" }] });
    await commitImport(db, report(broker.id, { tcs: tcs.id, gsec: gsec.id }));
    const m = await attributeReportedIncome(db);
    // 2024-06-10 → the 2024-06-20 credit; 2024-07-16 → nothing within 60 days (the 09-12 credit is 58 days out? no: 2024-09-12 is 58 days after 07-16 → matched); 2025-02-18 → nothing
    expect(m.map((x) => `${x.reported.date}→${x.txn.tradeDate}`)).toEqual(["2024-06-10→2024-06-20", "2024-07-16→2024-09-12"]);
    const overdue = await overdueReportedIncome(db, "2025-06-01");
    expect(overdue.map((r) => `${r.kind} ${r.date} ${r.amount.toFixed()}`)).toEqual(["INTEREST 2024-10-02 906.25", "DIVIDEND 2025-02-18 6000"]);
    // window not yet closed → not overdue
    expect(await overdueReportedIncome(db, "2025-03-01")).toHaveLength(1);
    close();
  });

  it("a later report for an overlapping period replaces the earlier one", async () => {
    const { db, close, broker, tcs, gsec } = await setup();
    const feeRow = (date: string, amount: string, n: string): HashedRow => ({ row: { tradeDate: date, type: "FEE", amount: D(amount), fees: D(0), taxes: D(0), currency: "INR", narration: n, rowIndex: 0, raw: {} }, hash: `fee-${date}-${amount}-${n}` });
    const partYear = { ...report(broker.id, { tcs: tcs.id, gsec: gsec.id }, { from: "2024-04-01", to: "2024-10-28" }, "taxpnl-part.xlsx"), fresh: [feeRow("2024-10-28", "20", "STT · Equity charges 2024-04-01 to 2024-10-28")], checkpoint: { date: "2024-10-28", balance: D(5) } };
    const first = await commitImport(db, partYear);
    expect((await repo.listTransactions(db, { accountId: broker.id })).total).toBe(1);
    const gone = await supersedeOverlappingImports(db, { source: "zerodha_taxpnl", accountId: broker.id, period: { from: "2024-04-01", to: "2025-03-31" } });
    expect(gone.map((g) => g.batchId)).toEqual([first.batchId]);
    expect((await repo.listTransactions(db, { accountId: broker.id })).total).toBe(0);
    expect(await repo.allReportedIncome(db)).toHaveLength(0);
    // a different period (the next FY) is not touched
    const full = await commitImport(db, { ...report(broker.id, { tcs: tcs.id, gsec: gsec.id }), fresh: [feeRow("2025-03-31", "31", "STT · Equity charges 2024-04-01 to 2025-03-31")] });
    expect(await supersedeOverlappingImports(db, { source: "zerodha_taxpnl", accountId: broker.id, period: { from: "2025-04-01", to: "2026-03-31" } })).toEqual([]);
    // another source with the same period is not touched either
    expect(await supersedeOverlappingImports(db, { source: "zerodha_tradebook", accountId: broker.id, period: { from: "2024-04-01", to: "2025-03-31" } })).toEqual([]);
    expect((await repo.listImportBatches(db)).map((b) => b.id)).toEqual([full.batchId]);
    close();
  });

  it("deleting the bank import clears the match; deleting the broker account removes its reported income after restoring the rows", async () => {
    const { db, close, bank, broker, tcs, gsec } = await setup();
    const bankBatch = await commitImport(db, { source: "generic", accountId: bank.id, currency: "INR", filename: "bank.csv", sha256: "b1", storedPath: null, params: {}, checkpoint: null, fresh: [credit(0, "2024-06-20", "90", "ACH C- TCS")] });
    await commitImport(db, report(broker.id, { tcs: tcs.id, gsec: gsec.id }));
    expect(await attributeReportedIncome(db)).toHaveLength(1);
    await deleteImport(db, bankBatch.batchId);
    const rows = await repo.allReportedIncome(db);
    expect(rows.every((r) => r.matchedTxnId === null)).toBe(true);
    // the credit comes back with a re-import and is matched again
    await commitImport(db, { source: "generic", accountId: bank.id, currency: "INR", filename: "bank.csv", sha256: "b1", storedPath: null, params: {}, checkpoint: null, fresh: [credit(0, "2024-06-20", "90", "ACH C- TCS")] });
    expect(await attributeReportedIncome(db)).toHaveLength(1);
    await deleteAccountWithData(db, broker.id);
    expect(await repo.allReportedIncome(db)).toHaveLength(0);
    const t = (await repo.listTransactions(db, { accountId: bank.id }, { limit: 10, offset: 0 })).rows[0]!;
    expect(`${t.type} ${t.instrumentId}`).toBe("DEPOSIT null");
    expect(await unattributeReportedIncome(db, [])).toBe(0);
    close();
  });
});

describe("own-account names and NEFT interest", () => {
  it("Axis Bank's ACH dividend reaches a customer who also banks with Axis; a NEFT payout from the broker is still a transfer", async () => {
    const { db, close, bank, broker, tcs } = await setup();
    await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    const axis = await repo.createInstrument(db, { name: "AXIS BANK LIMITED", symbol: "AXISBANK", isin: "INE238A01034", kind: "equity", currency: "INR", assetClass: "equity", geography: "india" });
    await commitImport(db, { source: "generic", accountId: bank.id, currency: "INR", filename: "bank.csv", sha256: "b1", storedPath: null, params: {}, checkpoint: null, fresh: [credit(0, "2024-08-02", "20", "ACH C- AXIS BANK LIMITED-123"), credit(1, "2024-08-03", "20", "NEFT CR-ZERODHA BROKING LTD-PAYOUT")] });
    await commitImport(db, { ...report(broker.id, { tcs: tcs.id, gsec: tcs.id }), reportedIncome: [{ kind: "DIVIDEND", date: "2024-07-07", instrumentId: axis.id, symbol: "AXISBANK", isin: "INE238A01034", amount: D(20), currency: "INR" }, { kind: "DIVIDEND", date: "2024-07-20", instrumentId: tcs.id, symbol: "TCS", isin: "INE467B01029", amount: D(20), currency: "INR" }] });
    const m = await suggestIncomeMatches(db);
    expect(m.map((x) => `${x.reported.symbol}→${x.txn.narration}`)).toEqual(["AXISBANK→ACH C- AXIS BANK LIMITED-123"]);
    close();
  });
  it("a listed debenture's coupon arrives by NEFT under the issuer's name, net of TDS, and is still matched", async () => {
    const { db, close, bank, broker, tcs } = await setup();
    const ncd = await repo.createInstrument(db, { name: "1200SFL26", symbol: "1200SFL26", isin: "INE000T07012", kind: "bond", currency: "INR", assetClass: "debt", geography: "india" });
    await commitImport(db, { source: "generic", accountId: bank.id, currency: "INR", filename: "bank.csv", sha256: "b1", storedPath: null, params: {}, checkpoint: null, fresh: [credit(0, "2023-10-03", "621", "NEFT CR-ICIC0000001-ACME FINSERV LIMITED-HOLDER NAME"), credit(1, "2023-10-05", "621", "NEFT CR-SBIN0000001-A FRIEND")] });
    await commitImport(db, { ...report(broker.id, { tcs: tcs.id, gsec: tcs.id }), reportedIncome: [{ kind: "INTEREST", date: "2023-09-19", instrumentId: ncd.id, symbol: "1200SFL26", isin: "INE000T07012", amount: D("690.41"), currency: "INR" }] });
    const m = await suggestIncomeMatches(db);
    expect(m.map((x) => `${x.txn.tradeDate} tds=${x.taxes.toFixed()}`)).toEqual(["2023-10-03 tds=69.41"]);
    close();
  });
});

describe("naming the instrument (second review pass)", () => {
  it("the symbol alone names it; a name word only on a payer-style credit, and only when no other instrument shares the word", async () => {
    const { narrationNamesInstrument, distinctiveNameWords } = await import("./index");
    const tm = { id: "a", symbol: "TATAMOTORS", name: "Tata Motors Limited" };
    const tc = { id: "b", symbol: "TATACHEM", name: "Tata Chemicals Limited" };
    const d = distinctiveNameWords([tm, tc]);
    expect(d.get("a")).toEqual([]); // "tata" is shared, "motors" is noise
    expect(d.get("b")).toEqual(["chemicals"]);
    expect(narrationNamesInstrument("ACH C- TATA MOTORS LIMITED-DIV", tm, "TATAMOTORS", d.get("a"))).toBe(false);
    expect(narrationNamesInstrument("ACH C- TATAMOTORS DIV", tm, "TATAMOTORS", d.get("a"))).toBe(true);
    expect(narrationNamesInstrument("ACH C- TATA CHEMICALS LTD-DIV", tc, "TATACHEM", d.get("b"))).toBe(true);
    expect(narrationNamesInstrument("NEFT CR-TATA CHEMICALS LTD-REFUND", tc, "TATACHEM", d.get("b"))).toBe(false); // not payer-style
  });
});

describe("credits that pay reported lines in other shapes", () => {
  const lines = (tcs: string, rows: { date: string; amount: string; kind?: "DIVIDEND" | "INTEREST"; instrumentId?: string; symbol?: string; isin?: string }[]) =>
    rows.map((r) => ({ kind: r.kind ?? ("DIVIDEND" as const), date: r.date, instrumentId: r.instrumentId ?? tcs, symbol: r.symbol ?? "TCS", isin: r.isin ?? "INE467B01029", amount: D(r.amount), currency: "INR" }));
  const bankRows = (db: Awaited<ReturnType<typeof setup>>["db"], accountId: string, rows: HashedRow[]) =>
    commitImport(db, { source: "generic", accountId, currency: "INR", filename: "bank.csv", sha256: "f7", storedPath: null, params: {}, checkpoint: null, fresh: rows });

  it("one credit pays two lines of one company declared together (interim + special): matched to their sum, both lines settled", async () => {
    const { db, close, bank, broker, tcs, gsec } = await setup();
    await bankRows(db, bank.id, [credit(0, "2021-11-29", "225", "ACH C- TCS2NDINTSPLDIV2021-123456"), credit(1, "2022-12-01", "81", "ACH C- TCS2NDINTDIV123-1")]);
    const rep = await commitImport(db, { ...report(broker.id, { tcs: tcs.id, gsec: gsec.id }, { from: "2021-04-01", to: "2023-03-31" }), reportedIncome: lines(tcs.id, [{ date: "2021-11-09", amount: "201" }, { date: "2021-11-09", amount: "24" }, { date: "2022-11-10", amount: "54" }, { date: "2022-11-10", amount: "27" }]) });
    const m = await attributeReportedIncome(db);
    expect(m.map((x) => `${x.lines.map((l) => l.amount.toFixed()).sort((a, b) => Number(b) - Number(a)).join("+")}→${x.txn.amount.toFixed()} gross ${x.gross.toFixed()} tds ${x.taxes.toFixed()}`)).toEqual(["201+24→225 gross 225 tds 0", "54+27→81 gross 81 tds 0"]);
    expect((await repo.allReportedIncome(db)).every((r) => r.matchedTxnId !== null)).toBe(true);
    const rows = (await repo.listTransactions(db, { accountId: bank.id })).rows.sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));
    expect(rows.map((t) => `${t.type} ${t.amount.toFixed()}-${t.taxes.toFixed()} ${t.instrumentId === tcs.id}`)).toEqual(["DIVIDEND 225-0 true", "DIVIDEND 81-0 true"]);
    expect(await attributeReportedIncome(db)).toHaveLength(0);
    // deleting the report puts each credit back once
    await deleteImport(db, rep.batchId);
    const back = (await repo.listTransactions(db, { accountId: bank.id })).rows.sort((a, b) => a.tradeDate.localeCompare(b.tradeDate));
    expect(back.map((t) => `${t.type} ${t.amount.toFixed()}-${t.taxes.toFixed()} ${t.instrumentId}`)).toEqual(["DEPOSIT 225-0 null", "DEPOSIT 81-0 null"]);
    close();
  });

  it("a sum needs a payer's credit, every line's window, and loses to a credit that pays one line exactly", async () => {
    const { db, close, bank, broker, tcs, gsec } = await setup();
    await bankRows(db, bank.id, [
      credit(0, "2024-07-05", "150", "NEFT CR-SBIN0001234-A N OTHER-RENT"), // 100 + 50, but somebody's NEFT
      credit(1, "2024-09-25", "15", "ACH C- TCS DIV"), // 10 (2024-07-10) + 5 (2024-09-20): the July line's window closed on 09-08
      credit(2, "2024-12-20", "70", "ACH C- TCS DIV"), // 40 + 30 …
      credit(3, "2024-12-21", "40", "ACH C- TCS DIV"), // … but this pays the 40 on its own
    ]);
    await commitImport(db, { ...report(broker.id, { tcs: tcs.id, gsec: gsec.id }), reportedIncome: lines(tcs.id, [{ date: "2024-06-20", amount: "100" }, { date: "2024-06-20", amount: "50" }, { date: "2024-07-10", amount: "10" }, { date: "2024-09-20", amount: "5" }, { date: "2024-12-01", amount: "40" }, { date: "2024-12-01", amount: "30" }]) });
    const m = await suggestIncomeMatches(db);
    expect(m.map((x) => `${x.lines.map((l) => l.amount.toFixed()).join("+")}→${x.txn.amount.toFixed()}`)).toEqual(["40→40"]);
    close();
  });

  it("a registrar's rupee rounding (33.60 paid as 33.00) is a match, booked gross with the paise as taxes; more than a rupee short, or paise in the credit, is not", async () => {
    const { db, close, bank, broker, tcs, gsec } = await setup();
    const mining = await repo.createInstrument(db, { name: "Sample Mining Limited", symbol: "SAMPLEMIN", isin: "INE000M01012", kind: "equity", currency: "INR", assetClass: "equity", geography: "india" });
    await bankRows(db, bank.id, [credit(0, "2022-07-26", "33", "ACH C- SAMPLE MINING LIMITED-123456"), credit(1, "2022-07-27", "48", "ACH C- TCS DIV-1"), credit(2, "2022-07-28", "9.50", "ACH C- TCS DIV-2"), credit(3, "2022-07-29", "33", "NEFT CR-SBIN0001234-A N OTHER")]);
    await commitImport(db, { ...report(broker.id, { tcs: tcs.id, gsec: gsec.id }, { from: "2022-04-01", to: "2023-03-31" }), reportedIncome: lines(tcs.id, [{ date: "2022-07-14", amount: "33.60", instrumentId: mining.id, symbol: "SAMPLEMIN", isin: "INE000M01012" }, { date: "2022-07-15", amount: "49.10" }, { date: "2022-07-18", amount: "9.80" }]) });
    const m = await attributeReportedIncome(db);
    expect(m.map((x) => `${x.reported.symbol} ${x.gross.toFixed()}→${x.txn.amount.toFixed()} taxes ${x.taxes.toFixed()}`)).toEqual(["SAMPLEMIN 33.6→33 taxes 0.6"]);
    const t = (await repo.getTransaction(db, m[0]!.txn.id))!;
    expect(`${t.type} ${t.amount.toFixed()} ${t.taxes.toFixed()} ${t.amount.minus(t.taxes).toFixed()}`).toBe("DIVIDEND 33.6 0.6 33"); // cash is what the bank got
    close();
  });

  it("the TDS reading allows max(₹1, 0.25% of the gross): a coupon of 1,000 paid as 898 is matched, 897 is not", async () => {
    const { tdsTolerance } = await import("./index");
    expect(tdsTolerance(D(100)).toFixed()).toBe("1");
    expect(tdsTolerance(D(1000)).toFixed()).toBe("2.5");
    expect(tdsTolerance(D(10000)).toFixed()).toBe("25");
    const { db, close, bank, broker, tcs } = await setup();
    const ncd = await repo.createInstrument(db, { name: "1200ABC26", symbol: "1200ABC26", isin: "INE000X07011", kind: "bond", currency: "INR", assetClass: "debt", geography: "india" });
    await bankRows(db, bank.id, [credit(0, "2023-11-24", "898", "NEFT CR-ABCD0000001-ISSUER SERVICES LIMITED-HOLDER-ABCDN1"), credit(1, "2023-12-26", "897", "NEFT CR-ABCD0000001-ISSUER SERVICES LIMITED-HOLDER-ABCDN2")]);
    await commitImport(db, { ...report(broker.id, { tcs: tcs.id, gsec: tcs.id }, { from: "2023-04-01", to: "2024-03-31" }), reportedIncome: lines(tcs.id, [{ kind: "INTEREST", date: "2023-11-08", amount: "1000", instrumentId: ncd.id, symbol: "1200ABC26", isin: "INE000X07011" }, { kind: "INTEREST", date: "2023-12-08", amount: "1000", instrumentId: ncd.id, symbol: "1200ABC26", isin: "INE000X07011" }]) });
    const m = await suggestIncomeMatches(db);
    expect(m.map((x) => `${x.reported.date}→${x.txn.tradeDate} tds ${x.taxes.toFixed()}`)).toEqual(["2023-11-08→2023-11-24 tds 102"]);
    close();
  });

  it("undoing one line of a credit that paid several restores the credit once and frees the others to be matched afresh", async () => {
    const { db, close, bank, broker, tcs, gsec } = await setup();
    await bankRows(db, bank.id, [credit(0, "2022-06-28", "30", "TATA CONSULTANCY ORD DIV 21 22", "DIVIDEND")]);
    await commitImport(db, { ...report(broker.id, { tcs: tcs.id, gsec: gsec.id }), reportedIncome: lines(tcs.id, [{ date: "2022-06-14", amount: "15" }, { date: "2022-06-14", amount: "15" }]) });
    const [m] = await attributeReportedIncome(db);
    expect(m!.lines).toHaveLength(2);
    const [first] = await repo.allReportedIncome(db);
    expect(await unattributeReportedIncome(db, [first!])).toBe(1);
    const t = (await repo.getTransaction(db, m!.txn.id))!;
    expect(`${t.type} ${t.amount.toFixed()} ${t.instrumentId}`).toBe("DIVIDEND 30 null"); // the bank's own type back
    expect((await repo.allReportedIncome(db)).every((r) => r.matchedTxnId === null)).toBe(true);
    close();
  });
});

describe("a match the user takes apart stays apart", () => {
  it("re-typing the bank row frees the reported line, and matching never pairs the two again", async () => {
    const { releaseIncomeMatchesOf, attributeReportedIncome } = await import("./index");
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const inst = await repo.createInstrument(db, { name: "ALPHA LIMITED", symbol: "ALPHA", isin: "INE000A01011", kind: "equity", currency: "INR", assetClass: "equity", geography: "india" });
    const credit = await repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2024-06-25", quantity: null, price: null, amount: D(150), fees: D(0), taxes: D(0), currency: "INR", narration: "ACH C- ALPHA LIMITED-DIV" });
    await commitImport(db, { source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: "tp.xlsx", sha256: "tp", storedPath: null, params: {}, checkpoint: null, fresh: [], reportedIncome: [{ kind: "DIVIDEND", date: "2024-06-10", instrumentId: inst.id, symbol: "ALPHA", isin: "INE000A01011", quantity: D(10), perUnit: D(15), amount: D(150), currency: "INR" }] });
    expect((await attributeReportedIncome(db)).length).toBe(1);
    // the user decides the credit is something else: back to a plain deposit
    await repo.updateTransaction(db, credit.id, { type: "DEPOSIT", instrumentId: null });
    expect(await releaseIncomeMatchesOf(db, credit.id)).toBe(1);
    expect((await repo.allReportedIncome(db)).every((r) => r.matchedTxnId === null)).toBe(true);
    expect((await attributeReportedIncome(db)).length).toBe(0);
    close();
  });
});
describe("a company's own word is not another company's name", () => {
  it("TATA MOTORS paid as one credit is still TATAMOTORS' though a Tata fund is held", async () => {
    const { attributeReportedIncome } = await import("./index");
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const tm = await repo.createInstrument(db, { name: "TATAMOTORS", symbol: "TATAMOTORS", isin: "INE155A01022", kind: "equity", currency: "INR", assetClass: "equity", geography: "india" });
    await repo.createInstrument(db, { name: "TATA DIGITAL INDIA FUND - DIRECT PLAN", kind: "mf", currency: "INR", assetClass: "equity", geography: "india" });
    await repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2024-06-25", quantity: null, price: null, amount: D(24), fees: D(0), taxes: D(0), currency: "INR", narration: "TATA MOTORS LTD ORD DIV 23 24" });
    await commitImport(db, { source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: "tp.xlsx", sha256: "tp", storedPath: null, params: {}, checkpoint: null, fresh: [], reportedIncome: [
      { kind: "DIVIDEND", date: "2024-06-11", instrumentId: tm.id, symbol: "TATAMOTORS", isin: "INE155A01022", quantity: D(2), perUnit: D(6), amount: D(12), currency: "INR" },
      { kind: "DIVIDEND", date: "2024-06-11", instrumentId: tm.id, symbol: "TATAMOTORS", isin: "INE155A01022", quantity: D(2), perUnit: D(6), amount: D(12), currency: "INR" },
    ] });
    expect((await attributeReportedIncome(db)).length).toBeGreaterThan(0);
    expect((await repo.allReportedIncome(db)).every((r) => r.matchedTxnId !== null)).toBe(true);
    close();
  });
});
