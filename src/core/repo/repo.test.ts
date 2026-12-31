import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import { D } from "@/core/model/decimal";
import * as repo from "./index";

let db: Db;
let close: () => void;

beforeEach(async () => {
  const t = await testDb();
  db = t.db;
  close = t.close;
});
afterEach(() => close());

describe("accounts & instruments", () => {
  it("creates, updates, lists, refuses to delete with transactions", async () => {
    const a = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    expect(a.status).toBe("active");
    const a2 = await repo.updateAccount(db, a.id, { status: "dormant" });
    expect(a2.status).toBe("dormant");
    expect(a2.updatedAt >= a.updatedAt).toBe(true);

    const i = await repo.createInstrument(db, {
      kind: "equity", name: "Infosys", symbol: "INFY", isin: "INE009A01021", currency: "INR",
      assetClass: "equity", geography: "india", identifiers: { yahoo: "INFY.NS" },
    });
    expect((await repo.findInstrumentByIdentifier(db, { isin: "INE009A01021" }))?.id).toBe(i.id);
    expect((await repo.findInstrumentByIdentifier(db, { symbol: "INFY" }))?.id).toBe(i.id);
    expect(await repo.findInstrumentByIdentifier(db, {})).toBeUndefined();

    await repo.createTransaction(db, {
      accountId: a.id, instrumentId: i.id, type: "BUY", tradeDate: "2024-01-05",
      quantity: D(10), price: D(1500), amount: D(15000), fees: D(20), taxes: D(1), currency: "INR",
    });
    await expect(repo.deleteAccount(db, a.id)).rejects.toThrow(/it has 1 transaction\b/);
    await expect(repo.deleteInstrument(db, i.id)).rejects.toThrow(/1 transaction\b/);
  });

  it("aliases resolve and upsert", async () => {
    const i = await repo.createInstrument(db, { kind: "mf", name: "Parag Parikh Flexi Cap", currency: "INR", assetClass: "equity", geography: "india" });
    await repo.saveAlias(db, "cas", "Parag Parikh Flexi Cap Fund - Direct Growth", i.id);
    expect(await repo.resolveAlias(db, "cas", "Parag Parikh Flexi Cap Fund - Direct Growth")).toBe(i.id);
    const j = await repo.createInstrument(db, { kind: "mf", name: "Sample Flexi", currency: "INR", assetClass: "equity", geography: "india" });
    await repo.saveAlias(db, "cas", "Parag Parikh Flexi Cap Fund - Direct Growth", j.id);
    expect(await repo.resolveAlias(db, "cas", "Parag Parikh Flexi Cap Fund - Direct Growth")).toBe(j.id);
  });
});

