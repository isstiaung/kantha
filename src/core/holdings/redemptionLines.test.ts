import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { commitImport } from "@/core/importers/commit";
import { overdueReportedIncome } from "@/core/income";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { bookBondRedemptions, matchRedemptionLines } from "./redemptions";

const PAYER = (n: number) => `NEFT CR-ICIC0000${n}-SAMPLE FINSERV LIMITED-OWNERFULLNAME OWNERSURNAME-ICICN0000${n}`;
const DEMAT = "1208160012345678";

// The bond was bought on a platform and delivered into the broker's demat: the platform's account holds it, and the
// broker's report lists its coupons and its redemption.
async function setup() {
  const { db, close } = await testDb();
  const broker = await repo.createAccount(db, { name: "Kite-Coin", institution: "Zerodha", type: "broker", currency: "INR", country: "IN", identifiers: { demat: DEMAT } });
  const platform = await repo.createAccount(db, { name: "Bonds", institution: "Acorn Wealth", type: "bond_platform", currency: "INR", country: "IN", identifiers: { demat: DEMAT } });
  const elsewhere = await repo.createAccount(db, { name: "Other", institution: "Other Broker", type: "broker", currency: "INR", country: "IN", identifiers: { demat: "1208160099999999" } });
  const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
  const ncd = await repo.createInstrument(db, { kind: "bond", name: "1200SFL25", symbol: "1200SFL25", isin: "INE000T07011", currency: "INR", assetClass: "debt", geography: "india" });
  const row = (accountId: string, type: "BUY" | "DEPOSIT" | "INTEREST", date: string, amount: string, extra: Partial<repo.TransactionInput> = {}) =>
    repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", ...extra });
  await row(platform.id, "BUY", "2024-03-13", "69386.80", { instrumentId: ncd.id, quantity: D(7), price: D("9912.40") });
  await row(platform.id, "DEPOSIT", "2024-03-13", "69386.80");
  // coupons already attributed to the bond at the bank
  await row(bank.id, "INTEREST", "2024-04-29", "690.41", { instrumentId: ncd.id, narration: PAYER(1) });
  await row(bank.id, "INTEREST", "2025-06-27", "713.44", { instrumentId: ncd.id, narration: PAYER(2) });
  await row(bank.id, "DEPOSIT", "2025-07-30", "70642", { narration: PAYER(3) });
  let n = 0;
  const report = (accountId: string, lines: { kind: "INTEREST" | "DIVIDEND"; date: string; perUnit: string }[]) =>
    commitImport(db, {
      source: "zerodha_taxpnl", accountId, currency: "INR", filename: `tp${++n}.xlsx`, sha256: `tp${n}`, storedPath: null, params: {}, checkpoint: null, fresh: [],
      reportedIncome: lines.map((l) => ({ kind: l.kind, date: l.date, instrumentId: ncd.id, symbol: "1200SFL25", isin: "INE000T07011", quantity: D(7), perUnit: D(l.perUnit), amount: D(l.perUnit).times(7).toDecimalPlaces(2), currency: "INR" })),
    });
  const matches = async () => {
    const txns = new Map((await repo.allTransactions(db)).map((t) => [t.id, t]));
    return (await repo.allReportedIncome(db)).map((r) => [r.date, r.amount.toFixed(2), r.matchedTxnId ? `${txns.get(r.matchedTxnId)!.type} ${txns.get(r.matchedTxnId)!.amount.toFixed(2)}` : null]);
  };
  return { db, close, broker, platform, elsewhere, bank, ncd, report, matches };
}

