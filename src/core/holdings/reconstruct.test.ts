import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { buildPositionBook } from "@/core/engine/positions";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { commitImport } from "@/core/importers/commit";
import type { HashedRow } from "@/core/importers/hash";
import type { CanonicalRow } from "@/core/importers/types";
import { accountsAffectedBySplits, couponFromSymbol, parseSplitRatio, reconstructAfterSplits, reconstructHoldings, RECONSTRUCTION_SOURCE, unitCostFromEvidence, unitsAfterSplit } from "./reconstruct";

const trade = (i: number, type: "BUY" | "SELL", date: string, symbol: string, isin: string, qty: number, price: number): HashedRow => ({
  row: { tradeDate: date, type, amount: D(qty * price), quantity: D(qty), price: D(price), fees: D(0), taxes: D(0), currency: "INR", narration: `${type} ${qty} ${symbol} @ ${price} #${i}`, instrumentRef: { symbol, isin }, rowIndex: i, raw: { segment: "EQ" } } as CanonicalRow,
  hash: `tb-${i}`,
});

async function setup() {
  const { db, close } = await testDb();
  const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
  const rel = await repo.createInstrument(db, { name: "SAMPLEOIL", symbol: "SAMPLEOIL", isin: "INE000R01011", kind: "equity", currency: "INR", assetClass: "equity", geography: "india" });
  const sgb = await repo.createInstrument(db, { name: "SGBDEC30I", symbol: "SGBDEC30I", isin: "IN0000000030", kind: "sgb", currency: "INR", assetClass: "gold", geography: "india" });
  const ncd = await repo.createInstrument(db, { name: "1200SFL28", symbol: "1200SFL28", isin: "INE000T07012", kind: "bond", currency: "INR", assetClass: "debt", geography: "india" });
  return { db, close, broker, rel, sgb, ncd };
}
const held = async (db: Awaited<ReturnType<typeof testDb>>["db"], accountId: string, instrumentId: string, asOf?: string) =>
  buildPositionBook(await repo.allTransactions(db), asOf).positions().find((p) => p.accountId === accountId && p.instrumentId === instrumentId)?.quantity.toFixed() ?? "0";