describe("transactions", () => {
  it("filters, pages, counts, dedupes by hash", async () => {
    const a = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const b = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    for (let d = 1; d <= 12; d++) {
      await repo.createTransaction(db, {
        accountId: d % 2 ? a.id : b.id, type: d % 3 ? "DEPOSIT" : "WITHDRAWAL",
        tradeDate: `2024-${String(d).padStart(2, "0")}-15`, amount: D(d * 100), fees: D(0), taxes: D(0),
        currency: "INR", narration: d === 5 ? "SALARY ACME CORP" : `UPI-${d}`, sourceRowHash: `h${d}`,
      });
    }
    const all = await repo.listTransactions(db);
    expect(all.total).toBe(12);
    expect(all.rows[0]?.tradeDate).toBe("2024-12-15"); // newest first

    expect((await repo.listTransactions(db, { accountId: a.id })).total).toBe(6);
    expect((await repo.listTransactions(db, { type: "WITHDRAWAL" })).total).toBe(4);
    expect((await repo.listTransactions(db, { from: "2024-06-01", to: "2024-08-31" })).total).toBe(3);
    expect((await repo.listTransactions(db, { search: "salary" })).total).toBe(1);

    const page = await repo.listTransactions(db, {}, { limit: 5, offset: 10 });
    expect(page.rows).toHaveLength(2);
    expect(page.total).toBe(12);

    const oldestFirst = await repo.allTransactions(db);
    expect(oldestFirst[0]?.tradeDate).toBe("2024-01-15");

    const existing = await repo.existingHashes(db, ["h1", "h5", "nope"]);
    expect([...existing].sort()).toEqual(["h1", "h5"]);
  });

  it("bulk inserts and deletes by batch", async () => {
    const a = await repo.createAccount(db, { name: "Card", institution: "Amex", type: "credit_card", currency: "INR", country: "IN" });
    const batch = await repo.createImportBatch(db, { source: "generic", accountId: a.id, filename: "amex.csv", sha256: "x", storedPath: null, rowCount: 450, params: {} });
    const now = new Date().toISOString();
    await repo.insertTransactions(
      db,
      Array.from({ length: 450 }, (_, k) => ({
        id: repo.newId(), accountId: a.id, type: "CARD_SPEND" as const, tradeDate: "2024-03-01", amount: D(k + 1),
        fees: D(0), taxes: D(0), currency: "INR", importBatchId: batch.id, sourceRowHash: `amex-${k}`, createdAt: now,
      })),
    );
    expect((await repo.listTransactions(db, { importBatchId: batch.id })).total).toBe(450);
    await repo.deleteTransactionsByBatch(db, batch.id);
    expect((await repo.listTransactions(db)).total).toBe(0);
    await repo.deleteImportBatch(db, batch.id);
    expect(await repo.listImportBatches(db)).toHaveLength(0);
  });

  it("a search finds an amount, however it is typed and whichever way the money moved", async () => {
    const a = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    const row = (type: "DEPOSIT" | "WITHDRAWAL" | "OPENING_BALANCE", amount: string, narration: string, notes?: string) =>
      repo.createTransaction(db, { accountId: a.id, type, tradeDate: "2024-05-10", amount: D(amount), fees: D(0), taxes: D(0), currency: "INR", narration, ...(notes ? { notes } : {}) });
    await row("DEPOSIT", "285000", "NEFT SAMPLE WORKS");
    await row("WITHDRAWAL", "285000.50", "RENT MAY");
    await row("OPENING_BALANCE", "-285000", "CARD OWED");
    await row("WITHDRAWAL", "2850", "UPI REF 285000 TEA STALL");
    await row("WITHDRAWAL", "28500", "GROCER", "paid 285000.50 in all");
    await row("DEPOSIT", "0.1", "INTEREST");
    const found = async (search: string) => (await repo.listTransactions(db, { search })).rows.map((r) => r.narration).sort();

    // no paise typed: the amount with any paise, of either sign, and the text wherever it is written
    expect(await found("285000")).toEqual(["CARD OWED", "GROCER", "NEFT SAMPLE WORKS", "RENT MAY", "UPI REF 285000 TEA STALL"]);
    expect(await found("2,85,000")).toEqual(["CARD OWED", "NEFT SAMPLE WORKS", "RENT MAY"]);
    expect(await found(" ₹2,85,000 ")).toEqual(["CARD OWED", "NEFT SAMPLE WORKS", "RENT MAY"]);
    expect(await found("-285000")).toEqual(["CARD OWED", "NEFT SAMPLE WORKS", "RENT MAY"]);
    // paise typed: that amount exactly
    expect(await found("285000.50")).toEqual(["GROCER", "RENT MAY"]);
    expect(await found("2,85,000.5")).toEqual(["RENT MAY"]);
    expect(await found("285000.")).toEqual(["CARD OWED", "GROCER", "NEFT SAMPLE WORKS", "RENT MAY"]);
    expect(await found("0.1")).toEqual(["INTEREST"]);
    expect(await found("0.10")).toEqual(["INTEREST"]);
    // digits that are part of a longer amount find that amount only where it is written out
    expect(await found("2850")).toEqual(["GROCER", "UPI REF 285000 TEA STALL"]);
    expect(await found("850")).toEqual(["GROCER", "UPI REF 285000 TEA STALL"]);
    // text that is no amount is searched as text only, and an amount search stays inside the other filters
    expect(await found("rent")).toEqual(["RENT MAY"]);
    expect(await found("12 may")).toEqual([]);
    expect((await repo.listTransactions(db, { search: "285000", type: "DEPOSIT" })).total).toBe(1);

    expect(repo.amountSearched("2,85,000")).toEqual({ amount: "285000", whole: true });
    expect(repo.amountSearched("₹ 1,499.50")).toEqual({ amount: "1499.50", whole: false });
    expect(repo.amountSearched("−640")).toEqual({ amount: "640", whole: true });
    for (const text of ["", "rent", "12 may", "1.2.3", ".", "1e5", "--5", "5%"]) expect(repo.amountSearched(text)).toBeNull();
  });

  it("filters to the rows of several imports, and to a list of ids too long for a variable each", async () => {
    const a = await repo.createAccount(db, { name: "Card", institution: "Sample Bank", type: "credit_card", currency: "INR", country: "IN" });
    const batch = (filename: string) => repo.createImportBatch(db, { source: "generic", accountId: a.id, filename, sha256: filename, storedPath: null, rowCount: 2, params: {} });
    const [jan, feb, mar] = [await batch("jan.csv"), await batch("feb.csv"), await batch("mar.csv")];
    const now = new Date().toISOString();
    const rows = [jan, jan, feb, mar, null].map((b, k) => ({
      id: repo.newId(), accountId: a.id, type: "CARD_SPEND" as const, tradeDate: "2024-03-01", amount: D(k + 1),
      fees: D(0), taxes: D(0), currency: "INR", importBatchId: b?.id ?? null, sourceRowHash: `row-${k}`, createdAt: now,
    }));
    await repo.insertTransactions(db, rows);
    expect((await repo.listTransactions(db, { importBatchIds: [jan.id, mar.id] })).total).toBe(3);
    expect((await repo.listTransactions(db, { importBatchIds: [feb.id] })).total).toBe(1);
    expect((await repo.listTransactions(db, { importBatchIds: [] })).total).toBe(0);

    // more ids than SQLite takes variables: the rows named are still found, and no others
    const many = [...Array.from({ length: 33_000 }, () => repo.newId()), rows[0]!.id, rows[4]!.id];
    expect((await repo.listTransactions(db, { ids: many })).rows.map((r) => r.id).sort()).toEqual([rows[0]!.id, rows[4]!.id].sort());
  });

  it("says which rows are one side of a transfer, and where the other side is", async () => {
    const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Sample Broker", type: "broker", currency: "INR", country: "IN" });
    const txn = (accountId: string, type: "DEPOSIT" | "WITHDRAWAL", tradeDate: string) => repo.createTransaction(db, { accountId, type, tradeDate, amount: D(50000), fees: D(0), taxes: D(0), currency: "INR" });
    const out = await txn(bank.id, "WITHDRAWAL", "2024-04-02");
    const into = await txn(broker.id, "DEPOSIT", "2024-04-03");
    const alone = await txn(bank.id, "WITHDRAWAL", "2024-04-09");
    await repo.restoreTransferLinks(db, [{ id: repo.newId(), outTxnId: out.id, inTxnId: into.id, confidence: "manual", confirmed: true, note: null, createdAt: "2024-04-03T00:00:00.000Z" }]);

    expect(await repo.otherSidesOf(db, [out.id, alone.id])).toEqual([{ txnId: out.id, otherTxnId: into.id, otherAccountId: broker.id, way: "to" }]);
    expect(await repo.otherSidesOf(db, [into.id])).toEqual([{ txnId: into.id, otherTxnId: out.id, otherAccountId: bank.id, way: "from" }]);
    // both sides on one page: each is told of the other, once
    expect((await repo.otherSidesOf(db, [out.id, into.id])).map((s) => `${s.txnId} ${s.way} ${s.otherTxnId}`).sort()).toEqual([`${out.id} to ${into.id}`, `${into.id} from ${out.id}`].sort());
    expect(await repo.otherSidesOf(db, [alone.id])).toEqual([]);
    expect(await repo.otherSidesOf(db, [])).toEqual([]);
  });
});

