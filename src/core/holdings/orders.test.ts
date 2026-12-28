// A security bought outside the exchange, as the broker's funds statement shows it: the reconstruction books the units the
// interest evidence implies on the order's day at the order's cost; a T-bill's face paid to the bank links to the bank's credit;
// a purchase only a sold lot knows draws on money in the fund rails. Synthetic data.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { commitImport } from "@/core/importers/commit";
import { D, ZERO } from "@/core/model/decimal";
import { fundRailFloat } from "@/core/reconcile/balance";
import * as repo from "@/core/repo";
import { listTransferLinks } from "@/core/transfers";
import { orderIsFor, reconstructHoldings } from "./reconstruct";
import { linkMaturitiesPaidToBank } from "./settlement";

describe("an order in the broker's funds statement", () => {
  it("matches its security: a G-sec by coupon and year, an SGB by the month it was issued", () => {
    const gsec = { code: "725GS29N22", kind: "gsec" as const, date: "2022-11-14" };
    expect(orderIsFor(gsec, { symbol: "725GS2029", kind: "bond" })).toBe(true);
    expect(orderIsFor(gsec, { symbol: "725GS2030", kind: "bond" })).toBe(false);
    const sgb = { code: "SGB222303", kind: "sgb" as const, date: "2022-12-20" };
    expect(orderIsFor(sgb, { symbol: "SGBDEC30I", kind: "sgb" })).toBe(true);
    expect(orderIsFor({ ...sgb, date: "2022-11-29" }, { symbol: "SGBDEC30I", kind: "sgb" })).toBe(true);
    expect(orderIsFor(sgb, { symbol: "SGBJUN30I", kind: "sgb" })).toBe(false);
    expect(orderIsFor(sgb, { symbol: "725GS2029", kind: "bond" })).toBe(false);
  });

  it("dates and prices the SGB the interest shows, from its order", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const sgb = await repo.createInstrument(db, { name: "SGBDEC30I", symbol: "SGBDEC30I", isin: "IN0000000030", kind: "sgb", currency: "INR", assetClass: "gold", geography: "india" });
    await commitImport(db, { source: "zerodha_ledger", accountId: broker.id, currency: "INR", filename: "ledger.xlsx", sha256: "lg", storedPath: null, params: { orders: [{ date: "2022-12-20", code: "SGB222303", kind: "sgb", amount: "118800" }] }, checkpoint: null, fresh: [] });
    await commitImport(db, { source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: "taxpnl.xlsx", sha256: "tp", storedPath: null, params: { period: { from: "2024-04-01", to: "2025-03-31" } }, checkpoint: null, fresh: [], reportedIncome: [
      { kind: "INTEREST", instrumentId: sgb.id, symbol: "SGBDEC30I", isin: "IN0000000030", date: "2024-12-24", quantity: D(24), perUnit: D("62.5"), amount: D("1500"), currency: "INR" },
    ] });
    await reconstructHoldings(db, broker.id, "2026-10-29");
    const buy = (await repo.allTransactions(db)).find((t) => t.instrumentId === sgb.id && t.type === "BUY")!;
    expect([buy.tradeDate, buy.quantity!.toFixed(), buy.amount.toFixed()]).toEqual(["2022-12-20", "24", "118800"]);
    close();
  });
});

describe("a security's face paid to the bank at maturity", () => {
  it("links to the one bank credit of that amount within five days, and not when two fit", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const row = (accountId: string, type: "WITHDRAWAL" | "DEPOSIT", date: string, raw: Record<string, unknown> = {}, narration: string = type) =>
      repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(80000), fees: ZERO, taxes: ZERO, currency: "INR", narration, raw });
    await row(broker.id, "WITHDRAWAL", "2023-11-16", { maturity: "true" });
    await row(bank.id, "DEPOSIT", "2023-11-16", {}, "NEFT CR-CENTRAL DEPOSITORY SERVICES");
    expect(await linkMaturitiesPaidToBank(db)).toHaveLength(1);
    expect(await listTransferLinks(db)).toHaveLength(1);
    await row(broker.id, "WITHDRAWAL", "2024-01-10", { maturity: "true" });
    await row(bank.id, "DEPOSIT", "2024-01-11", {}, "NEFT CR-CENTRAL DEPOSITORY SERVICES");
    await row(bank.id, "DEPOSIT", "2024-01-12", {}, "NEFT CR-CENTRAL DEPOSITORY SERVICES");
    expect(await linkMaturitiesPaidToBank(db)).toEqual([]);
    close();
  });
});

describe("money in the fund rails", () => {
  it("a purchase only a sold lot knows (an ETF bought in its new fund offer through Coin) draws on it", () => {
    const base = { accountId: "a", fees: ZERO, taxes: ZERO, currency: "INR", quantity: null, price: null, narration: null, notes: null, groupId: null, flowClass: null, importBatchId: null, sourceRowHash: null, tradeAt: null, fxRateToInr: null, createdAt: "" };
    const rows = [
      { ...base, id: "leg", accountId: "bank", instrumentId: null, type: "WITHDRAWAL", tradeDate: "2024-02-10", amount: D(7000), narration: "UPI-ICCL ZERODHA COIN-ZERODHAMF@HDFCBANK", raw: {} },
      { ...base, id: "m", instrumentId: null, type: "DEPOSIT", tradeDate: "2024-02-10", amount: D(7000), raw: { mirrorOf: "leg" } },
      { ...base, id: "b", instrumentId: "etf", type: "BUY", tradeDate: "2024-02-13", amount: D(7000), quantity: D(70), raw: { reconstructed: "tradewise_exit" } },
    ] as never[];
    const narration = (id: string) => (id === "leg" ? "UPI-ICCL ZERODHA COIN-ZERODHAMF@HDFCBANK" : null);
    expect(fundRailFloat(rows, "2024-02-11", narration, () => false, () => true).toFixed()).toBe("7000");
    expect(fundRailFloat(rows, "2024-03-31", narration, () => false, () => true).toFixed()).toBe("0");
    // an equity known only from a sold lot (shares transferred in) draws on nothing
    expect(fundRailFloat(rows, "2024-03-31", narration, () => false, () => false).toFixed()).toBe("7000");
  });
});
