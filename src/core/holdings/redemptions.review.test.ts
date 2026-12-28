// Review: bond redemptions read from bank credits. Synthetic data only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { buildPositionBook } from "@/core/engine/positions";
import { commitImport } from "@/core/importers/commit";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { bookBondRedemptions } from "./redemptions";

type Db = Awaited<ReturnType<typeof testDb>>["db"];
type Inst = { id: string; symbol: string | null };

async function base() {
  const { db, close } = await testDb();
  const broker = await repo.createAccount(db, { name: "Demat", institution: "Broker", type: "broker", currency: "INR", country: "IN" });
  const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
  const row = (accountId: string, type: "BUY" | "DEPOSIT" | "INTEREST", date: string, amount: string, extra: Partial<repo.TransactionInput> = {}) =>
    repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", ...extra });
  const bond = (symbol: string, isin: string) => repo.createInstrument(db, { kind: "bond", name: symbol, symbol, isin, currency: "INR", assetClass: "debt", geography: "india" });
  return { db, close, broker, bank, row, bond };
}
async function coupons(db: Db, accountId: string, sha: string, lines: { date: string; inst: Inst; qty: number; perUnit: string }[]) {
  await commitImport(db, { source: "zerodha_taxpnl", accountId, currency: "INR", filename: `${sha}.xlsx`, sha256: sha, storedPath: null, params: {}, checkpoint: null, fresh: [], reportedIncome: lines.map((l) => ({ kind: "INTEREST" as const, date: l.date, instrumentId: l.inst.id, symbol: l.inst.symbol!, quantity: D(l.qty), perUnit: D(l.perUnit), amount: D(l.perUnit).times(l.qty), currency: "INR" })) });
}
const held = async (db: Db, accountId: string, instrumentId: string) => buildPositionBook(await repo.allTransactions(db)).positions().find((p) => p.accountId === accountId && p.instrumentId === instrumentId)?.quantity.toFixed() ?? "0";

// one paying agent for every government security held in the demat
const DEPO = (n: number) => `NEFT CR-SBIN0000${n}-SAMPLE DEPOSITORY SERVICES G-OWNERFULLNAME OWNERSURNAME-SBINN0000${n}`;
const ISSUER = (n: number) => `NEFT CR-ICIC0000${n}-SAMPLE CAPITAL LIMITED-OWNERFULLNAME OWNERSURNAME-ICICN0000${n}`;

describe("review: the payer's words", () => {
  it("two bonds paid by the same payer (two G-secs through one depository) still retire the one that matured", async () => {
    const { db, close, broker, bank, row, bond } = await base();
    const gs26 = await bond("725GS2026", "IN0000000001");
    const gs33 = await bond("700GS2031", "IN0000000002");
    await row(broker.id, "BUY", "2024-03-31", "25000", { instrumentId: gs26.id, quantity: D(250), price: D(100) });
    await row(broker.id, "BUY", "2024-03-31", "20000", { instrumentId: gs33.id, quantity: D(200), price: D(100) });
    await coupons(db, broker.id, "tp1", [
      { date: "2025-10-15", inst: gs26, qty: 250, perUnit: "3.625" },
      { date: "2025-11-01", inst: gs33, qty: 200, perUnit: "3.59" },
      { date: "2026-04-15", inst: gs26, qty: 250, perUnit: "3.625" },
    ]);
    // their coupons, already attributed at the bank: every one of them from the same paying agent
    await row(bank.id, "INTEREST", "2025-10-15", "906.25", { instrumentId: gs26.id, narration: DEPO(1) });
    await row(bank.id, "INTEREST", "2025-11-01", "718", { instrumentId: gs33.id, narration: DEPO(2) });
    // the first of the two matures: face 25,000 plus its last coupon
    await row(bank.id, "DEPOSIT", "2026-04-15", "25906.25", { narration: DEPO(3) });
    const r = await bookBondRedemptions(db);
    expect(r.booked).toBe(1);
    expect(await held(db, broker.id, gs26.id)).toBe("0");
    expect(await held(db, broker.id, gs33.id)).toBe("200");
    close();
  });
});

