// Review: inferred splits from the broker's lots, and the demerger cost move.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { buildPositionBook } from "@/core/engine/positions";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { commitImport } from "@/core/importers/commit";
import type { HashedRow } from "@/core/importers/hash";
import type { CanonicalRow } from "@/core/importers/types";
import { reconstructHoldings } from "./reconstruct";

const trade = (i: number, type: "BUY" | "SELL", date: string, symbol: string, isin: string, qty: number, price: number): HashedRow => ({
  row: { tradeDate: date, type, amount: D(qty * price), quantity: D(qty), price: D(price), fees: D(0), taxes: D(0), currency: "INR", narration: `${type} ${qty} ${symbol} @ ${price} #${i}`, instrumentRef: { symbol, isin }, rowIndex: i, raw: { segment: "EQ" } } as CanonicalRow,
  hash: `inf-${i}-${symbol}`,
});

describe("a split no feed lists, when only part of the post-split units were sold", () => {
  it("is still inferred from the unit cost: 60 units after 1:20 on 3 bought, 20 sold, 40 held, no phantom purchase", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const gold = await repo.createInstrument(db, { name: "SAMPLEGOLD", symbol: "SAMPLEGOLD", isin: "INF000G01019", kind: "etf", currency: "INR", assetClass: "gold", geography: "india" });
    const ids = (ref: { symbol?: string }) => (ref.symbol === "SAMPLEGOLD" ? gold.id : null);
    await commitImport(db, { source: "zerodha_tradebook", accountId: broker.id, currency: "INR", filename: "tb.csv", sha256: "tb", storedPath: null, params: {}, checkpoint: null, instrumentIdFor: ids, fresh: [trade(0, "BUY", "2022-03-15", "SAMPLEGOLD", "INF000G01019", 1, 3000), trade(1, "BUY", "2022-03-15", "SAMPLEGOLD", "INF000G01019", 2, 3000), trade(2, "SELL", "2023-05-09", "SAMPLEGOLD", "INF000G01019", 20, 180)] });
    await repo.upsertPrices(db, [{ instrumentId: gold.id, date: "2022-03-15", price: D(151), currency: "INR", source: "yahoo" }]);
    // sold 20 of the 60 post-split units; 40 still held
    await commitImport(db, {
      source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: "tp.xlsx", sha256: "tp", storedPath: null, params: { period: { from: "2023-04-01", to: "2024-03-31" } }, checkpoint: null, fresh: [], instrumentIdFor: ids,
      lots: [{ instrumentId: gold.id, symbol: "SAMPLEGOLD", isin: "INF000G01019", section: "Equity - Long Term", entryDate: "2022-03-15", exitDate: "2023-05-09", quantity: D(20), buyValue: D(3000), sellValue: D(3600) }],
    });
    await reconstructHoldings(db, broker.id, "2026-10-29");
    const held = async () => buildPositionBook(await repo.allTransactions(db)).positions().find((p) => p.accountId === broker.id && p.instrumentId === gold.id)?.quantity.toFixed();
    expect(await held()).toBe("40");
    expect((await repo.allTransactions(db)).filter((t) => (t.raw as Record<string, unknown> | null)?.reconstructed && t.type === "BUY")).toEqual([]);
    close();
  });
});