describe("reconstruction from the broker's reports", () => {
  it("books a bonus lot the tradebook never had, from the sold lot's zero cost, so the sale is no longer oversold", async () => {
    const { db, close, broker, rel } = await setup();
    const ids = (ref: { symbol?: string }) => (ref.symbol === "SAMPLEOIL" ? rel.id : null);
    // bought 50, got 50 more as a 1:1 bonus (no trade), sold 65
    await commitImport(db, { source: "zerodha_tradebook", accountId: broker.id, currency: "INR", filename: "tb.csv", sha256: "tb", storedPath: null, params: {}, checkpoint: null, instrumentIdFor: ids, fresh: [trade(0, "BUY", "2023-08-08", "SAMPLEOIL", "INE000R01011", 50, 2900), trade(1, "SELL", "2024-03-12", "SAMPLEOIL", "INE000R01011", 65, 1250)] });
    expect(await held(db, broker.id, rel.id)).toBe("-15");
    await commitImport(db, { source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: "taxpnl.xlsx", sha256: "tp", storedPath: null, params: { period: { from: "2023-04-01", to: "2024-03-31" } }, checkpoint: null, fresh: [], instrumentIdFor: ids, lots: [
      { instrumentId: rel.id, symbol: "SAMPLEOIL", isin: "INE000R01011", section: "Equity - Short Term", entryDate: "2023-08-08", exitDate: "2024-03-12", quantity: D(50), buyValue: D(145000), sellValue: D(62500) },
      { instrumentId: rel.id, symbol: "SAMPLEOIL", isin: "INE000R01011", section: "Equity - Short Term", entryDate: "2024-02-10", exitDate: "2024-03-12", quantity: D(15), buyValue: D(0), sellValue: D(18750) },
    ] });
    const r = await reconstructHoldings(db, broker.id, "2026-10-29");
    expect([r.created, r.fromLots, r.fromIncome]).toEqual([1, 1, 0]);
    expect(r.lines[0]).toMatch(/SAMPLEOIL: 15 units received at no cost on 10 Feb 2024 .*, sold 12 Mar 2024\./);
    expect(await held(db, broker.id, rel.id)).toBe("0");
    const batch = (await repo.listImportBatches(db)).find((b) => b.source === RECONSTRUCTION_SOURCE)!;
    const rows = (await repo.listTransactions(db, { importBatchId: batch.id }, { limit: 10, offset: 0 })).rows;
    expect(rows.map((t) => [t.type, t.quantity!.toFixed(), t.amount.toFixed(), (t.raw as Record<string, unknown>).reconstructed])).toEqual([["BONUS", "15", "0", "tradewise_exit"]]);
    // running again replaces the batch, never doubles it; the real BUY arriving later makes it unnecessary
    await reconstructHoldings(db, broker.id, "2026-10-29");
    expect((await repo.listImportBatches(db)).filter((b) => b.source === RECONSTRUCTION_SOURCE)).toHaveLength(1);
    expect(await held(db, broker.id, rel.id)).toBe("0");
    close();
  });

  it("books bonds and an SGB from the interest they paid, at the face value and issue price the evidence implies", async () => {
    const { db, close, broker, sgb, ncd } = await setup();
    const line = (kind: "INTEREST", instrumentId: string, symbol: string, isin: string, date: string, qty: number, perUnit: string) => ({ kind, instrumentId, symbol, isin, date, quantity: D(qty), perUnit: D(perUnit), amount: D(perUnit).times(qty), currency: "INR" });
    await commitImport(db, { source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: "taxpnl.xlsx", sha256: "tp", storedPath: null, params: { period: { from: "2025-04-01", to: "2026-03-31" } }, checkpoint: null, fresh: [], reportedIncome: [
      line("INTEREST", sgb.id, "SGBDEC30I", "IN0000000030", "2025-07-15", 40, "62.5"),
      line("INTEREST", sgb.id, "SGBDEC30I", "IN0000000030", "2026-01-15", 40, "62.5"),
      line("INTEREST", ncd.id, "1200SFL28", "INE000T07012", "2025-10-01", 7, "98.63"),
      line("INTEREST", ncd.id, "1200SFL28", "INE000T07012", "2025-11-01", 7, "101.92"),
      line("INTEREST", ncd.id, "1200SFL28", "INE000T07012", "2025-12-01", 7, "98.63"),
    ] });
    const r = await reconstructHoldings(db, broker.id, "2026-10-29");
    expect([r.created, r.fromLots, r.fromIncome]).toEqual([2, 0, 2]);
    expect(await held(db, broker.id, sgb.id)).toBe("40");
    expect(await held(db, broker.id, ncd.id)).toBe("7");
    const rows = (await repo.allTransactions(db)).filter((t) => (t.raw as Record<string, unknown> | null)?.reconstructed === "income_quantity");
    const bySym = new Map(rows.map((t) => [t.narration!.match(/\d+ (\S+) bought by/)![1], t]));
    // bought from the account's cash (a BUY), held from the day before the first record date
    expect(bySym.get("SGBDEC30I")!.type).toBe("BUY");
    expect(bySym.get("SGBDEC30I")!.price!.toFixed()).toBe("5000"); // 62.5 × 2 / 2.5%
    expect(bySym.get("SGBDEC30I")!.tradeDate).toBe("2025-07-14");
    expect(bySym.get("1200SFL28")!.price!.toFixed()).toBe("10000"); // 98.63 for 30 days at 12%
    expect(bySym.get("1200SFL28")!.amount.toFixed()).toBe("70000");
    close();
  });

  it("reads coupons from symbols and falls back to the market price, then zero", async () => {
    expect(couponFromSymbol("1200SFL28")!.toFixed()).toBe("12");
    expect(couponFromSymbol("725GS2029")!.toFixed()).toBe("7.25");
    expect(couponFromSymbol("SGBDEC30I")!.toFixed()).toBe("2.5");
    expect(couponFromSymbol("SAMPLEOIL")).toBeNull();
    const eq = { id: "e", kind: "equity", symbol: "SAMPLEOIL", isin: "INE000R01011", name: "Sample Oil" } as never;
    expect(await unitCostFromEvidence(eq, [], "2024-02-10", () => D(1300))).toMatchObject({ cost: D(1300) });
    expect((await unitCostFromEvidence(eq, [], "2024-02-10", () => null)).cost.toFixed()).toBe("0");
  });
});