describe("review: the fraction returned", () => {
  it("an 80% part-redemption of a monthly 12% NCD is booked, not lost to 75% fitting the amount first", async () => {
    const { db, close, broker, bank, row, bond } = await base();
    const ncd = await bond("1200SCL28", "INE000S07013");
    await row(broker.id, "BUY", "2024-03-31", "100000", { instrumentId: ncd.id, quantity: D(10), price: D(10000) });
    // 12% a year paid monthly: 100 per unit of 10,000; after 80% of the face comes back, 20 per unit
    await coupons(db, broker.id, "tp1", [
      { date: "2026-04-30", inst: ncd, qty: 10, perUnit: "100" },
      { date: "2026-05-31", inst: ncd, qty: 10, perUnit: "100" },
      { date: "2026-06-30", inst: ncd, qty: 10, perUnit: "20" },
    ]);
    await row(bank.id, "INTEREST", "2026-05-05", "900", { instrumentId: ncd.id, narration: ISSUER(1) });
    await row(bank.id, "INTEREST", "2026-06-05", "900", { instrumentId: ncd.id, narration: ISSUER(2) });
    // 80,000 of principal and the month's coupon net of TDS
    await row(bank.id, "DEPOSIT", "2026-06-06", "80900", { narration: ISSUER(3) });
    const r = await bookBondRedemptions(db);
    expect(r.lines).toEqual(["1200SCL28: 8 units part-redeemed (80% of the face) for ₹80,000 with a coupon of ₹900, credited 6 Jun 2026."]);
    expect(await held(db, broker.id, ncd.id)).toBe("2");
    close();
  });
});

describe("review: one bond held in two broker accounts", () => {
  it("each account's redemption coupon pays that account's own reported line; none is left unmatched", async () => {
    const { db, close, broker, bank, row, bond } = await base();
    const other = await repo.createAccount(db, { name: "Second demat", institution: "Other broker", type: "broker", currency: "INR", country: "IN" });
    const ncd = await bond("1080SCL26", "INE000S07021");
    await row(broker.id, "BUY", "2024-03-31", "100000", { instrumentId: ncd.id, quantity: D(10), price: D(10000) });
    await row(other.id, "BUY", "2024-04-30", "100000", { instrumentId: ncd.id, quantity: D(10), price: D(10000) });
    await coupons(db, broker.id, "tpA", [{ date: "2026-06-24", inst: ncd, qty: 10, perUnit: "90" }]);
    await coupons(db, other.id, "tpB", [{ date: "2026-06-24", inst: ncd, qty: 10, perUnit: "90" }]);
    await row(bank.id, "INTEREST", "2026-03-10", "810", { instrumentId: ncd.id, narration: ISSUER(1) });
    await row(bank.id, "INTEREST", "2026-03-10", "810", { instrumentId: ncd.id, narration: ISSUER(2) });
    await row(bank.id, "DEPOSIT", "2026-07-08", "100810", { narration: ISSUER(3) });
    await row(bank.id, "DEPOSIT", "2026-07-08", "100810", { narration: ISSUER(4) });
    expect((await bookBondRedemptions(db)).booked).toBe(2);
    expect(await held(db, broker.id, ncd.id)).toBe("0");
    expect(await held(db, other.id, ncd.id)).toBe("0");
    const txns = new Map((await repo.allTransactions(db)).map((t) => [t.id, t]));
    const lines = await repo.listReportedIncome(db);
    // both lines are paid, each by an INTEREST row in its own account
    expect(lines.map((l) => (l.matchedTxnId ? txns.get(l.matchedTxnId)?.accountId : null)).sort()).toEqual([broker.id, other.id].sort());
    close();
  });
});
