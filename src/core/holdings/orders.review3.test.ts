// Third review: a sold lot draws on a funds-statement order only when the order could have bought it. Synthetic data.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { commitImport } from "@/core/importers/commit";
import type { HashedRow } from "@/core/importers/hash";
import type { CanonicalRow } from "@/core/importers/types";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { reconstructHoldings } from "./reconstruct";

const sale: HashedRow = {
  row: { tradeDate: "2022-05-02", type: "SELL", amount: D(100).times(101), quantity: D(100), price: D(101), fees: D(0), taxes: D(0), currency: "INR", narration: "SELL 100 725GS2026 #1", instrumentRef: { symbol: "725GS2026", isin: "IN0020210012" }, rowIndex: 0, raw: { segment: "EQ", exchange: "NSE" } } as CanonicalRow,
  hash: "tb-1",
};

describe("a sold lot and an order placed after the sale", () => {
  it("is not bought out of an order placed after it was sold", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const gs = await repo.createInstrument(db, { name: "725GS2026", symbol: "725GS2026", isin: "IN0020210012", kind: "bond", currency: "INR", assetClass: "debt", geography: "india" });
    const ids = () => gs.id;
    // the same G-sec bought again at a later auction, still held: its order is in the funds statement
    await commitImport(db, { source: "zerodha_ledger", accountId: broker.id, currency: "INR", filename: "ledger.xlsx", sha256: "lg", storedPath: null, params: { orders: [{ date: "2023-01-09", code: "725GS26J23", kind: "bond", amount: "20000" }] }, checkpoint: null, fresh: [] });
    await commitImport(db, { source: "zerodha_tradebook", accountId: broker.id, currency: "INR", filename: "tb.csv", sha256: "tb", storedPath: null, params: {}, checkpoint: null, instrumentIdFor: ids, fresh: [sale] });
    // the lot sold was acquired before that order (its own order's funds statement is not in the folder)
    await commitImport(db, { source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: "taxpnl.xlsx", sha256: "tp", storedPath: null, params: { period: { from: "2022-04-01", to: "2023-03-31" } }, checkpoint: null, fresh: [], instrumentIdFor: ids,
      lots: [{ instrumentId: gs.id, symbol: "725GS2026", isin: "IN0020210012", section: "Non Equity", entryDate: "2021-03-15", exitDate: "2022-05-02", quantity: D(100), buyValue: D(10000), sellValue: D(10100) }],
    });
    await reconstructHoldings(db, broker.id, "2026-10-29");
    const txns = await repo.allTransactions(db);
    const rows = txns.map((t) => `${t.type} ${t.tradeDate} ${t.amount.toFixed()}`).sort();
    const buyRow = txns.find((t) => t.type === "BUY");
    expect(buyRow && buyRow.tradeDate <= "2022-05-02", rows.join("; ")).toBe(true);
    close();
  });
});
