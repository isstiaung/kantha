// Holdings reconstruction.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { buildPositionBook } from "@/core/engine/positions";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { commitImport, deleteImport } from "@/core/importers/commit";
import type { HashedRow } from "@/core/importers/hash";
import type { CanonicalRow } from "@/core/importers/types";
import { reconstructHoldings } from "./reconstruct";

type Db = Awaited<ReturnType<typeof testDb>>["db"];
const trade = (i: number, type: "BUY" | "SELL", date: string, qty: number, price: number): HashedRow => ({
  row: { tradeDate: date, type, amount: D(qty * price), quantity: D(qty), price: D(price), fees: D(0), taxes: D(0), currency: "INR", narration: `${type} ${qty} SAMPLEOIL @ ${price} #${i}`, instrumentRef: { symbol: "SAMPLEOIL", isin: "INE000R01011" }, rowIndex: i, raw: { segment: "EQ" } } as CanonicalRow,
  hash: `rv-tb-${i}`,
});
async function setup() {
  const { db, close } = await testDb();
  const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
  const rel = await repo.createInstrument(db, { name: "SAMPLEOIL", symbol: "SAMPLEOIL", isin: "INE000R01011", kind: "equity", currency: "INR", assetClass: "equity", geography: "india" });
  const ids = (ref: { symbol?: string }) => (ref.symbol === "SAMPLEOIL" ? rel.id : null);
  return { db, close, broker, rel, ids };
}
const cash = async (db: Db, accountId: string) => buildPositionBook(await repo.allTransactions(db)).positions().find((p) => p.accountId === accountId && p.instrumentId === null)?.quantity.toFixed() ?? "0";
const reconstructed = async (db: Db, accountId: string) => (await repo.listTransactions(db, { accountId }, { limit: 1000, offset: 0 })).rows.filter((t) => !!(t.raw as Record<string, unknown> | null)?.reconstructed);