describe("a split inferred from the broker's lots, then listed by the feed", () => {
  it("is applied once, not twice, when the feed later lists the same split on its real ex-date", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const gold = await repo.createInstrument(db, { name: "SAMPLEGOLD", symbol: "SAMPLEGOLD", isin: "INF000G01019", kind: "etf", currency: "INR", assetClass: "gold", geography: "india" });
    const ids = (ref: { symbol?: string }) => (ref.symbol === "SAMPLEGOLD" ? gold.id : null);
    // 2 units bought; after the 1:20 split 40 units, all sold
    await commitImport(db, { source: "zerodha_tradebook", accountId: broker.id, currency: "INR", filename: "tb2.csv", sha256: "tb2", storedPath: null, params: {}, checkpoint: null, instrumentIdFor: ids, fresh: [trade(10, "BUY", "2022-03-15", "SAMPLEGOLD", "INF000G01019", 2, 3000), trade(11, "SELL", "2023-05-09", "SAMPLEGOLD", "INF000G01019", 40, 180)] });
    await repo.upsertPrices(db, [{ instrumentId: gold.id, date: "2022-03-15", price: D(151), currency: "INR", source: "yahoo" }]);
    await commitImport(db, {
      source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: "tp2.xlsx", sha256: "tp2", storedPath: null, params: { period: { from: "2023-04-01", to: "2024-03-31" } }, checkpoint: null, fresh: [], instrumentIdFor: ids,
      lots: [{ instrumentId: gold.id, symbol: "SAMPLEGOLD", isin: "INF000G01019", section: "Equity - Long Term", entryDate: "2022-03-15", exitDate: "2023-05-09", quantity: D(40), buyValue: D(6000), sellValue: D(7200) }],
    });
    await reconstructHoldings(db, broker.id, "2026-10-29");
    expect((await repo.allCorporateActions(db)).map((c) => c.source)).toEqual(["broker_lots"]);
    const held = async (asOf: string) => buildPositionBook(await repo.allTransactions(db), asOf).positions().find((p) => p.accountId === broker.id && p.instrumentId === gold.id)?.quantity.toFixed();
    expect(await held("2022-12-01")).toBe("40");
    // months later Yahoo fixes its data and lists the 1:20 split on its real ex-date
    await repo.upsertCorporateActions(db, gold.id, "yahoo", [{ date: "2022-11-18", ratio: "20:1" }]);
    await reconstructHoldings(db, broker.id, "2026-10-30");
    expect(await held("2022-12-01")).toBe("40");
    close();
  });
});

describe("a demerger when part of the parent's holding still holds its child shares", () => {
  it("the cost moved out of a parent lot goes to child units, never into thin air", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const rel = await repo.createInstrument(db, { name: "SAMPLEOIL", symbol: "SAMPLEOIL", isin: "INE000R01011", kind: "equity", currency: "INR", assetClass: "equity", geography: "india" });
    const jfs = await repo.createInstrument(db, { name: "SAMPLEFIN", symbol: "SAMPLEFIN", isin: "INE000J01011", kind: "equity", currency: "INR", assetClass: "equity", geography: "india" });
    const ids = (ref: { symbol?: string }) => (ref.symbol === "SAMPLEOIL" ? rel.id : ref.symbol === "SAMPLEFIN" ? jfs.id : null);
    // two parent lots; after the demerger the first lot and its child shares are sold, the second lot and its 10 child shares are kept
    await commitImport(db, { source: "zerodha_tradebook", accountId: broker.id, currency: "INR", filename: "tb3.csv", sha256: "tb3", storedPath: null, params: {}, checkpoint: null, instrumentIdFor: ids, fresh: [
      trade(20, "BUY", "2018-09-04", "SAMPLEOIL", "INE000R01011", 30, 1000),
      trade(21, "BUY", "2019-02-05", "SAMPLEOIL", "INE000R01011", 10, 1200),
      trade(22, "SELL", "2021-06-15", "SAMPLEFIN", "INE000J01011", 30, 120),
      trade(23, "SELL", "2021-06-22", "SAMPLEOIL", "INE000R01011", 30, 1400),
    ] });
    await repo.upsertPrices(db, [{ instrumentId: jfs.id, date: "2020-11-23", price: D(110), currency: "INR", source: "yahoo" }]);
    await commitImport(db, { source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: "tp3.xlsx", sha256: "tp3", storedPath: null, params: { period: { from: "2021-04-01", to: "2022-03-31" } }, checkpoint: null, fresh: [], instrumentIdFor: ids, lots: [
      { instrumentId: jfs.id, symbol: "SAMPLEFIN", isin: "INE000J01011", section: "Equity - Long Term", entryDate: "2018-09-04", exitDate: "2021-06-15", quantity: D(30), buyValue: D(3000), sellValue: D(3600) },
      { instrumentId: rel.id, symbol: "SAMPLEOIL", isin: "INE000R01011", section: "Equity - Long Term", entryDate: "2018-09-04", exitDate: "2021-06-22", quantity: D(30), buyValue: D(27000), sellValue: D(42000) },
    ] });
    await reconstructHoldings(db, broker.id, "2026-10-29");
    const book = buildPositionBook(await repo.allTransactions(db), "2026-10-29");
    const relLeft = book.get(`${broker.id}|${rel.id}`);
    const jfsLeft = book.get(`${broker.id}|${jfs.id}`);
    // the second lot paid 12,000: whatever part of it moved, the two holdings together still carry it
    expect(relLeft!.costNative.plus(jfsLeft?.costNative ?? D(0)).toFixed(2)).toBe("12000.00");
    close();
  });
});