describe("splits the price feed reported", () => {
  const POWER = { name: "SAMPLEPOWER", symbol: "SAMPLEPOWER", isin: "INE000P01013", kind: "equity" as const, currency: "INR", assetClass: "equity" as const, geography: "india" as const };
  const tradebook = (db: Awaited<ReturnType<typeof testDb>>["db"], accountId: string, ids: (ref: { symbol?: string; isin?: string }) => string | null, fresh: HashedRow[], sha = "tb") =>
    commitImport(db, { source: "zerodha_tradebook", accountId, currency: "INR", filename: `${sha}.csv`, sha256: sha, storedPath: null, params: {}, checkpoint: null, instrumentIdFor: ids, fresh });
  const taxpnl = (db: Awaited<ReturnType<typeof testDb>>["db"], accountId: string, ids: (ref: { symbol?: string; isin?: string }) => string | null, lots: NonNullable<Parameters<typeof commitImport>[1]["lots"]>, period = { from: "2023-04-01", to: "2024-03-31" }) =>
    commitImport(db, { source: "zerodha_taxpnl", accountId, currency: "INR", filename: `taxpnl-${period.from}.xlsx`, sha256: `tp-${period.from}`, storedPath: null, params: { period }, checkpoint: null, fresh: [], instrumentIdFor: ids, lots });
  const splitRows = async (db: Awaited<ReturnType<typeof testDb>>["db"]) => (await repo.allTransactions(db)).filter((t) => (t.raw as Record<string, unknown> | null)?.reconstructed === "split").map((t) => ({ date: t.tradeDate, qty: t.quantity!.toFixed(), type: t.type }));

  it("reads ratios as the feed publishes them and rounds whole-unit instruments down", () => {
    expect(parseSplitRatio("5:1")!.toFixed()).toBe("5");
    expect(parseSplitRatio("3:2")!.toFixed()).toBe("1.5");
    expect(parseSplitRatio("1:10")!.toFixed()).toBe("0.1");
    expect(parseSplitRatio("1097/1000")!.toFixed()).toBe("1.097");
    expect(parseSplitRatio("0:1")).toBeNull();
    expect(parseSplitRatio("five for one")).toBeNull();
    const indian = { kind: "equity", currency: "INR", isin: "INE000A01011" };
    expect(unitsAfterSplit(D(151), D("1.5"), indian).toFixed()).toBe("226");
    expect(unitsAfterSplit(D(155), D("0.1"), indian).toFixed()).toBe("15");
    expect(unitsAfterSplit(D("10.5"), D(2), { kind: "mf", currency: "INR" }).toFixed()).toBe("21");
    // a US broker keeps fractional shares: nothing is paid out in cash
    expect(unitsAfterSplit(D("0.37"), D(10), { kind: "equity", currency: "USD", isin: "US0378331005" }).toFixed()).toBe("3.7");
  });

  it("multiplies what was held the day before a split and leaves a later buy alone (4:1)", async () => {
    const { db, close, broker } = await setup();
    const power = await repo.createInstrument(db, POWER);
    const ids = (ref: { symbol?: string }) => (ref.symbol === "SAMPLEPOWER" ? power.id : null);
    await tradebook(db, broker.id, ids, [trade(0, "BUY", "2022-02-09", "SAMPLEPOWER", POWER.isin, 120, 80), trade(1, "BUY", "2025-04-08", "SAMPLEPOWER", POWER.isin, 10, 150)]);
    await repo.upsertCorporateActions(db, power.id, "yahoo", [{ date: "2024-08-06", ratio: "4:1" }]);
    const r = await reconstructHoldings(db, broker.id, "2026-10-29");
    expect([r.fromSplits, r.fromLots, r.fromIncome]).toEqual([1, 0, 0]);
    expect(await splitRows(db)).toEqual([{ date: "2024-08-06", qty: "360", type: "SPLIT" }]);
    expect(await held(db, broker.id, power.id, "2024-08-05")).toBe("120");
    expect(await held(db, broker.id, power.id, "2024-08-06")).toBe("480");
    expect(await held(db, broker.id, power.id)).toBe("490");
    expect(r.lines[0]).toContain("120 units held became 480");
    // the row carries the evidence and is an assumption the Reconcile page lists
    const row = (await repo.allTransactions(db)).find((t) => t.type === "SPLIT")!;
    expect(row.narration).toContain("split 4:1 on 2024-08-06 (price feed; booked as a sub-division: each lot keeps its cost and purchase date");
    expect(row.amount.isZero()).toBe(true);
    close();
  });

  it("a bonus the feed reports as 2:1 and the Tax P&L lists as a sold zero-cost lot is booked once (1:1)", async () => {
    const { db, close, broker, rel } = await setup();
    const ids = (ref: { symbol?: string }) => (ref.symbol === "SAMPLEOIL" ? rel.id : null);
    await tradebook(db, broker.id, ids, [trade(0, "BUY", "2023-08-08", "SAMPLEOIL", "INE000R01011", 50, 2900), trade(1, "SELL", "2024-03-12", "SAMPLEOIL", "INE000R01011", 65, 1250)]);
    await repo.upsertCorporateActions(db, rel.id, "yahoo", [{ date: "2024-02-12", ratio: "2:1" }]);
    await taxpnl(db, broker.id, ids, [
      { instrumentId: rel.id, symbol: "SAMPLEOIL", isin: "INE000R01011", section: "Equity - Short Term", entryDate: "2023-08-08", exitDate: "2024-03-12", quantity: D(50), buyValue: D(145000), sellValue: D(62500) },
      // the bonus lot, dated by its credit two days after the ex-date
      { instrumentId: rel.id, symbol: "SAMPLEOIL", isin: "INE000R01011", section: "Equity - Short Term", entryDate: "2024-02-14", exitDate: "2024-03-12", quantity: D(15), buyValue: D(0), sellValue: D(18750) },
    ]);
    const r = await reconstructHoldings(db, broker.id, "2026-10-29");
    expect([r.fromSplits, r.fromLots, r.fromIncome]).toEqual([1, 0, 0]);
    // a bonus, as the Tax P&L shows it: a lot of its own, at no cost, dated by its allotment
    expect(await splitRows(db)).toEqual([{ date: "2024-02-14", qty: "50", type: "BONUS" }]);
    expect(await held(db, broker.id, rel.id)).toBe("35");
    close();
  });

  it("a bonus listed as its own lot leaves the original lots unadjusted: a second lot the tradebook lacks is still booked", async () => {
    const { db, close, broker, rel } = await setup();
    const ids = (ref: { symbol?: string }) => (ref.symbol === "SAMPLEOIL" ? rel.id : null);
    await tradebook(db, broker.id, ids, [trade(0, "BUY", "2021-07-06", "SAMPLEOIL", "INE000R01011", 50, 1300), trade(1, "SELL", "2024-03-12", "SAMPLEOIL", "INE000R01011", 100, 1250), trade(2, "SELL", "2024-03-19", "SAMPLEOIL", "INE000R01011", 10, 1200)]);
    await repo.upsertCorporateActions(db, rel.id, "yahoo", [{ date: "2024-02-12", ratio: "2:1" }]);
    await taxpnl(db, broker.id, ids, [
      // the original lot, in its own (pre-bonus) units, and the bonus as a lot of its own two days BEFORE the ex-date (as Zerodha dates it)
      { instrumentId: rel.id, symbol: "SAMPLEOIL", isin: "INE000R01011", section: "Equity - Long Term", entryDate: "2021-07-06", exitDate: "2024-03-12", quantity: D(50), buyValue: D(65000), sellValue: D(62500) },
      { instrumentId: rel.id, symbol: "SAMPLEOIL", isin: "INE000R01011", section: "Equity - Short Term", entryDate: "2024-02-10", exitDate: "2024-03-12", quantity: D(50), buyValue: D(0), sellValue: D(62500) },
      // ten more units of the same purchase the tradebook never listed, sold later
      { instrumentId: rel.id, symbol: "SAMPLEOIL", isin: "INE000R01011", section: "Equity - Long Term", entryDate: "2021-07-06", exitDate: "2024-03-19", quantity: D(10), buyValue: D(13000), sellValue: D(12000) },
    ]);
    const r = await reconstructHoldings(db, broker.id, "2026-10-29");
    expect([r.fromSplits, r.fromLots]).toEqual([1, 1]);
    const buy = (await repo.allTransactions(db)).find((t) => t.type === "BUY" && (t.raw as Record<string, unknown> | null)?.reconstructed === "tradewise_exit")!;
    expect([buy.tradeDate, buy.quantity!.toFixed(), buy.amount.toFixed()]).toEqual(["2021-07-06", "10", "13000"]);
    // 50 bought and 10 reconstructed were held the day before: a 60-unit bonus; the report's original lots stay in their own units
    expect(await splitRows(db)).toEqual([{ date: "2024-02-10", qty: "60", type: "BONUS" }]);
    expect(await held(db, broker.id, rel.id)).toBe("10"); // 60 + 60 − 100 − 10
    close();
  });

  it("a bonus credited two weeks after the ex-date (the old regime) still meets its split", async () => {
    const { db, close, broker, rel } = await setup();
    const ids = (ref: { symbol?: string }) => (ref.symbol === "SAMPLEOIL" ? rel.id : null);
    await tradebook(db, broker.id, ids, [trade(0, "BUY", "2015-06-02", "SAMPLEOIL", "INE000R01011", 10, 1400), trade(1, "SELL", "2016-01-12", "SAMPLEOIL", "INE000R01011", 20, 900)]);
    await repo.upsertCorporateActions(db, rel.id, "yahoo", [{ date: "2015-09-08", ratio: "2:1" }]);
    await taxpnl(db, broker.id, ids, [{ instrumentId: rel.id, symbol: "SAMPLEOIL", isin: "INE000R01011", section: "Equity - Short Term", entryDate: "2015-09-22", exitDate: "2016-01-12", quantity: D(10), buyValue: D(0), sellValue: D(9000) }], { from: "2015-04-01", to: "2016-03-31" });
    const r = await reconstructHoldings(db, broker.id, "2026-10-29");
    expect([r.fromSplits, r.fromLots]).toEqual([1, 0]);
    expect(await held(db, broker.id, rel.id)).toBe("0");
    close();
  });

  it("a lot sold after a split is reported in post-split units: the ledger's buy, multiplied, covers it", async () => {
    const { db, close, broker } = await setup();
    const power = await repo.createInstrument(db, POWER);
    const ids = (ref: { symbol?: string }) => (ref.symbol === "SAMPLEPOWER" ? power.id : null);
    await tradebook(db, broker.id, ids, [trade(0, "BUY", "2023-05-16", "SAMPLEPOWER", POWER.isin, 100, 500), trade(1, "SELL", "2025-01-14", "SAMPLEPOWER", POWER.isin, 500, 150)]);
    await repo.upsertCorporateActions(db, power.id, "yahoo", [{ date: "2024-08-06", ratio: "5:1" }]);
    await taxpnl(db, broker.id, ids, [{ instrumentId: power.id, symbol: "SAMPLEPOWER", isin: POWER.isin, section: "Equity - Long Term", entryDate: "2023-05-16", exitDate: "2025-01-14", quantity: D(500), buyValue: D(50000), sellValue: D(75000) }], { from: "2024-04-01", to: "2025-03-31" });
    const r = await reconstructHoldings(db, broker.id, "2026-10-29");
    expect([r.fromSplits, r.fromLots, r.fromIncome]).toEqual([1, 0, 0]);
    expect(await held(db, broker.id, power.id)).toBe("0");
    // and when the tradebook lacks the buy, the lot is booked in the units of its entry date so the split multiplies it, not twice
    const other = await repo.createAccount(db, { name: "Other demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    await tradebook(db, other.id, ids, [trade(5, "SELL", "2025-01-14", "SAMPLEPOWER", POWER.isin, 500, 150)], "tb2");
    await taxpnl(db, other.id, ids, [{ instrumentId: power.id, symbol: "SAMPLEPOWER", isin: POWER.isin, section: "Equity - Long Term", entryDate: "2023-05-16", exitDate: "2025-01-14", quantity: D(500), buyValue: D(50000), sellValue: D(75000) }], { from: "2024-04-01", to: "2025-03-31" });
    const r2 = await reconstructHoldings(db, other.id, "2026-10-29");
    expect([r2.fromSplits, r2.fromLots]).toEqual([1, 1]);
    const buy = (await repo.allTransactions(db)).find((t) => t.accountId === other.id && t.type === "BUY")!;
    expect([buy.tradeDate, buy.quantity!.toFixed(), buy.amount.toFixed(), buy.price!.toFixed()]).toEqual(["2023-05-16", "100", "50000", "500"]);
    expect(await held(db, other.id, power.id, "2024-08-06")).toBe("500");
    expect(await held(db, other.id, power.id)).toBe("0");
    close();
  });

  it("a reverse split takes units away and a 3:2 bonus drops the fractional entitlement", async () => {
    const { db, close, broker } = await setup();
    const a = await repo.createInstrument(db, { ...POWER, name: "A", symbol: "A", isin: "INE000A01011" });
    const b = await repo.createInstrument(db, { ...POWER, name: "B", symbol: "B", isin: "INE000B01019" });
    const ids = (ref: { symbol?: string }) => (ref.symbol === "A" ? a.id : ref.symbol === "B" ? b.id : null);
    await tradebook(db, broker.id, ids, [trade(0, "BUY", "2022-01-10", "A", "INE000A01011", 155, 10), trade(1, "BUY", "2022-01-10", "B", "INE000B01019", 151, 10)]);
    await repo.upsertCorporateActions(db, a.id, "yahoo", [{ date: "2023-05-05", ratio: "1:10" }]);
    await repo.upsertCorporateActions(db, b.id, "yahoo", [{ date: "2023-05-05", ratio: "3:2" }]);
    const r = await reconstructHoldings(db, broker.id, "2026-10-29");
    expect(r.fromSplits).toBe(2);
    expect(await held(db, broker.id, a.id)).toBe("15");
    expect(await held(db, broker.id, b.id)).toBe("226");
    const rows = await splitRows(db);
    expect(rows.map((x) => x.qty).sort()).toEqual(["-140", "75"]);
    expect(r.lines.find((l) => l.startsWith("A:"))).toContain("the fractional 0.5 unit is paid in cash");
    close();
  });

  it("a split before the first buy, after the as-of date, or already in the ledger books nothing", async () => {
    const { db, close, broker } = await setup();
    const power = await repo.createInstrument(db, POWER);
    const ids = (ref: { symbol?: string }) => (ref.symbol === "SAMPLEPOWER" ? power.id : null);
    await tradebook(db, broker.id, ids, [trade(0, "BUY", "2023-05-16", "SAMPLEPOWER", POWER.isin, 100, 500)]);
    await repo.upsertCorporateActions(db, power.id, "yahoo", [{ date: "2019-07-08", ratio: "2:1" }, { date: "2027-01-04", ratio: "5:1" }]);
    expect((await reconstructHoldings(db, broker.id, "2026-10-29")).fromSplits).toBe(0);
    // the user entered the split by hand (a CAS listed it): the feed's copy is already booked
    await repo.upsertCorporateActions(db, power.id, "yahoo", [{ date: "2024-08-06", ratio: "5:1" }]);
    await commitImport(db, { source: "generic_csv", accountId: broker.id, currency: "INR", filename: "manual.csv", sha256: "m", storedPath: null, params: {}, checkpoint: null, instrumentIdFor: ids, fresh: [
      { row: { tradeDate: "2024-08-07", type: "SPLIT", amount: D(0), quantity: D(400), fees: D(0), taxes: D(0), currency: "INR", narration: "Split 5:1", instrumentRef: { symbol: "SAMPLEPOWER", isin: POWER.isin }, rowIndex: 0, raw: {} } as CanonicalRow, hash: "manual-0" },
    ] });
    const r = await reconstructHoldings(db, broker.id, "2026-10-29");
    expect(r.fromSplits).toBe(0);
    expect(await held(db, broker.id, power.id)).toBe("500");
    close();
  });

  it("units a dividend proved before a split are multiplied by it, and a dividend after it on the multiplied units adds nothing", async () => {
    const { db, close, broker } = await setup();
    const power = await repo.createInstrument(db, POWER);
    const ids = (ref: { symbol?: string }) => (ref.symbol === "SAMPLEPOWER" ? power.id : null);
    await repo.upsertCorporateActions(db, power.id, "yahoo", [{ date: "2024-03-01", ratio: "5:1" }]);
    await commitImport(db, { source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: "tp.xlsx", sha256: "tp", storedPath: null, params: { period: { from: "2023-04-01", to: "2024-03-31" } }, checkpoint: null, fresh: [], instrumentIdFor: ids, reportedIncome: [
      { kind: "DIVIDEND", date: "2023-06-01", instrumentId: power.id, symbol: "SAMPLEPOWER", isin: POWER.isin, quantity: D(100), perUnit: D(1), amount: D(100), currency: "INR" },
      { kind: "DIVIDEND", date: "2024-06-01", instrumentId: power.id, symbol: "SAMPLEPOWER", isin: POWER.isin, quantity: D(500), perUnit: D(1), amount: D(500), currency: "INR" },
    ] });
    const r = await reconstructHoldings(db, broker.id, "2026-10-29");
    expect([r.fromIncome, r.fromSplits]).toEqual([1, 1]);
    expect(await held(db, broker.id, power.id, "2024-02-29")).toBe("100");
    expect(await held(db, broker.id, power.id)).toBe("500");
    close();
  });

  it("successive dividends on a growing holding book each shortfall once (no pending double count)", async () => {
    const { db, close, broker } = await setup();
    const power = await repo.createInstrument(db, POWER);
    const ids = (ref: { symbol?: string }) => (ref.symbol === "SAMPLEPOWER" ? power.id : null);
    const div = (date: string, qty: number) => ({ kind: "DIVIDEND" as const, date, instrumentId: power.id, symbol: "SAMPLEPOWER", isin: POWER.isin, quantity: D(qty), perUnit: D(1), amount: D(qty), currency: "INR" });
    await commitImport(db, { source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: "tp.xlsx", sha256: "tp", storedPath: null, params: { period: { from: "2023-04-01", to: "2024-03-31" } }, checkpoint: null, fresh: [], instrumentIdFor: ids, reportedIncome: [div("2023-06-01", 100), div("2023-09-01", 100), div("2023-12-01", 300)] });
    const r = await reconstructHoldings(db, broker.id, "2026-10-29");
    expect(r.fromIncome).toBe(2);
    expect(await held(db, broker.id, power.id)).toBe("300");
    close();
  });

  it("re-runs are idempotent and keep the user's edit to a split row", async () => {
    const { db, close, broker } = await setup();
    const power = await repo.createInstrument(db, POWER);
    const ids = (ref: { symbol?: string }) => (ref.symbol === "SAMPLEPOWER" ? power.id : null);
    await tradebook(db, broker.id, ids, [trade(0, "BUY", "2022-02-09", "SAMPLEPOWER", POWER.isin, 120, 80)]);
    await repo.upsertCorporateActions(db, power.id, "yahoo", [{ date: "2024-08-06", ratio: "4:1" }]);
    await reconstructHoldings(db, broker.id, "2026-10-29");
    await reconstructHoldings(db, broker.id, "2026-10-29");
    expect((await repo.listImportBatches(db)).filter((b) => b.source === RECONSTRUCTION_SOURCE)).toHaveLength(1);
    expect(await held(db, broker.id, power.id)).toBe("480");
    const row = (await repo.allTransactions(db)).find((t) => t.type === "SPLIT")!;
    await repo.updateTransaction(db, row.id, { quantity: D(359), notes: "one unit went to the fractional pool" });
    await reconstructHoldings(db, broker.id, "2026-10-29");
    const again = (await repo.allTransactions(db)).find((t) => t.type === "SPLIT")!;
    expect([again.quantity!.toFixed(), again.notes]).toEqual(["359", "one unit went to the fractional pool"]);
    close();
  });

  it("after a refresh, only the accounts that hold a split instrument are rebuilt", async () => {
    const { db, close, broker, rel } = await setup();
    const power = await repo.createInstrument(db, POWER);
    const other = await repo.createAccount(db, { name: "Second demat", institution: "Upstox", type: "broker", currency: "INR", country: "IN" });
    const ids = (ref: { symbol?: string }) => (ref.symbol === "SAMPLEPOWER" ? power.id : ref.symbol === "SAMPLEOIL" ? rel.id : null);
    await tradebook(db, broker.id, ids, [trade(0, "BUY", "2022-02-09", "SAMPLEPOWER", POWER.isin, 120, 80)]);
    await tradebook(db, other.id, ids, [trade(1, "BUY", "2022-02-09", "SAMPLEOIL", "INE000R01011", 5, 1200)], "tb2");
    expect(await accountsAffectedBySplits(db)).toEqual([]);
    await repo.upsertCorporateActions(db, power.id, "yahoo", [{ date: "2024-08-06", ratio: "4:1" }]);
    expect(await accountsAffectedBySplits(db)).toEqual([broker.id]);
    const results = await reconstructAfterSplits(db, "2026-10-29");
    expect(results.map((r) => r.fromSplits)).toEqual([1]);
    expect((await repo.listImportBatches(db)).filter((b) => b.source === RECONSTRUCTION_SOURCE).map((b) => b.accountId)).toEqual([broker.id]);
    close();
  });

  it("deleting the import that held the pre-split units drops the reconstruction; what the remaining evidence supports comes back on the next run", async () => {
    const { db, close, broker } = await setup();
    const power = await repo.createInstrument(db, POWER);
    const ids = (ref: { symbol?: string }) => (ref.symbol === "SAMPLEPOWER" ? power.id : null);
    const tb = await tradebook(db, broker.id, ids, [trade(0, "BUY", "2022-02-09", "SAMPLEPOWER", POWER.isin, 120, 80)]);
    await repo.upsertCorporateActions(db, power.id, "yahoo", [{ date: "2024-08-06", ratio: "4:1" }]);
    await reconstructHoldings(db, broker.id, "2026-10-29");
    expect(await held(db, broker.id, power.id)).toBe("480");
    const { deleteImport } = await import("@/core/importers/commit");
    await deleteImport(db, tb.batchId);
    expect((await repo.listImportBatches(db)).filter((b) => b.source === RECONSTRUCTION_SOURCE)).toHaveLength(0);
    expect(await held(db, broker.id, power.id)).toBe("0");
    expect((await reconstructHoldings(db, broker.id, "2026-10-29")).created).toBe(0);
    close();
  });

  it("stores each feed split once and never overwrites one already stored", async () => {
    const { db, close, rel } = await setup();
    expect(await repo.upsertCorporateActions(db, rel.id, "yahoo", [{ date: "2024-02-12", ratio: "2:1" }, { date: "2015-09-08", ratio: "2:1" }])).toBe(2);
    expect(await repo.upsertCorporateActions(db, rel.id, "yahoo", [{ date: "2024-02-12", ratio: "3:1" }, { date: "2000-01-03", ratio: "2:1" }])).toBe(1);
    expect((await repo.allCorporateActions(db)).map((c) => `${c.date} ${c.ratio}`)).toEqual(["2000-01-03 2:1", "2015-09-08 2:1", "2024-02-12 2:1"]);
    close();
  });

  it("a split no feed lists is read from the sold lots: 20 units for the money 2 units cost (1:10), never a second purchase", async () => {
    const { db, close, broker } = await setup();
    const gold = await repo.createInstrument(db, { name: "SAMPLEGOLD", symbol: "SAMPLEGOLD", isin: "INF000G01019", kind: "etf", currency: "INR", assetClass: "gold", geography: "india" });
    const ids = (ref: { symbol?: string }) => (ref.symbol === "SAMPLEGOLD" ? gold.id : null);
    await tradebook(db, broker.id, ids, [trade(0, "BUY", "2021-09-07", "SAMPLEGOLD", "INF000G01019", 2, 4000), trade(1, "SELL", "2022-10-11", "SAMPLEGOLD", "INF000G01019", 20, 520)]);
    // the feed's prices are already in post-split units at the entry (it adjusted for a split it does not list)
    await repo.upsertPrices(db, [{ instrumentId: gold.id, date: "2021-09-07", price: D("401"), currency: "INR", source: "yahoo" }]);
    await taxpnl(db, broker.id, ids, [
      { instrumentId: gold.id, symbol: "SAMPLEGOLD", isin: "INF000G01019", section: "Equity - Long Term", entryDate: "2021-09-07", exitDate: "2022-10-11", quantity: D(2), buyValue: D(800), sellValue: D(1040) },
      { instrumentId: gold.id, symbol: "SAMPLEGOLD", isin: "INF000G01019", section: "Equity - Long Term", entryDate: "2021-09-07", exitDate: "2022-10-11", quantity: D(18), buyValue: D(7200), sellValue: D(9360) },
    ], { from: "2022-04-01", to: "2023-03-31" });
    const r = await reconstructHoldings(db, broker.id, "2026-10-29");
    expect([r.fromSplits, r.fromLots]).toEqual([1, 0]);
    expect(await splitRows(db)).toEqual([{ date: "2021-09-08", qty: "18", type: "SPLIT" }]);
    expect((await repo.allCorporateActions(db)).map((c) => [c.date, c.ratio, c.source])).toEqual([["2021-09-08", "10:1", "broker_lots"]]);
    // the realised gain is the sale less what the two units cost: 10,400 − 8,000
    const book = buildPositionBook(await repo.allTransactions(db));
    expect(book.get(`${broker.id}|${gold.id}`)!.realizedNative.toFixed(2)).toBe("2400.00");
    // and a second run finds the stored split and books it the same way
    const again = await reconstructHoldings(db, broker.id, "2026-10-29");
    expect([again.fromSplits, again.fromLots]).toEqual([1, 0]);
    close();
  });

  it("a demerger moves the parent's cost share to the new company, which arrives on its first traded day but keeps the parent's purchase date", async () => {
    const { db, close, broker, rel } = await setup();
    const jfs = await repo.createInstrument(db, { name: "SAMPLEFIN", symbol: "SAMPLEFIN", isin: "INE000J01011", kind: "equity", currency: "INR", assetClass: "equity", geography: "india" });
    const ids = (ref: { symbol?: string }) => (ref.symbol === "SAMPLEOIL" ? rel.id : ref.symbol === "SAMPLEFIN" ? jfs.id : null);
    await tradebook(db, broker.id, ids, [
      trade(0, "BUY", "2020-02-11", "SAMPLEOIL", "INE000R01011", 24, 1250),
      trade(1, "SELL", "2023-02-07", "SAMPLEFIN", "INE000J01011", 24, 150),
      trade(2, "SELL", "2023-02-14", "SAMPLEOIL", "INE000R01011", 24, 1500),
    ]);
    await repo.upsertPrices(db, [{ instrumentId: jfs.id, date: "2022-09-12", price: D(140), currency: "INR", source: "yahoo" }]);
    await taxpnl(db, broker.id, ids, [
      { instrumentId: jfs.id, symbol: "SAMPLEFIN", isin: "INE000J01011", section: "Equity - Long Term", entryDate: "2020-02-11", exitDate: "2023-02-07", quantity: D(24), buyValue: D(1500), sellValue: D(3600) },
      { instrumentId: rel.id, symbol: "SAMPLEOIL", isin: "INE000R01011", section: "Equity - Long Term", entryDate: "2020-02-11", exitDate: "2023-02-14", quantity: D(24), buyValue: D(28500), sellValue: D(36000) },
    ], { from: "2022-04-01", to: "2023-03-31" });
    const r = await reconstructHoldings(db, broker.id, "2026-10-29");
    expect(r.lines).toContain("SAMPLEOIL: 5% of its cost moved to SAMPLEFIN on 12 Sep 2022 (the demerger).");
    const dep = (await repo.allTransactions(db)).find((t) => t.instrumentId === jfs.id && t.type === "DEPOSIT")!;
    expect([dep.tradeDate, dep.amount.toFixed(), (dep.raw as Record<string, unknown>).acquiredDate]).toEqual(["2022-09-12", "1500", "2020-02-11"]);
    // not held before it existed
    expect(await held(db, broker.id, jfs.id, "2022-09-11")).toBe("0");
    // the gains are the broker's: each side's sale less its share of the 30,000 paid
    const book = buildPositionBook(await repo.allTransactions(db));
    expect(book.get(`${broker.id}|${rel.id}`)!.realizedNative.toFixed(2)).toBe("7500.00");
    expect(book.get(`${broker.id}|${jfs.id}`)!.realizedNative.toFixed(2)).toBe("2100.00");
    // both long-term: the new company's units are held from the purchase
    const { realisedPnl } = await import("@/core/analytics/realised");
    const { buildAnalytics } = await import("@/core/analytics/context");
    const { loadEngineInput } = await import("@/core/reconcile/load");
    const sales = realisedPnl(buildAnalytics(await loadEngineInput(db))).sales.filter((x) => x.instrumentId === jfs.id);
    expect(sales.map((x) => [x.gainInr!.toFixed(2), x.longTermInr!.toFixed(2)])).toEqual([["2100.00", "2100.00"]]);
    close();
  });
});