describe("the reported lines a bond's redemption answers", () => {
  it("the broker's report of a bond a platform's account holds in its demat: the last coupon is the one paid with the principal, the redemption's own line is the redemption", async () => {
    const { db, close, broker, report, matches } = await setup();
    await report(broker.id, [{ kind: "INTEREST", date: "2025-07-15", perUnit: "101.92" }, { kind: "DIVIDEND", date: "2025-07-30", perUnit: "10102" }]);
    expect((await bookBondRedemptions(db)).booked).toBe(1);
    expect(await matches()).toEqual([
      ["2025-07-15", "713.44", "INTEREST 642.00"],
      ["2025-07-30", "70714.00", "MATURITY 70000.00"],
    ]);
    // nothing is left as money the bank never showed
    expect(await overdueReportedIncome(db, "2025-12-21")).toEqual([]);
    close();
  });

  it("a report that comes in after the redemption was booked is answered on the next pass; again changes nothing", async () => {
    const { db, close, broker, report, matches } = await setup();
    expect((await bookBondRedemptions(db)).booked).toBe(1);
    await report(broker.id, [{ kind: "INTEREST", date: "2025-07-15", perUnit: "101.92" }, { kind: "DIVIDEND", date: "2025-07-30", perUnit: "10102" }]);
    expect(await matchRedemptionLines(db)).toBe(2);
    expect(await matchRedemptionLines(db)).toBe(0);
    expect((await matches()).map((m) => m[2])).toEqual(["INTEREST 642.00", "MATURITY 70000.00"]);
    close();
  });

  it("another demat's report of the same bond is not this redemption's; nor is a line smaller than the principal, or one far from it in time", async () => {
    const { db, close, broker, elsewhere, report, matches } = await setup();
    await report(elsewhere.id, [{ kind: "DIVIDEND", date: "2025-07-30", perUnit: "10102" }]);
    await report(broker.id, [{ kind: "DIVIDEND", date: "2025-07-30", perUnit: "9000" }, { kind: "DIVIDEND", date: "2026-01-29", perUnit: "10000" }]);
    await bookBondRedemptions(db);
    expect((await matches()).map((m) => m[2])).toEqual([null, null, null]);
    close();
  });

  it("each of two part-redemptions takes one of the report's two lines, though both are dated the last day", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Kite-Coin", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const halved = await repo.createInstrument(db, { kind: "bond", name: "1120NSPL25", symbol: "1120NSPL25", isin: "INE000N07018", currency: "INR", assetClass: "debt", geography: "india" });
    const t = (type: "BUY" | "MATURITY" | "INTEREST", date: string, amount: string, extra: Partial<repo.TransactionInput> = {}) =>
      repo.createTransaction(db, { accountId: broker.id, instrumentId: halved.id, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", ...extra });
    await t("BUY", "2024-03-20", "100000", { quantity: D(1), price: D(100000) });
    await t("MATURITY", "2025-06-28", "50000", { quantity: D("0.5"), price: D(100000), raw: { redeems: "credit-1", redemption: "partial" } });
    await t("INTEREST", "2025-06-28", "856", { raw: { redeems: "credit-1" } });
    await t("MATURITY", "2025-09-28", "50000", { quantity: D("0.5"), price: D(100000), raw: { redeems: "credit-2", redemption: "full" } });
    await t("INTEREST", "2025-09-28", "428", { raw: { redeems: "credit-2" } });
    const line = (kind: "INTEREST" | "DIVIDEND", date: string, amount: string) => ({ kind, date, instrumentId: halved.id, symbol: "1120NSPL25", isin: "INE000N07018", quantity: D(1), perUnit: D(amount), amount: D(amount), currency: "INR" });
    await commitImport(db, { source: "zerodha_taxpnl", accountId: broker.id, currency: "INR", filename: "tp.xlsx", sha256: "tp", storedPath: null, params: {}, checkpoint: null, fresh: [], reportedIncome: [line("INTEREST", "2025-06-13", "951.23"), line("INTEREST", "2025-09-13", "475.62"), line("DIVIDEND", "2025-09-28", "50000"), line("DIVIDEND", "2025-09-28", "50000")] });
    expect(await matchRedemptionLines(db)).toBe(4);
    const txns = new Map((await repo.allTransactions(db)).map((x) => [x.id, x]));
    const got = (await repo.allReportedIncome(db)).map((r) => `${r.date} ${r.amount.toFixed(2)} -> ${txns.get(r.matchedTxnId!)!.type} ${txns.get(r.matchedTxnId!)!.tradeDate}`).sort();
    expect(got).toEqual(["2025-06-13 951.23 -> INTEREST 2025-06-28", "2025-09-13 475.62 -> INTEREST 2025-09-28", "2025-09-28 50000.00 -> MATURITY 2025-06-28", "2025-09-28 50000.00 -> MATURITY 2025-09-28"]);
    close();
  });
});
