// Second review: an order in the funds statement whose units a sold lot (the Tax P&L's Tradewise Exits) already proves.
// The money left the account once. Synthetic data.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { buildPositionBook } from "@/core/engine/positions";
import { commitImport } from "@/core/importers/commit";
import type { HashedRow } from "@/core/importers/hash";
import type { CanonicalRow } from "@/core/importers/types";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { reconstructHoldings } from "./reconstruct";

const saleOf = (sold: number): HashedRow => ({
  row: { tradeDate: "2024-10-08", type: "SELL", amount: D(sold).times(7000), quantity: D(sold), price: D(7000), fees: D(0), taxes: D(0), currency: "INR", narration: "SELL 15 SGBSEP31I #1", instrumentRef: { symbol: "SGBSEP31I", isin: "IN0000000031" }, rowIndex: 0, raw: { segment: "EQ", exchange: "NSE" } } as CanonicalRow,
  hash: "tb-1",
});

async function run(withInterest: boolean, sold = 15) {
  const { db, close } = await testDb();
  const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
  const sgb = await repo.createInstrument(db, { name: "SGBSEP31I", symbol: "SGBSEP31I", isin: "IN0000000031", kind: "sgb", currency: "INR", assetClass: "gold", geography: "india" });
  const ids = () => sgb.id;
  await commitImport(db, { source: "zerodha_ledger", accountId: broker.id, currency: "INR", filename: "ledger.xlsx", sha256: "lg", storedPath: null, params: { orders: [{ date: "2023-09-13", code: "SGB232402", kind: "sgb", amount: "80250" }] }, checkpoint: null, fresh: [] });
  await commitImport(db, { source: "zerodha_tradebook", accountId: broker.id, currency: "INR", filename: "tb.csv", sha256: "tb", storedPath: null, params: {}, checkpoint: null, instrumentIdFor: ids, fresh: [saleOf(sold)] });
  await commitImport(db, { source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: "taxpnl.xlsx", sha256: "tp", storedPath: null, params: { period: { from: "2024-04-01", to: "2025-03-31" } }, checkpoint: null, fresh: [], instrumentIdFor: ids,
    // the report dates the lot by its allotment, a week after the money was blocked
    lots: [{ instrumentId: sgb.id, symbol: "SGBSEP31I", isin: "IN0000000031", section: "Non Equity", entryDate: "2023-09-20", exitDate: "2024-10-08", quantity: D(sold), buyValue: D(5350).times(sold), sellValue: D(7000).times(sold) }],
    ...(withInterest ? { reportedIncome: [{ kind: "INTEREST" as const, instrumentId: sgb.id, symbol: "SGBSEP31I", isin: "IN0000000031", date: "2024-06-25", quantity: D(15), perUnit: D("67.5"), amount: D("1012.5"), currency: "INR" }] } : {}),
  });
  await reconstructHoldings(db, broker.id, "2026-10-29");
  const txns = await repo.allTransactions(db);
  const book = buildPositionBook(txns);
  const cash = book.positions().find((p) => p.accountId === broker.id && p.instrumentId === null)?.quantity.toFixed();
  const units = book.positions().find((p) => p.instrumentId === sgb.id)?.quantity.toFixed();
  const rows = txns.map((t) => `${t.type} ${t.tradeDate} ${t.amount.toFixed()}`).sort();
  close();
  return { cash, units, rows };
}

describe("an order whose units a sold lot proves", () => {
  it("leaves the account once: sold in full with no interest line", async () => {
    const r = await run(false);
    expect(r.units).toBe("0");
    expect(r.cash, r.rows.join("; ")).toBe("24750"); // 15 × 7000 − 80250
  });
  it("leaves the account once: sold in full after an interest payment", async () => {
    const r = await run(true);
    expect(r.units).toBe("0");
    expect(r.cash, r.rows.join("; ")).toBe("24750");
  });
  it("leaves the account once: 10 of the 15 units sold after an interest payment on all 15", async () => {
    const r = await run(true, 10);
    expect(r.units).toBe("5");
    expect(r.cash, r.rows.join("; ")).toBe("-10250"); // 10 × 7000 − 80250
  });
});