/** Funds in (a mirrored transfer), a sale whose purchase is in a tradebook never downloaded, and the year's Tax P&L. */
async function missingBuy(db: Db, broker: { id: string }, rel: { id: string }, ids: (ref: { symbol?: string }) => string | null) {
  await repo.createTransaction(db, { accountId: broker.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2021-05-04", quantity: null, price: null, amount: D(10000), fees: D(0), taxes: D(0), currency: "INR", narration: "Other side of: NEFT TO ZERODHA", raw: { mirrorOf: "x" } });
  await commitImport(db, { source: "zerodha_tradebook", accountId: broker.id, currency: "INR", filename: "tb-2022.csv", sha256: "tb22", storedPath: null, params: {}, checkpoint: null, instrumentIdFor: ids, fresh: [trade(0, "SELL", "2022-07-05", 100, 120)] });
  return commitImport(db, {
    source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: "taxpnl-2022-23.xlsx", sha256: "tp22", storedPath: null, params: { period: { from: "2022-04-01", to: "2023-03-31" } }, fresh: [], instrumentIdFor: ids,
    // Zerodha's own ledger: the 10,000 paid for the shares, 12,000 back from the sale
    checkpoint: { date: "2023-03-31", balance: D(12000) },
    lots: [{ instrumentId: rel.id, symbol: "SAMPLEOIL", isin: "INE000R01011", section: "Equity - Long Term", entryDate: "2021-06-08", exitDate: "2022-07-05", quantity: D(100), buyValue: D(10000), sellValue: D(12000) }],
  });
}

describe("reconstructed purchases and the broker's cash", () => {
  it("a sold lot bought in this account is paid for from its cash, so the ledger meets Zerodha's own closing balance", async () => {
    const { db, close, broker, rel, ids } = await setup();
    await missingBuy(db, broker, rel, ids);
    expect(await cash(db, broker.id)).toBe("22000"); // before: the purchase never left the cash
    await reconstructHoldings(db, broker.id, "2026-10-29");
    expect(await cash(db, broker.id)).toBe("12000");
    close();
  });
});

describe("reconstructed rows and the user's hand", () => {
  it("an edit to a reconstructed row (the narration invites it) survives the next broker import's re-run", async () => {
    const { db, close, broker, rel, ids } = await setup();
    await missingBuy(db, broker, rel, ids);
    await reconstructHoldings(db, broker.id, "2026-10-29");
    const [row] = await reconstructed(db, broker.id);
    await repo.updateTransaction(db, row!.id, { amount: D(9500), notes: "cost from the contract note" });
    await reconstructHoldings(db, broker.id, "2026-10-30"); // ImportPage runs it after every broker import
    const [again] = await reconstructed(db, broker.id);
    expect(again!.amount.toFixed()).toBe("9500");
    close();
  });
  it("deleting the Tax P&L import also removes what was reconstructed from it", async () => {
    const { db, close, broker, rel, ids } = await setup();
    const tp = await missingBuy(db, broker, rel, ids);
    await reconstructHoldings(db, broker.id, "2026-10-29");
    expect(await reconstructed(db, broker.id)).toHaveLength(1);
    await deleteImport(db, tp.batchId);
    expect(await reconstructed(db, broker.id)).toHaveLength(0);
    close();
  });
});

describe("income quantity vs a sale on the ex-date (rule 2)", () => {
  it("shares sold on the ex-date itself were held for that dividend; no phantom units are added", async () => {
    const { db, close, broker, rel, ids } = await setup();
    await commitImport(db, { source: "zerodha_tradebook", accountId: broker.id, currency: "INR", filename: "tb-2023.csv", sha256: "tb23", storedPath: null, params: {}, checkpoint: null, instrumentIdFor: ids, fresh: [trade(10, "BUY", "2023-01-10", 100, 2500), trade(11, "SELL", "2023-08-22", 100, 3000)] });
    // the holder at the start of the ex-date (who sold during it) is paid
    await commitImport(db, {
      source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: "taxpnl-2023-24.xlsx", sha256: "tp23", storedPath: null, params: { period: { from: "2023-04-01", to: "2024-03-31" } }, fresh: [], checkpoint: null, instrumentIdFor: ids,
      reportedIncome: [{ kind: "DIVIDEND", date: "2023-08-22", instrumentId: rel.id, symbol: "SAMPLEOIL", isin: "INE000R01011", quantity: D(100), perUnit: D(10), amount: D(1000), currency: "INR" }],
    });
    const r = await reconstructHoldings(db, broker.id, "2026-10-29");
    expect(r.fromIncome).toBe(0);
    const pos = buildPositionBook(await repo.allTransactions(db)).positions().find((p) => p.accountId === broker.id && p.instrumentId === rel.id);
    expect(pos?.quantity.toFixed() ?? "0").toBe("0");
    close();
  });
});

describe("rule A: the year a purchase is dated in", () => {
  it("an SGB is dated in the year the cash gap grew by its cost, not the first year an unrelated gap was already that large", async () => {
    const { db, close, broker } = await setup();
    const sgb = await repo.createInstrument(db, { name: "SGBDEC30I", symbol: "SGBDEC30I", isin: "IN0000000030", kind: "sgb", currency: "INR", assetClass: "gold", geography: "india" });
    await repo.createTransaction(db, { accountId: broker.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2020-05-12", quantity: null, price: null, amount: D(800000), fees: D(0), taxes: D(0), currency: "INR", narration: "Other side of: NEFT TO ZERODHA", raw: { mirrorOf: "x" } });
    const fy = (from: string, to: string, balance: number, extra: object = {}) =>
      commitImport(db, { source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: `tp-${to}.xlsx`, sha256: `tp-${to}`, storedPath: null, params: { period: { from, to } }, fresh: [], checkpoint: { date: to, balance: D(balance) }, ...extra });
    // the ledger runs ₹3,00,000 ahead of the broker at one year-end (money the bank statements never showed leaving), and ₹2,00,000
    // more at a later one: the 40 units at 5,000 the interest implies
    await fy("2020-04-01", "2021-03-31", 500000);
    await fy("2022-04-01", "2023-03-31", 300000);
    await fy("2023-04-01", "2024-03-31", 300000, {
      reportedIncome: [
        { kind: "INTEREST", date: "2023-06-27", instrumentId: sgb.id, symbol: "SGBDEC30I", isin: "IN0000000030", quantity: D(40), perUnit: D("62.5"), amount: D("2500"), currency: "INR" },
        { kind: "INTEREST", date: "2023-12-27", instrumentId: sgb.id, symbol: "SGBDEC30I", isin: "IN0000000030", quantity: D(40), perUnit: D("62.5"), amount: D("2500"), currency: "INR" },
      ],
    });
    await reconstructHoldings(db, broker.id, "2026-10-29");
    const [row] = await reconstructed(db, broker.id);
    expect([row?.type, row?.tradeDate]).toEqual(["BUY", "2023-03-31"]);
    close();
  });
});

describe("a split the ledger already shows, dated a day or two before the feed's date", () => {
  it("is not multiplied again: a CAS/hand-entered SPLIT dated two days before the feed's date for the same ratio books nothing more", async () => {
    const { db, close, broker } = await setup();
    const power = await repo.createInstrument(db, { name: "SAMPLEPOWER", symbol: "SAMPLEPOWER", isin: "INE000P01013", kind: "equity", currency: "INR", assetClass: "equity", geography: "india" });
    const ids = (ref: { symbol?: string }) => (ref.symbol === "SAMPLEPOWER" ? power.id : null);
    await commitImport(db, { source: "zerodha_tradebook", accountId: broker.id, currency: "INR", filename: "tb.csv", sha256: "tb-ad", storedPath: null, params: {}, checkpoint: null, instrumentIdFor: ids, fresh: [{ row: { tradeDate: "2021-11-10", type: "BUY", amount: D(4000), quantity: D(100), price: D(40), fees: D(0), taxes: D(0), currency: "INR", narration: "BUY 100 SAMPLEPOWER @ 40 #0", instrumentRef: { symbol: "SAMPLEPOWER", isin: "INE000P01013" }, rowIndex: 0, raw: {} } as CanonicalRow, hash: "rv-ad-0" }] });
    // the ledger already has the 200 new units, dated by the record date the CAS printed
    await repo.createTransaction(db, { accountId: broker.id, instrumentId: power.id, type: "SPLIT", tradeDate: "2023-06-24", quantity: D(200), price: null, amount: D(0), fees: D(0), taxes: D(0), currency: "INR", narration: "Sub-division 1:3 (CAS)" });
    await repo.upsertCorporateActions(db, power.id, "yahoo", [{ date: "2023-06-26", ratio: "3:1" }]);
    await reconstructHoldings(db, broker.id, "2026-10-29");
    const pos = buildPositionBook(await repo.allTransactions(db)).positions().find((p) => p.accountId === broker.id && p.instrumentId === power.id);
    expect(pos?.quantity.toFixed()).toBe("300");
    close();
  });
});

describe("an equity shortfall the feed's splits do not explain", () => {
  it("is a purchase when a year-end balance shows the money leaving, not a zero-cost bonus (the feed now reports splits and bonuses)", async () => {
    const { db, close, broker, rel } = await setup();
    await repo.createTransaction(db, { accountId: broker.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2021-06-08", quantity: null, price: null, amount: D(80000), fees: D(0), taxes: D(0), currency: "INR", narration: "Other side of: NEFT TO ZERODHA", raw: { mirrorOf: "x" } });
    await repo.upsertPrices(db, [{ instrumentId: rel.id, date: "2021-07-01", price: D(800), currency: "INR", source: "yahoo" }, { instrumentId: rel.id, date: "2022-08-16", price: D(1200), currency: "INR", source: "yahoo" }]);
    // a year's tradebook is missing; the broker's own year-end balance shows the ₹80,000 spent; still held, so no exit lot
    await commitImport(db, { source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: "tp-a.xlsx", sha256: "tp-a", storedPath: null, params: { period: { from: "2021-04-01", to: "2022-03-31" } }, fresh: [], checkpoint: { date: "2022-03-31", balance: D(0) } });
    await commitImport(db, {
      source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: "tp-b.xlsx", sha256: "tp-b", storedPath: null, params: { period: { from: "2022-04-01", to: "2023-03-31" } }, fresh: [], checkpoint: { date: "2023-03-31", balance: D(0) },
      reportedIncome: [{ kind: "DIVIDEND", date: "2022-08-17", instrumentId: rel.id, symbol: "SAMPLEOIL", isin: "INE000R01011", quantity: D(100), perUnit: D(5), amount: D(500), currency: "INR" }],
    });
    await reconstructHoldings(db, broker.id, "2026-10-29");
    const [row] = await reconstructed(db, broker.id);
    expect(row?.type).toBe("BUY");
    expect(await cash(db, broker.id)).toBe("0"); // Zerodha's own figure; a zero-cost bonus leaves ₹80,000 of cash that was spent
    close();
  });
});

describe("two rebuilds of one account at once (a background price fetch's split follow-up beside an import's own rebuild)", () => {
  it("leaves one reconstruction, not two copies of every reconstructed row", async () => {
    const { db, close, broker, rel, ids } = await setup();
    await missingBuy(db, broker, rel, ids);
    await Promise.all([reconstructHoldings(db, broker.id, "2026-10-30"), reconstructHoldings(db, broker.id, "2026-10-30")]);
    expect(await reconstructed(db, broker.id)).toHaveLength(1);
    expect(await cash(db, broker.id)).toBe("12000");
    close();
  });
});
