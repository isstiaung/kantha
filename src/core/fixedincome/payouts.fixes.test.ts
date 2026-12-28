// Review fixes to payouts found in the bank: what a typed row goes back to, and what of a row the user changed is kept. Synthetic rows only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { createFixedIncomeHolding } from "./book";
import { attributeInterestPaidToBank, releaseDepositPayouts } from "./payouts";
import type { FixedIncomeTerms } from "./terms";

const terms = (extra: Partial<FixedIncomeTerms> = {}): FixedIncomeTerms => ({
  kind: "fd",
  principal: D(72000),
  rate: D("8.25"),
  startDate: "2022-01-11",
  maturityDate: "2024-11-27",
  compounding: "quarterly",
  payout: "monthly",
  issuer: "Sample Finance Ltd",
  ...extra,
});

async function setup() {
  const { db, close } = await testDb();
  const platform = await repo.createAccount(db, { name: "FD", institution: "Sample Finance", type: "fd_platform", currency: "INR", country: "IN" });
  const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
  const row = (date: string, amount: string, narration: string, type: "DEPOSIT" | "INTEREST" = "DEPOSIT") =>
    repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration, sourceRowHash: `${date}-${narration}` });
  const deposit = () => createFixedIncomeHolding(db, { accountId: platform.id, name: "Deposit N", terms: terms(), booking: "opening_balance" });
  const shown = async () => (await repo.allTransactions(db)).filter((t) => t.accountId === bank.id).sort((a, b) => a.tradeDate.localeCompare(b.tradeDate)).map((t) => `${t.tradeDate} ${t.type} ${t.amount.toFixed(2)} ${t.taxes.toFixed(2)}${t.instrumentId ? " →" : ""}`);
  return { db, close, row, deposit, shown };
}

const PAYER = "NEFT CR-OTHR0000045-SAMPLE FINANCE LTD-FD INT";

describe("payout interest review fixes", () => {
  it("a credit the bank's own rule had typed interest is read, and given back as that interest when the deposit is released", async () => {
    const { db, close, row, deposit, shown } = await setup();
    const a = await deposit();
    for (const d of ["2022-02-27", "2022-03-28", "2022-04-27"]) await row(d, "495", PAYER, "INTEREST");
    await attributeInterestPaidToBank(db);
    expect(await shown()).toEqual(["2022-02-27 INTEREST 495.00 0.00 →", "2022-03-28 INTEREST 495.00 0.00 →", "2022-04-27 INTEREST 495.00 0.00 →"]);
    expect(await releaseDepositPayouts(db, a.instrument.id)).toBe(3);
    expect(await shown()).toEqual(["2022-02-27 INTEREST 495.00 0.00", "2022-03-28 INTEREST 495.00 0.00", "2022-04-27 INTEREST 495.00 0.00"]);
    close();
  });

  it("a row read less tax that the user retyped a plain deposit gets what the bank printed; one whose figure they also changed is theirs", async () => {
    const { db, close, row, deposit, shown } = await setup();
    const a = await deposit();
    const made = [];
    for (const [d, amount] of [["2022-02-27", "495"], ["2022-03-28", "495"], ["2022-04-27", "446"], ["2022-05-29", "446"]] as const) made.push(await row(d, amount, PAYER));
    await attributeInterestPaidToBank(db);
    // the two 446 credits as an earlier version left them: read as 495 less 49 tax
    for (const t of made.slice(2)) await repo.updateTransaction(db, t.id, { type: "INTEREST", instrumentId: a.instrument.id, amount: D(495), taxes: D(49), raw: { payoutOf: a.instrument.id, payoutPrinted: "446" } });
    // retyped, figures as the rule left them
    await repo.updateTransaction(db, made[2]!.id, { type: "DEPOSIT", instrumentId: null });
    // retyped, the amount set to what the bank printed and the tax left: its cash is already the bank's
    await repo.updateTransaction(db, made[3]!.id, { type: "DEPOSIT", instrumentId: null, amount: D(446) });
    await attributeInterestPaidToBank(db);
    expect((await shown()).slice(2)).toEqual(["2022-04-27 DEPOSIT 446.00 0.00", "2022-05-29 DEPOSIT 446.00 49.00"]);
    close();
  });
});
