import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { buildPositionBook, cashKey } from "@/core/engine/positions";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { namesNoParty, settleRedemptionsPaidToBank } from "./settlement";

async function setup() {
  const { db, close } = await testDb();
  const broker = await repo.createAccount(db, { name: "Kite-Coin", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
  const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
  const fund = await repo.createInstrument(db, { kind: "mf", name: "SAMPLE ABSOLUTE FUND - DIRECT PLAN", currency: "INR", assetClass: "equity", geography: "india" });
  const t = (accountId: string, type: "BUY" | "SELL" | "DEPOSIT", date: string, amount: string, extra: Partial<repo.TransactionInput> = {}) =>
    repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", ...extra });
  await t(broker.id, "BUY", "2023-01-10", "50000", { instrumentId: fund.id, quantity: D("1000"), price: D(50) });
  return { db, close, broker, bank, fund, t };
}
const cash = async (db: Awaited<ReturnType<typeof testDb>>["db"], accountId: string) => buildPositionBook(await repo.allTransactions(db)).get(cashKey(accountId, "INR"))?.quantity.toFixed(2);

describe("fund redemptions paid straight to the bank", () => {
  it("a bare NEFT credit equal to a sale's proceeds less STT is that sale's settlement: the broker pays it out, the tax is booked, the bank row is internal", async () => {
    const { db, close, broker, bank, fund, t } = await setup();
    await t(broker.id, "SELL", "2024-08-09", "43718.2391", { instrumentId: fund.id, quantity: D("1000"), price: D("43.7182391") });
    const credit = await t(bank.id, "DEPOSIT", "2024-08-13", "43717.80", { narration: "0000123456789-0123456789" });
    await t(bank.id, "DEPOSIT", "2024-08-13", "43717.80", { narration: "NEFT CR-SOME EMPLOYER PVT LTD-SALARY" }); // a party: never a settlement
    const r = await settleRedemptionsPaidToBank(db);
    expect(r.linked).toBe(1);
    // the broker's cash is back where it was before the sale's proceeds (minus the BUY), to the paisa
    expect(await cash(db, broker.id)).toBe("-50000.00");
    const tax = (await repo.allTransactions(db)).find((x) => x.type === "TAX")!;
    expect([tax.amount.toFixed(2), tax.tradeDate]).toEqual(["0.44", "2024-08-13"]);
    const links = await repo.listTransactions(db, { accountId: bank.id }, { limit: 10, offset: 0 });
    expect(links.rows.length).toBe(2);
    // idempotent: the sale is settled once
    expect((await settleRedemptionsPaidToBank(db)).linked).toBe(0);
    void credit;
    close();
  });

  it("a credit a paisa above the proceeds (rounding) settles too; one outside the week or off by rupees does not", async () => {
    const { db, close, broker, bank, fund, t } = await setup();
    await t(broker.id, "SELL", "2024-09-03", "18346.41828", { instrumentId: fund.id, quantity: D("400"), price: D("45.8660457") });
    await t(bank.id, "DEPOSIT", "2024-09-06", "18346.44", { narration: "0000999-888" });
    await t(broker.id, "SELL", "2024-10-17", "12362.25504", { instrumentId: fund.id, quantity: D("300"), price: D("41.2075168") });
    await t(bank.id, "DEPOSIT", "2024-10-28", "12362.13", { narration: "0000777-666" }); // 11 days later
    await t(broker.id, "SELL", "2024-12-02", "10000", { instrumentId: fund.id, quantity: D("200"), price: D(50) });
    await t(bank.id, "DEPOSIT", "2024-12-03", "9990", { narration: "0000555-444" }); // ₹10 short: not this sale
    const r = await settleRedemptionsPaidToBank(db);
    expect(r.linked).toBe(1);
    const tax = (await repo.allTransactions(db)).find((x) => x.type === "TAX")!;
    expect(tax.amount.toFixed(2)).toBe("-0.02");
    close();
  });

  it("a sale whose proceeds already reached the bank through a named credit (its mirror) is left alone", async () => {
    const { db, close, broker, bank, fund, t } = await setup();
    await t(broker.id, "SELL", "2026-03-10", "31708.5462", { instrumentId: fund.id, quantity: D("500"), price: D("63.4170924") });
    const wd = await t(broker.id, "WITHDRAWAL" as "DEPOSIT", "2026-03-13", "31708.23", { narration: "Other side of: INDIAN CLEARING CORPORATION" });
    const cr = await t(bank.id, "DEPOSIT", "2026-03-13", "31708.23", { narration: "FT- 123-456 - INDIAN CLEARING CORPORATION LIMITED -" });
    const { confirmTransfer } = await import("@/core/transfers");
    await confirmTransfer(db, { fromTxnId: wd.id, toTxnId: cr.id, madeBy: "you" });
    expect((await settleRedemptionsPaidToBank(db)).linked).toBe(0);
    close();
  });

  it("reads a bare reference as naming no party, and a payer's name as naming one", () => {
    expect(namesNoParty("0000123456789-0123456789")).toBe(true);
    expect(namesNoParty("NEFT CR-0000123456-REF 99")).toBe(true);
    expect(namesNoParty("NEFT CR-SOME EMPLOYER PVT LTD-SALARY")).toBe(false);
    expect(namesNoParty(null)).toBe(true);
  });
});
