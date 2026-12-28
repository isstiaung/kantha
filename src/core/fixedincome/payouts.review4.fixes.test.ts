// Fixes of review 4: the bank's printed balance after a taxed reading is undone, and the rule followed at once when a
// deposit's own row is deleted. Synthetic rows only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { perform } from "@/core/decisions/journal";
import { buildPositions } from "@/core/engine/positions";
import { adjustToStatementCheckpoints, resizeAdjustments } from "@/core/importers/opening";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { createFixedIncomeHolding } from "./book";
import { attributeInterestPaidToBank } from "./payouts";
import type { FixedIncomeTerms } from "./terms";

const FINANCE = "NEFT CR-OTHR0000045-SAMPLE FINANCE LTD-";
const terms: FixedIncomeTerms = {
  kind: "fd",
  principal: D(78000),
  rate: D("8.4"),
  startDate: "2019-01-09",
  maturityDate: "2021-11-25",
  compounding: "quarterly",
  payout: "monthly",
  issuer: "Sample Finance Ltd",
  platform: "Orchid Deposits",
};

async function setup() {
  const { db, close } = await testDb();
  const platform = await repo.createAccount(db, { name: "FD", institution: "Orchid Deposits", type: "fd_platform", currency: "INR", country: "IN" });
  const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
  const held = await createFixedIncomeHolding(db, { accountId: platform.id, name: "Deposit N", terms, booking: "opening_balance" });
  const made = [];
  // 546 is the month's interest; 491 is it less 10% tax
  for (const [date, amount] of [["2019-02-25", "546"], ["2019-03-26", "546"], ["2019-04-25", "491"], ["2019-05-27", "491"]] as const) {
    made.push(await repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "DEPOSIT", tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration: `${FINANCE}${date}`, sourceRowHash: `${date}-${amount}` }));
  }
  const cashOn = async (on: string) =>
    (buildPositions((await repo.allTransactions(db)).filter((t) => t.tradeDate <= on)).find((p) => p.accountId === bank.id && p.instrumentId === null)?.quantity ?? ZERO).toFixed(2);
  return { db, close, platform, bank, held, made, cashOn };
}

/** The 491 credit as an earlier version left it: read as 546 less 55 tax. */
async function legacyTaxed(db: Awaited<ReturnType<typeof testDb>>["db"], id: string, instrumentId: string) {
  await repo.updateTransaction(db, id, { type: "INTEREST", instrumentId, amount: D(546), taxes: D(55), raw: { payoutOf: instrumentId, payoutPrinted: "491" } });
}

describe("payout interest review 4 fixes: the bank's printed balance", () => {
  it("a row already left a plain deposit with the rule's tax (before the edit kept the cash): the next run gives it the printed amount and sizes the statement's adjustment again", async () => {
    const { db, close, bank, held, made, cashOn } = await setup();
    await repo.addCheckpoint(db, { accountId: bank.id, date: "2019-06-30", kind: "balance", value: D(3074), currency: "INR", source: "test" });
    expect((await adjustToStatementCheckpoints(db, bank.id)).map((a) => a.amount.toFixed())).toEqual(["1000"]);
    await attributeInterestPaidToBank(db);
    await legacyTaxed(db, made[2]!.id, held.instrument.id);
    const typed = (await repo.getTransaction(db, made[2]!.id))!;
    expect([typed.type, typed.amount.toFixed(2), typed.taxes.toFixed(2)]).toEqual(["INTEREST", "546.00", "55.00"]);
    // as an edit made before the fix left it: a plain deposit of 546 with 55 tax, and the adjustment sized on that cash (945)
    await repo.updateTransaction(db, typed.id, { type: "DEPOSIT", instrumentId: null });
    await resizeAdjustments(db, bank.id, typed.tradeDate);
    expect(await cashOn("2019-06-30")).toBe("3074.00");
    await attributeInterestPaidToBank(db);
    const fixed = (await repo.getTransaction(db, typed.id))!;
    expect([fixed.type, fixed.amount.toFixed(2), fixed.taxes.toFixed(2)]).toEqual(["DEPOSIT", "491.00", "0.00"]);
    expect(await cashOn("2019-06-30")).toBe("3074.00");
    await attributeInterestPaidToBank(db);
    expect(await cashOn("2019-06-30")).toBe("3074.00");
    close();
  });

  it("a taxed reading retyped by hand with its amount changed keeps the user's figures", async () => {
    const { db, close, held, made } = await setup();
    await attributeInterestPaidToBank(db);
    await legacyTaxed(db, made[2]!.id, held.instrument.id);
    const t = (await repo.getTransaction(db, made[2]!.id))!;
    await perform(db, "txn.update", { id: t.id, patch: { type: "DEPOSIT", instrumentId: null, amount: D(800) } });
    const after = (await repo.getTransaction(db, t.id))!;
    expect([after.type, after.amount.toFixed(2), after.taxes.toFixed(2)]).toEqual(["DEPOSIT", "800.00", "55.00"]);
    close();
  });
});

describe("payout interest review 4 fixes: the rule follows a deleted row at once", () => {
  it("deleting the deposit's opening row gives its interest back to the bank as printed, without waiting for the next open", async () => {
    const { db, close, platform, made, cashOn } = await setup();
    const before = await cashOn("2099-12-31");
    await attributeInterestPaidToBank(db);
    expect((await repo.getTransaction(db, made[0]!.id))!.type).toBe("INTEREST");
    for (const t of (await repo.allTransactions(db)).filter((x) => x.accountId === platform.id)) await perform(db, "txn.delete", { id: t.id });
    const rows = await Promise.all(made.map(async (m) => (await repo.getTransaction(db, m.id))!));
    expect(rows.map((t) => `${t.type} ${t.instrumentId} ${t.amount.toFixed(2)} ${t.taxes.toFixed(2)}`)).toEqual(["DEPOSIT null 546.00 0.00", "DEPOSIT null 546.00 0.00", "DEPOSIT null 491.00 0.00", "DEPOSIT null 491.00 0.00"]);
    expect(await cashOn("2099-12-31")).toBe(before);
    close();
  });

  it("deleting the deposit's account does too", async () => {
    const { db, close, platform, made } = await setup();
    await attributeInterestPaidToBank(db);
    await perform(db, "account.delete", { id: platform.id });
    const rows = await Promise.all(made.map(async (m) => (await repo.getTransaction(db, m.id))!));
    expect(rows.map((t) => `${t.type} ${t.instrumentId} ${t.amount.toFixed(2)}`)).toEqual(["DEPOSIT null 546.00", "DEPOSIT null 546.00", "DEPOSIT null 491.00", "DEPOSIT null 491.00"]);
    close();
  });
});
