// Money moved between accounts in two currencies: a debit in a foreign-currency bank account of the owner's and a rupee credit in
// another of their accounts within a few days, whose amounts agree at the day's exchange rate. The rule is the cross-currency
// one every pair goes by (match.ts: `matchAmount`), in this direction: a bank converts a little off the market's rate, so the
// rupees may differ from the market's by up to DEFAULT_FX_TOLERANCE_PCT (1.5%), and such a pair is a possible transfer for
// the owner to link, never linked by the app itself. Synthetic rows.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import type { Account } from "@/core/db/schema";
import { testDb } from "@/core/db/testing";
import { cashFlow } from "@/core/cashflow";
import { allTransferLinks } from "@/core/credits";
import { FxIndex } from "@/core/engine/market";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { AUTO_CONFIRM_SCORE, DEFAULT_FX_TOLERANCE_PCT, autoConfirm, confirmTransfer, listTransferLinks, suggestTransfers } from "./index";

let db: Db;
let close: () => void;
let abroad: Account;
let home: Account;

beforeEach(async () => {
  const made = await testDb();
  db = made.db;
  close = made.close;
  abroad = await repo.createAccount(db, { name: "Current", institution: "Sample Bank Abroad", type: "bank", currency: "EUR", country: "DE" });
  home = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
  // the market's rate, weekdays only: the Friday's rate stands for the weekend
  await repo.upsertFxRates(db, [
    { base: "EUR", quote: "INR", date: "2019-04-11", rate: D("78.20"), source: "test" },
    { base: "EUR", quote: "INR", date: "2019-04-12", rate: D("78.00"), source: "test" },
  ]);
});
afterEach(() => close());

const row = (account: Account, type: "WITHDRAWAL" | "DEPOSIT", tradeDate: string, amount: string, narration: string) =>
  repo.createTransaction(db, { accountId: account.id, type, tradeDate, amount: D(amount), fees: D(0), taxes: D(0), currency: account.currency, narration });

describe("a foreign-currency debit and a rupee credit", () => {
  it("are a possible transfer when the rupees are what the money is worth that day, within the tolerance; the app does not link it itself", async () => {
    // 2,500 EUR at 78.00 is 1,95,000; the bank paid 0.8% less
    const out = await row(abroad, "WITHDRAWAL", "2019-04-12", "2500", "OUTWARD TRANSFER 0001");
    const inn = await row(home, "DEPOSIT", "2019-04-12", "193440", "INWARD REMITTANCE 0001");
    // rows that are nobody's other side
    await row(abroad, "WITHDRAWAL", "2019-04-12", "20", "CARD PURCHASE BLUE MART");
    await row(home, "DEPOSIT", "2019-04-12", "2500", "NEFT CR-SAMPLE PAYER");

    const s = await suggestTransfers(db);
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ amountMatch: "fx", dayGap: 0 });
    expect([s[0]!.from.id, s[0]!.to.id]).toEqual([out.id, inn.id]);
    expect(s[0]!.fxDeviationPct).toBeCloseTo(0.8, 6);
    // a possible transfer, below the score the app links at by itself: the rate alone names no account
    expect(s[0]!.score).toBeLessThan(AUTO_CONFIRM_SCORE);
    expect((await autoConfirm(db)).linked).toEqual([]);

    // linked by the owner: one move between own accounts, and only the bank's margin was spent
    await confirmTransfer(db, { fromTxnId: out.id, toTxnId: inn.id, madeBy: "you" });
    expect((await listTransferLinks(db)).map((l) => [l.link.outTxnId, l.link.inTxnId])).toEqual([[out.id, inn.id]]);
    const fx = new FxIndex(await repo.allFxRates(db));
    const flow = cashFlow({ accounts: await repo.listAccounts(db), transactions: await repo.allTransactions(db), links: await allTransferLinks(db), marks: {}, rate: (c, d) => fx.rate(c, "INR", d) });
    const mine = flow.entries.filter((e) => e.txnId === out.id || e.txnId === inn.id);
    expect(mine.map((e) => [e.kind, e.inr.toFixed(2)])).toEqual([["out", D("2500").times(78).minus("193440").toFixed(2)]]);
  });

  it("is not one beyond the tolerance, or more than three days apart", async () => {
    expect(DEFAULT_FX_TOLERANCE_PCT).toBe(1.5);
    // 2% under the market's rate
    await row(abroad, "WITHDRAWAL", "2019-04-12", "1000", "OUTWARD TRANSFER");
    await row(home, "DEPOSIT", "2019-04-12", "76440", "INWARD REMITTANCE");
    // the right rupees, four days later
    await row(abroad, "WITHDRAWAL", "2019-04-11", "500", "OUTWARD TRANSFER");
    await row(home, "DEPOSIT", "2019-04-15", "39100", "INWARD REMITTANCE");
    expect(await suggestTransfers(db)).toEqual([]);
  });

  it("goes by the rate of the day the money left, the last one known when that day has none", async () => {
    // a Sunday: Friday's 78.00, to the paisa, credited the next day
    await row(abroad, "WITHDRAWAL", "2019-04-14", "100", "OUTWARD TRANSFER");
    await row(home, "DEPOSIT", "2019-04-15", "7800", "INWARD REMITTANCE");
    const s = await suggestTransfers(db);
    expect(s).toHaveLength(1);
    expect(s[0]).toMatchObject({ amountMatch: "fx", dayGap: 1 });
    expect(s[0]!.fxDeviationPct).toBeCloseTo(0, 6);
  });
});
