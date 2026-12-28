// Fund events against the broker's rebuild. Synthetic data only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import { buildPositionBook, instrumentKey } from "@/core/engine/positions";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { commitImport } from "@/core/importers/commit";
import { reconstructHoldings } from "@/core/holdings/reconstruct";
import { runMaintenance } from "@/core/maintenance";
import { saveFundEvent } from "./index";

async function world() {
  const { db, close } = await testDb();
  const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
  const fund = await repo.createInstrument(db, { kind: "mf", name: "Acme Credit Risk Fund", isin: "INF000A01AA1", currency: "INR", assetClass: "debt", geography: "india" });
  const side = await repo.createInstrument(db, { kind: "mf", name: "Acme Credit Risk Fund Segregated Portfolio 1", isin: "INF000A01SP2", currency: "INR", assetClass: "debt", geography: "india" });
  await repo.createTransaction(db, { accountId: broker.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2020-07-14", quantity: null, price: null, amount: D(1000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "Funds added" });
  await repo.createTransaction(db, { accountId: broker.id, instrumentId: fund.id, type: "BUY", tradeDate: "2020-07-14", quantity: D(100), price: D(10), amount: D(1000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "BUY 100 Acme Credit Risk Fund" });
  return { db, close, broker, fund, side };
}
const pos = async (db: Db, accountId: string, instrumentId: string) => buildPositionBook(await repo.allTransactions(db)).get(instrumentKey(accountId, instrumentId));
const reconstructedOf = async (db: Db, instrumentId: string) => (await repo.allTransactions(db)).filter((t) => (t.raw as Record<string, unknown> | null)?.reconstructed !== undefined && t.instrumentId === instrumentId);

describe("a side pocket held at a broker whose Tax P&L lists its sale", () => {
  it("the rebuild claims the event's allotted units: no second allotment, no second cost carve-out", async () => {
    const { db, close, broker, fund, side } = await world();
    // the segregation: 10% of the cost moves to the side pocket, one side unit per unit held, dated from the main fund's purchase
    await saveFundEvent(db, { kind: "side_pocket", instrumentId: fund.id, accountId: broker.id, date: "2021-02-16", note: null, params: { sideInstrumentId: side.id, units: null, navSide: "1", navTotal: "10" } });
    // the side pocket pays out in full, to an account not in the app
    await saveFundEvent(db, { kind: "payout_extinguish", instrumentId: side.id, accountId: broker.id, date: "2022-10-11", note: null, params: { units: "100", amount: "60", final: true, paidBy: ["ACME"], paidTo: { kind: "untracked" } } });
    expect((await pos(db, broker.id, side.id))!.quantity.toFixed()).toBe("0");
    expect((await pos(db, broker.id, fund.id))!.costNative.toFixed(2)).toBe("900.00");

    // the broker's Tax P&L for 2022-23 lists the side pocket's exit, dated (as s.49(2AG) holds) from the main fund's purchase
    await commitImport(db, {
      source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: "taxpnl-2022-23.xlsx", sha256: "tp22", storedPath: null, params: { period: { from: "2022-04-01", to: "2023-03-31" } }, fresh: [], checkpoint: null,
      instrumentIdFor: (ref: { isin?: string }) => (ref.isin === "INF000A01SP2" ? side.id : ref.isin === "INF000A01AA1" ? fund.id : null),
      lots: [{ instrumentId: side.id, isin: "INF000A01SP2", section: "Mutual Funds", entryDate: "2020-07-14", exitDate: "2022-10-11", quantity: D(100), buyValue: D(100), sellValue: D(60) }],
    });
    await reconstructHoldings(db, broker.id, "2026-10-29");
    await runMaintenance(db);

    // the event already holds those 100 units from 2020-07-14: nothing for the rebuild to add
    expect((await reconstructedOf(db, side.id)).map((t) => [t.type, t.tradeDate, t.quantity?.toFixed() ?? null, t.amount.toFixed(2)])).toEqual([]);
    expect((await reconstructedOf(db, fund.id)).map((t) => t.type)).toEqual([]);
    const s = (await pos(db, broker.id, side.id))!;
    expect(s.quantity.toFixed()).toBe("0");
    // the side pocket's realised loss is 60 − 100, once
    expect(s.realizedNative.toFixed(2)).toBe("-40.00");
    expect((await pos(db, broker.id, fund.id))!.costNative.toFixed(2)).toBe("900.00");
    close();
  });
});

describe("a scheme merger held at a broker whose Tax P&L lists the new scheme's sale", () => {
  it("the rebuild claims the merged-in units, which keep the old scheme's purchase date", async () => {
    const { db, close, broker, fund } = await world();
    const target = await repo.createInstrument(db, { kind: "mf", name: "Acme Corporate Bond Fund", isin: "INF000A01MG3", currency: "INR", assetClass: "debt", geography: "india" });
    await saveFundEvent(db, { kind: "merger", instrumentId: fund.id, accountId: broker.id, date: "2021-08-10", note: null, params: { toInstrumentId: target.id, ratio: "0.5" } });
    // the new scheme's 50 units are redeemed in a sale the tradebook lists
    await repo.createTransaction(db, { accountId: broker.id, instrumentId: target.id, type: "SELL", tradeDate: "2022-10-11", quantity: D(50), price: D(24), amount: D(1200), fees: ZERO, taxes: ZERO, currency: "INR", narration: "SELL 50 Acme Corporate Bond Fund" });
    // the Tax P&L dates the lot from the old scheme's purchase (s.49(2D)), at its cost
    await commitImport(db, {
      source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: "taxpnl-2022-23.xlsx", sha256: "tp22m", storedPath: null, params: { period: { from: "2022-04-01", to: "2023-03-31" } }, fresh: [], checkpoint: null,
      instrumentIdFor: (ref: { isin?: string }) => (ref.isin === "INF000A01MG3" ? target.id : null),
      lots: [{ instrumentId: target.id, isin: "INF000A01MG3", section: "Mutual Funds", entryDate: "2020-07-14", exitDate: "2022-10-11", quantity: D(50), buyValue: D(1000), sellValue: D(1200) }],
    });
    await reconstructHoldings(db, broker.id, "2026-10-29");
    await runMaintenance(db);

    expect((await reconstructedOf(db, target.id)).map((t) => [t.type, t.tradeDate, t.quantity?.toFixed() ?? null, t.amount.toFixed(2)])).toEqual([]);
    const p = (await pos(db, broker.id, target.id))!;
    expect(p.quantity.toFixed()).toBe("0");
    expect(p.realizedNative.toFixed(2)).toBe("200.00");
    close();
  });
});
