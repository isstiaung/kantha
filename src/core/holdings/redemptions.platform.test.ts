// A platform bond (as a bond platform sells it) that repays its principal in instalments: no broker reports its
// coupons, so the part-redemption is proven by the coupon its terms expect. Synthetic data only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { buildPositionBook } from "@/core/engine/positions";
import { serialiseTerms, type FixedIncomeTerms } from "@/core/fixedincome/terms";
import { bondValueOn } from "@/core/fixedincome/accrual";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { bookBondRedemptions, nameWords, narrationNames, partyWords } from "./redemptions";

type Db = Awaited<ReturnType<typeof testDb>>["db"];

const ISSUER = (n: number) => `NEFT CR-ABCD0000${n}-NORTHLINE SERVICES PRIVATE LIMITED-OWNER NAME-ABCDN0000${n}`;
const PLATFORM = (n: number) => `NEFT CR-UTIB0000${n}-ACORN CAPITAL PRIVATE LIMITED-OWNER NAME-UTIBN0000${n}`;
const RUN_TOGETHER = (n: number) => `IMPS/P2A/00000${n}/NORTHLINESERVICES/OWNER`;

async function setup(opts: { amortising?: FixedIncomeTerms["principalFrequency"] } = {}) {
  const { db, close } = await testDb();
  const platform = await repo.createAccount(db, { name: "Bonds", institution: "Acorn Wealth", type: "bond_platform", currency: "INR", country: "IN" });
  const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
  const terms: FixedIncomeTerms = {
    kind: "bond",
    principal: D(40000),
    rate: D(12),
    startDate: "2025-01-01",
    maturityDate: "2026-01-01",
    compounding: "quarterly",
    payout: "quarterly",
    faceValue: D(10000),
    couponRate: D(12),
    couponFrequency: "quarterly",
    ...(opts.amortising ? { principalFrequency: opts.amortising } : {}),
  };
  const bond = await repo.createInstrument(db, { kind: "bond", name: "Northline Services", symbol: "INE000X07016", isin: "INE000X07016", currency: "INR", assetClass: "debt", geography: "india", identifiers: serialiseTerms(terms) });
  const row = (accountId: string, type: "OPENING_BALANCE" | "DEPOSIT", date: string, amount: string, extra: Partial<repo.TransactionInput> = {}) =>
    repo.createTransaction(db, { accountId, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", ...extra });
  await row(platform.id, "OPENING_BALANCE", "2025-01-01", "40000", { instrumentId: bond.id, quantity: D(4), price: D(10000) });
  return { db, close, platform, bank, bond, row, terms };
}
const held = async (db: Db, accountId: string, instrumentId: string) => buildPositionBook(await repo.allTransactions(db)).positions().find((p) => p.accountId === accountId && p.instrumentId === instrumentId)?.quantity.toFixed() ?? "0";

describe("platform bonds repaying principal in instalments (no reported coupons)", () => {
  it("books each quarterly instalment as a part-redemption, proven by the coupon the terms expect, whether the credit names the issuer or the platform", async () => {
    const { db, close, platform, bank, bond, row, terms } = await setup({ amortising: "quarterly" });
    // a quarter's coupon on 4 units at 12% is 1200; the bank gets it net of 10% TDS
    await row(bank.id, "DEPOSIT", "2025-04-02", "11080", { narration: ISSUER(1) }); // 1/4 of 40000 + 1080
    await row(bank.id, "DEPOSIT", "2025-07-02", "10810", { narration: PLATFORM(2) }); // 1/3 of the 30000 left + 810
    await row(bank.id, "DEPOSIT", "2025-10-02", "10600", { narration: RUN_TOGETHER(3) }); // 1/2 of the 20000 left + 600 gross
    // an unrelated credit of the same size from someone else is not this bond's
    await row(bank.id, "DEPOSIT", "2025-10-03", "10540", { narration: "NEFT CR-HDFC00001-OTHER COMPANY LIMITED-OWNER NAME" });
    const r = await bookBondRedemptions(db);
    expect(r.lines).toEqual([
      "INE000X07016: 1 unit part-redeemed (25% of the face) for ₹10,000 with a coupon of ₹1,080, credited 2 Apr 2025.",
      "INE000X07016: 1 unit part-redeemed (33.33% of the face) for ₹10,000 with a coupon of ₹810, credited 2 Jul 2025.",
      "INE000X07016: 1 unit part-redeemed (50% of the face) for ₹10,000 with a coupon of ₹600, credited 2 Oct 2025.",
    ]);
    expect(await held(db, platform.id, bond.id)).toBe("1");
    // between payments the bond is worth the units left at face plus the coupon accrued on them
    const perUnit = bondValueOn(terms, "2025-11-15");
    expect(perUnit.gt(10000)).toBe(true);
    expect(D(await held(db, platform.id, bond.id)).times(perUnit).toDecimalPlaces(0).toFixed()).toBe(D(10000).plus(D(10000).times("0.12").times(45).div(365)).toDecimalPlaces(0).toFixed());
    // the last instalment at maturity retires it
    await row(bank.id, "DEPOSIT", "2026-01-02", "10270", { narration: ISSUER(4) });
    expect((await bookBondRedemptions(db)).booked).toBe(1);
    expect(await held(db, platform.id, bond.id)).toBe("0");
    close();
  });

  it("a bond that repays at maturity is not part-redeemed by a credit that happens to fit a fraction", async () => {
    const { db, close, platform, bank, bond, row } = await setup({ amortising: "at_maturity" });
    await row(bank.id, "DEPOSIT", "2025-04-02", "11080", { narration: ISSUER(1) });
    expect((await bookBondRedemptions(db)).booked).toBe(0);
    expect(await held(db, platform.id, bond.id)).toBe("4");
    close();
  });

  it("payer words: the issuer's or the platform's name, even run together with others", () => {
    expect(partyWords(ISSUER(1)).has("NORTHLINE")).toBe(true);
    expect(partyWords(PLATFORM(1)).has("ACORN")).toBe(true);
    expect(nameWords("Northline Services Private Limited")).toEqual(["NORTHLINE"]);
    expect(nameWords("Acorn Wealth")).toEqual(["ACORN"]);
    expect(narrationNames(RUN_TOGETHER(1), "NORTHLINE")).toBe(true);
    expect(narrationNames(PLATFORM(1), "NORTHLINE")).toBe(false);
  });
});