describe("market data & settings", () => {
  it("upserts prices and fx, stores valuations and checkpoints", async () => {
    const i = await repo.createInstrument(db, { kind: "equity", name: "AAPL", symbol: "AAPL", currency: "USD", assetClass: "equity", geography: "us" });
    await repo.upsertPrices(db, [
      { instrumentId: i.id, date: "2024-01-02", price: D("185.64"), currency: "USD", source: "yahoo" },
      { instrumentId: i.id, date: "2024-01-03", price: D("184.25"), currency: "USD", source: "yahoo" },
    ]);
    await repo.upsertPrices(db, [{ instrumentId: i.id, date: "2024-01-03", price: D("184.30"), currency: "USD", source: "manual" }]);
    const p = await repo.pricesFor(db, i.id);
    expect(p).toHaveLength(2);
    expect(p[0]?.price.toFixed()).toBe("184.3");
    expect(p[0]?.source).toBe("manual");

    await repo.upsertFxRates(db, [{ base: "USD", quote: "INR", date: "2024-01-03", rate: D("83.21"), source: "frankfurter" }]);
    await repo.upsertFxRates(db, [{ base: "USD", quote: "INR", date: "2024-01-03", rate: D("83.25"), source: "rbi" }]);
    const fx = await repo.allFxRates(db);
    expect(fx).toHaveLength(1);
    expect(fx[0]?.rate.toFixed()).toBe("83.25");

    const a = await repo.createAccount(db, { name: "EPF", institution: "EPFO", type: "epf", currency: "INR", country: "IN" });
    const v = await repo.addValuation(db, { accountId: a.id, date: "2024-03-31", value: D("1234567.89"), currency: "INR", note: "passbook" });
    expect(v.instrumentId).toBeNull();
    expect((await repo.allValuations(db))[0]?.value.toFixed()).toBe("1234567.89");

    await repo.addCheckpoint(db, { accountId: a.id, date: "2024-03-31", kind: "balance", value: D(1234567.89), currency: "INR", source: "passbook" });
    expect(await repo.allCheckpoints(db)).toHaveLength(1);
  });

  it("settings merge with defaults", async () => {
    expect((await repo.getAppSettings(db)).baseCurrency).toBe("INR");
    const s = await repo.saveAppSettings(db, { staleDays: 3 });
    expect(s.staleDays).toBe(3);
    expect((await repo.getAppSettings(db)).esopVestedInNetWorth).toBe(true);
    const presets = await repo.saveImportPreset(db, { name: "HDFC XLS", accountId: null, mapping: { version: 1 } });
    expect((await repo.listImportPresets(db))[0]?.id).toBe(presets.id);
    await repo.saveImportPreset(db, { id: presets.id, name: "HDFC XLS v2", accountId: null, mapping: { version: 1 } });
    expect((await repo.listImportPresets(db))[0]?.name).toBe("HDFC XLS v2");
  });
});
