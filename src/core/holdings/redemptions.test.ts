import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { buildPositionBook, cashKey } from "@/core/engine/positions";
import { commitImport } from "@/core/importers/commit";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { bookBondRedemptions, maturityYearFromSymbol, partyWords } from "./redemptions";
import { reconstructHoldings } from "./reconstruct";

type Db = Awaited<ReturnType<typeof testDb>>["db"];
const PAYER = (n: number) => `NEFT CR-ICIC0000${n}-SAMPLE FINSERV LIMITED-OWNERFULLNAME OWNERSURNAME-ICICN0000${n}`;
const ISSUER = (n: number) => `NEFT CR-ABCD0000${n}-NORTHLINE SERVICES LIMITED-OWNERFULLNAME OWNERSURNAME-ABCDN0000${n}`;
// the same issuer paying a bond held elsewhere (another platform's demat): the name is written differently
const ISSUER_ELSEWHERE = (n: number) => `NEFT CR-ABCD0000${n}-NORTHLINE SERVICES LIMITED-OWNER FULL NAME SURNAME-ABCDN0000${n}`;

async function setup() {
  const { db, close } = await testDb();
  const broker = await repo.createAccount(db, { name: "Kite-Coin", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
  const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
  const ncd = await repo.createInstrument(db, { kind: "bond", name: "1200SFL26", symbol: "1200SFL26", isin: "INE000T07011", currency: "INR", assetClass: "debt", geography: "india" });
  const halved = await repo.createInstrument(db, { kind: "bond", name: "1120NSPL26", symbol: "1120NSPL26", isin: "INE000N07018", currency: "INR", assetClass: "debt", geography: "india" });
  const row = (accountId: string, type: "BUY" | "DEPOSIT" | "INTEREST", date: string, amount: string, extra: Partial<repo.TransactionInput> = {}) =>
    repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", ...extra });
  await row(broker.id, "BUY", "2024-03-31", "70000", { instrumentId: ncd.id, quantity: D(7), price: D(10000) });
  await row(broker.id, "BUY", "2025-03-31", "100000", { instrumentId: halved.id, quantity: D(1), price: D(100000) });
  return { db, close, broker, bank, ncd, halved, row };
}
async function coupons(db: Db, accountId: string, lines: { date: string; inst: { id: string; symbol: string | null }; qty: number; perUnit: string }[]) {
  await commitImport(db, { source: "zerodha_taxpnl", accountId, currency: "INR", filename: "tp.xlsx", sha256: "tp", storedPath: null, params: {}, checkpoint: null, fresh: [], reportedIncome: lines.map((l) => ({ kind: "INTEREST" as const, date: l.date, instrumentId: l.inst.id, symbol: l.inst.symbol!, quantity: D(l.qty), perUnit: D(l.perUnit), amount: D(l.perUnit).times(l.qty), currency: "INR" })) });
}
const held = async (db: Db, accountId: string, instrumentId: string) => buildPositionBook(await repo.allTransactions(db)).positions().find((p) => p.accountId === accountId && p.instrumentId === instrumentId)?.quantity.toFixed() ?? "0";

describe("bonds whose principal came back to the bank", () => {
  it("a credit of the whole face plus the last coupon, from the bond's own payer, in its maturity year, retires it", async () => {
    const { db, close, broker, bank, ncd, row } = await setup();
    await coupons(db, broker.id, [{ date: "2024-11-25", inst: ncd, qty: 7, perUnit: "98.63" }, { date: "2026-02-24", inst: ncd, qty: 7, perUnit: "101.92" }]);
    // coupons already attributed to the bond at the bank
    await row(bank.id, "INTEREST", "2024-12-09", "690.41", { instrumentId: ncd.id, narration: PAYER(1) });
    await row(bank.id, "INTEREST", "2026-02-06", "713.44", { instrumentId: ncd.id, narration: PAYER(2) });
    const credit = await row(bank.id, "DEPOSIT", "2026-03-11", "70642", { narration: PAYER(3) });
    const r = await bookBondRedemptions(db);
    expect(r.booked).toBe(1);
    expect(await held(db, broker.id, ncd.id)).toBe("0");
    // the broker's cash is unchanged: principal and coupon in, the whole credit out to the bank
    const cash = buildPositionBook(await repo.allTransactions(db)).get(cashKey(broker.id, "INR"))!.quantity.toFixed();
    expect(cash).toBe("-170000");
    const interest = (await repo.allTransactions(db)).find((t) => t.accountId === broker.id && t.type === "INTEREST")!;
    expect(interest.amount.toFixed()).toBe("642");
    // the reported coupon it pays is matched; the bank's credit is a transfer, not income
    expect((await repo.listReportedIncome(db, { unmatched: true })).map((l) => l.date)).toEqual(["2024-11-25"]);
    // idempotent; deleting the bank credit takes the redemption away again
    expect((await bookBondRedemptions(db)).booked).toBe(0);
    const { unlinkTransfer } = await import("@/core/transfers");
    const { transferLinks } = await import("@/core/db/schema");
    for (const l of await db.select().from(transferLinks)) await unlinkTransfer(db, l.id);
    await repo.deleteTransaction(db, credit.id);
    await bookBondRedemptions(db);
    expect(await held(db, broker.id, ncd.id)).toBe("7");
    close();
  });

  it("a credit of half the face plus a coupon is a part-redemption only when the next coupon per unit halves; the issuer's other bonds are not this one", async () => {
    const { db, close, broker, bank, halved, row } = await setup();
    await coupons(db, broker.id, [
      { date: "2025-08-25", inst: halved, qty: 1, perUnit: "951.23" },
      { date: "2025-10-23", inst: halved, qty: 1, perUnit: "859.18" },
      { date: "2026-03-25", inst: halved, qty: 1, perUnit: "951.23" },
      { date: "2026-04-25", inst: halved, qty: 1, perUnit: "475.62" },
    ]);
    await row(bank.id, "INTEREST", "2025-09-09", "951.23", { instrumentId: halved.id, narration: ISSUER(1) });
    await row(bank.id, "INTEREST", "2025-11-07", "859.18", { instrumentId: halved.id, narration: ISSUER(2) });
    // a bond of the same issuer held on another platform: same amounts, but its coupons after do not halve, and its
    // narration spells the owner differently
    await row(bank.id, "DEPOSIT", "2025-09-24", "50880", { narration: ISSUER_ELSEWHERE(3) });
    await row(bank.id, "DEPOSIT", "2025-09-25", "50880", { narration: ISSUER(4) }); // even spelled the same: the next coupon is not half
    await row(bank.id, "DEPOSIT", "2026-04-09", "50856", { narration: ISSUER(5) });
    const r = await bookBondRedemptions(db);
    expect(r.lines).toEqual(["1120NSPL26: 0.5 units part-redeemed (50% of the face) for ₹50,000 with a coupon of ₹856, credited 9 Apr 2026."]);
    expect(await held(db, broker.id, halved.id)).toBe("0.5");
    // the reconstruction does not read the 2026-04-25 coupon on 1 unit as half a unit missing
    const rc = await reconstructHoldings(db, broker.id, "2026-10-29");
    expect(rc.fromIncome).toBe(0);
    expect(await held(db, broker.id, halved.id)).toBe("0.5");
    close();
  });

  it("a whole-face credit before the year the symbol says the bond matures is not its end", async () => {
    const { db, close, broker, bank, ncd, row } = await setup();
    await coupons(db, broker.id, [{ date: "2024-11-25", inst: ncd, qty: 7, perUnit: "98.63" }]);
    await row(bank.id, "INTEREST", "2024-12-09", "690.41", { instrumentId: ncd.id, narration: PAYER(1) });
    await row(bank.id, "INTEREST", "2025-01-09", "713.44", { instrumentId: ncd.id, narration: PAYER(2) });
    await row(bank.id, "DEPOSIT", "2025-01-23", "70500", { narration: PAYER(3) });
    expect((await bookBondRedemptions(db)).booked).toBe(0);
    close();
  });

  it("reads payer words and maturity years", () => {
    expect([...partyWords(PAYER(1))].sort()).toEqual(["FINSERV", "ICIC", "ICICN", "OWNERFULLNAME", "OWNERSURNAME", "SAMPLE"]);
    expect(maturityYearFromSymbol("1200SFL26")).toBe(2026);
    expect(maturityYearFromSymbol("725GS2026")).toBe(2026);
    expect(maturityYearFromSymbol("SAMPLEOIL")).toBeNull();
  });
});
