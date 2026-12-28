// Bonds held with no terms get them from their evidence, and are valued with the coupon accrued toward
// the payments the bank actually received. Two shapes (an NCD paying monthly on actual days,
// a G-sec paying a fixed half coupon); the instruments and rows are synthetic.
import { afterEach, describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Transaction } from "@/core/db/schema";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { netWorthAt } from "@/core/engine/networth";
import { loadEngineInput } from "@/core/reconcile/load";
import { couponFrequencyOf, couponRateFromSymbol, deriveBondTerms, maturityYearOf, suggestBondTerms } from "./bondEvidence";
import { healDeposits } from "./scan";
import { isAssumed, termsOf } from "./terms";

let seq = 0;
function row(accountId: string, instrumentId: string | null, tradeDate: string, type: Transaction["type"], amount: string, extra: Partial<Transaction> = {}): Transaction {
  seq++;
  return { id: `b${seq}`, accountId, instrumentId, type, tradeDate, tradeAt: null, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", fxRateToInr: null, narration: null, notes: null, groupId: null, flowClass: null, importBatchId: null, sourceRowHash: `bh${seq}`, raw: null, createdAt: "2026-01-01T00:00:00Z", ...extra };
}

// an NCD at 12% on ₹10,000 face, 14 units, paying monthly on actual days: 31 days = 14 × 10,000 × 12% × 31/365 = 1426.85
const ncdCoupons: [string, string][] = [["2025-05-14", "1380.82"], ["2025-06-14", "1426.85"], ["2025-07-14", "1380.82"], ["2025-08-13", "1426.85"]];
function ncdRows(broker: string, bank: string, id: string): Transaction[] {
  return [row(broker, id, "2024-06-28", "BUY", "140000", { quantity: D(14), price: D(10000) }), ...ncdCoupons.map(([d, a]) => row(bank, id, d, "INTEREST", a))];
}
const ncd = { kind: "bond" as const, symbol: "1200SFL26", isin: "INE000A07011", identifiers: {} };

describe("reading a bond's terms from its evidence", () => {
  it("reads the coupon and maturity year from the symbol, and the frequency from the payments", () => {
    expect(couponRateFromSymbol("1200SFL26")!.toFixed()).toBe("12");
    expect(couponRateFromSymbol("725GS2026")!.toFixed()).toBe("7.25");
    expect(couponRateFromSymbol("SGBMAR29X")).toBeNull();
    expect(couponRateFromSymbol("RELIANCE")).toBeNull();
    expect(maturityYearOf("1200SFL26")).toBe(2026);
    expect(maturityYearOf("725GS2026")).toBe(2026);
    expect(couponFrequencyOf(["2025-05-14", "2025-06-14", "2025-07-14"], null)).toBe("monthly");
    expect(couponFrequencyOf(["2025-06-09", "2025-12-09"], "IN0020160001")).toBe("half_yearly");
    expect(couponFrequencyOf([], "IN0020160001")).toBe("half_yearly");
  });

  it("an NCD: face from the acquisition price, 12% from the symbol, monthly from its coupons, maturity assumed from the symbol's year", () => {
    const e = deriveBondTerms(ncd, ncdRows("z", "h", "i"))!;
    expect(e.terms).toMatchObject({ kind: "bond", couponFrequency: "monthly", startDate: "2024-06-28", maturityDate: "2026-12-14" }); // on the day most coupons came, the 14th
    expect(e.terms.faceValue!.toFixed()).toBe("10000");
    expect(e.terms.couponRate!.toFixed()).toBe("12");
    expect(isAssumed(e.terms, "maturityDate")).toBe(true);
  });

  it("a G-sec retired by its redemption credit matures on that day, not an assumed one", () => {
    const rows = [
      row("z", "g", "2025-05-20", "DEPOSIT", "50000", { quantity: D(500), price: D(100) }),
      row("h", "g", "2025-06-09", "INTEREST", "1812.50"),
      row("h", "g", "2025-12-09", "INTEREST", "1812.50"),
      row("z", "g", "2026-06-09", "MATURITY", "50000", { quantity: D(500) }),
    ];
    const e = deriveBondTerms({ kind: "bond", symbol: "725GS2026", isin: "IN0020160001", identifiers: {} }, rows)!;
    expect(e.terms).toMatchObject({ maturityDate: "2026-06-09", couponFrequency: "half_yearly" });
    expect(e.basis).toBe("face value ₹100 from the price the 500 units were acquired at; 7.25% coupon from the symbol; half-yearly payments from 2 coupons paid; maturity 9 Jun 2026, the day the principal came back");
    expect(e.terms.faceValue!.toFixed()).toBe("100");
    expect(isAssumed(e.terms, "maturityDate")).toBe(false);
  });

  it("leaves alone what the evidence cannot settle: a price that is no issue face, a symbol with no coupon, a part-redemption", () => {
    expect(deriveBondTerms(ncd, [row("z", "i", "2024-06-28", "BUY", "131500", { quantity: D(14), price: D("9392.86") })])).toBeNull();
    expect(deriveBondTerms({ ...ncd, symbol: "SAMPLEBOND" }, ncdRows("z", "h", "i"))).toBeNull();
    expect(deriveBondTerms(ncd, [...ncdRows("z", "h", "i"), row("z", "i", "2025-09-15", "MATURITY", "70000", { quantity: D(7) })])).toBeNull();
  });
});

describe("a bond valued from the coupons it was paid", () => {
  let close: (() => void) | null = null;
  afterEach(() => close?.());

  it("climbs toward each coupon the bank received and is back at face the day it lands; net worth carries the accrued coupon", async () => {
    const t = await testDb();
    close = t.close;
    const { db } = t;
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Sample Broker", type: "broker", currency: "INR", country: "IN", status: "active", openedAt: null, closedAt: null, identifiers: {}, notes: null });
    const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN", status: "active", openedAt: null, closedAt: null, identifiers: {}, notes: null });
    const inst = await repo.createInstrument(db, { kind: "bond", name: "Sample NCD 12% 2026", symbol: "1200SFL26", isin: "INE000A07011", exchange: null, currency: "INR", assetClass: "debt", subClass: "Bonds", geography: "india", liquidity: "illiquid", identifiers: {}, priceSource: null, manualValued: false, notes: null });
    for (const r of ncdRows(broker.id, bank.id, inst.id)) {
      const { id: _id, createdAt: _c, ...input } = r;
      await repo.createTransaction(db, input);
    }
    const report = await healDeposits(db, "2026-10-29");
    expect(report.bonds).toEqual(["Sample NCD 12% 2026"]);
    expect(termsOf((await repo.getInstrument(db, inst.id))!)?.kind).toBe("bond");
    const price = async (d: string) => (await repo.pricesFor(db, inst.id)).find((p) => p.date === d)!.price;
    // the day before the 14 Jun coupon: 30 of its 31 days accrued, per unit
    expect((await price("2025-06-13")).times(14).toFixed(2)).toBe(D(140000).plus(D("1426.85").times(30).div(31)).toFixed(2));
    expect((await price("2025-06-14")).toFixed()).toBe("10000");
    // net worth: 1,40,000 face + 1426.85 × 30/31 accrued = 1,41,380.82 (was the bare face, 1,40,000)
    const value = netWorthAt(await loadEngineInput(db), "2025-06-13").valued.find((x) => x.position.instrumentId === inst.id)!.valueInr!;
    expect(value.toFixed(2)).toBe("141380.82");
    // a second run changes nothing
    expect((await healDeposits(db, "2026-10-29")).bonds).toEqual([]);
  });
});

// An amortising NCD that repaid part of its principal while units remain. The repayment was booked as part of a unit
// redeemed at face, so a remaining unit still stands for the full face and its coupons keep their rate. The automatic
// reading leaves it without terms; the open items suggest these. A made-up one: ₹1,00,000
// face at 11.10% paid monthly on actual days (31 days = 942.74, 30 days = 912.33), a quarter repaid on 12 Aug 2025.
describe("suggesting terms for a part-redeemed bond", () => {
  const bond = { kind: "bond" as const, symbol: "1110SAMPL25", isin: "INE000B07012", identifiers: {} };
  const rows = (): Transaction[] => [
    row("z", "k", "2024-06-03", "DEPOSIT", "100000", { quantity: D(1), price: D(100000) }),
    ...[["2024-06-12", "942.74"], ["2024-07-12", "912.33"], ["2024-08-12", "942.74"], ["2025-07-14", "912.33"]].map(([d, a]) => row("h", "k", d!, "INTEREST", a!)),
    row("z", "k", "2025-08-12", "MATURITY", "25000", { quantity: D("0.25"), price: D(100000) }),
    row("z", "k", "2025-08-12", "INTEREST", "848"),
    row("h", "k", "2025-09-12", "INTEREST", "707.06"),
  ];

  it("the automatic reading stops at the part-redemption; the suggestion reads past it with the maturity assumed", () => {
    expect(deriveBondTerms(bond, rows())).toBeNull();
    const s = suggestBondTerms(bond, rows())!;
    expect(s.terms).toMatchObject({ kind: "bond", couponFrequency: "monthly", startDate: "2024-06-03", maturityDate: "2025-12-12" }); // on the day most coupons came, the 12th
    expect([s.terms.faceValue!.toFixed(), s.terms.couponRate!.toFixed()]).toEqual(["100000", "11.1"]);
    expect(isAssumed(s.terms, "maturityDate")).toBe(true);
    // worded with the app's own formats: money with its sign in lakhs, the day as a day
    expect(s.basis).toMatch(/part-redeemed \(0\.25 units at face value on 12 Aug 2025\), so 0\.75 of 1 unit remain at face value ₹1,00,000 each/);
    expect(s.basis).toMatch(/^face value ₹1,00,000 from the price the 1 unit was acquired at; 11\.1% coupon from the symbol; monthly payments from \d+ coupons paid; maturity 12 Dec 2025, assumed from the symbol's year; part-redeemed /);
  });

  it("suggests nothing when the automatic reading settles it, after a sale, when fully redeemed, or for a repayment off face", () => {
    expect(suggestBondTerms(ncd, ncdRows("z", "h", "i"))).toBeNull();
    expect(suggestBondTerms(bond, [...rows(), row("z", "k", "2025-09-16", "SELL", "75000", { quantity: D("0.75"), price: D(100000) })])).toBeNull();
    expect(suggestBondTerms(bond, [...rows(), row("z", "k", "2025-12-15", "MATURITY", "75000", { quantity: D("0.75"), price: D(100000) })])).toBeNull();
    const offFace = rows().map((t) => (t.type === "MATURITY" ? { ...t, price: D(80000), amount: D(20000) } : t));
    expect(suggestBondTerms(bond, offFace)).toBeNull();
    expect(suggestBondTerms({ ...bond, identifiers: { kind: "bond", principal: "100000", rate: "11.10", startDate: "2024-06-03", maturityDate: "2026-06-03", compounding: "simple", payout: "monthly" } }, rows())).toBeNull();
  });
});

describe("the coupon day an assumed maturity is anchored on", () => {
  it("is the day most coupons were paid on, not the last credit's", async () => {
    const { scheduleAnchor } = await import("./bondEvidence");
    expect(scheduleAnchor(["2025-06-12", "2025-07-14", "2025-08-12", "2025-09-12", "2026-09-14"] as never)).toBe("2025-09-12"); // a real coupon date on that day keeps the schedule
    expect(scheduleAnchor(["2025-06-12", "2025-07-14"] as never)).toBe("2025-06-12");
    expect(scheduleAnchor(["2025-01-31", "2025-02-28", "2025-03-31"] as never)).toBe("2025-03-31");
    expect(scheduleAnchor(["2025-01-31", "2025-03-31", "2025-04-30"] as never)).toBe("2025-04-30");
    // the last credit carried into the next month by a holiday: the schedule stays on the 30th of June
    expect(scheduleAnchor(["2025-04-30", "2025-05-30", "2025-06-30", "2025-08-01"] as never)).toBe("2025-06-30");
  });
});
