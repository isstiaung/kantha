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
