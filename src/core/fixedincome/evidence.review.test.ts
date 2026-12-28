// Review: bond evidence after the fact (coupons and redemptions that arrive after terms were derived, a part-redemption
// with hand-entered terms) and Reconcile's "verified" short cut. Synthetic instruments, numbers and rows only.
import { afterEach, describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Transaction } from "@/core/db/schema";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { netWorthAt } from "@/core/engine/networth";
import { loadEngineInput, reconcileAccounts } from "@/core/reconcile";
import { couponCreditsPerUnit } from "./bondEvidence";
import { rebuildAccrualPrices } from "./book";
import { priceBondsFromEvidence } from "./scan";
import { isAssumed, serialiseTerms, termsOf, type FixedIncomeTerms } from "./terms";

type NewRow = Omit<Transaction, "id" | "createdAt">;
let seq = 0;
function row(accountId: string, instrumentId: string | null, tradeDate: string, type: Transaction["type"], amount: string, extra: Partial<NewRow> = {}): NewRow {
  seq++;
  return { accountId, instrumentId, type, tradeDate, tradeAt: null, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", fxRateToInr: null, narration: null, notes: null, groupId: null, flowClass: null, importBatchId: null, sourceRowHash: `rv${seq}`, raw: null, ...extra };
}

let close: (() => void) | null = null;
afterEach(() => {
  close?.();
  close = null;
});

async function setup() {
  const t = await testDb();
  close = t.close;
  const { db } = t;
  const mk = (name: string, institution: string, type: "broker" | "bank") => repo.createAccount(db, { name, institution, type, currency: "INR", country: "IN", status: "active", openedAt: null, closedAt: null, identifiers: {}, notes: null });
  const broker = await mk("Demat", "Sample Broker", "broker");
  const bank = await mk("Savings", "Sample Bank", "bank");
  const bond = (symbol: string, isin: string, identifiers: Record<string, string> = {}) =>
    repo.createInstrument(db, { kind: "bond", name: `Sample ${symbol}`, symbol, isin, exchange: null, currency: "INR", assetClass: "debt", subClass: "Bonds", geography: "india", liquidity: "illiquid", identifiers, priceSource: null, manualValued: false, notes: null });
  const add = async (rows: NewRow[]) => {
    for (const r of rows) await repo.createTransaction(db, r);
  };
  const valueOn = async (instrumentId: string, date: string) => netWorthAt(await loadEngineInput(db), date).valued.find((x) => x.position.instrumentId === instrumentId)!.valueInr!;
  return { db, broker, bank, bond, add, valueOn };
}

describe("review: terms derived before the evidence arrived", () => {
  it("a yearly NCD reconstructed before any bank statement: once its coupons arrive it is valued toward the next coupon, not reset monthly", async () => {
    const { db, broker, bank, bond, add, valueOn } = await setup();
    // 10 units of a 9.50% NCD at ₹10,000 face, booked from the broker's report before the bank statements were imported
    const ncd = await bond("950SAMPLE27", "INE000A07029");
    await add([row(broker.id, ncd.id, "2024-06-01", "BUY", "100000", { quantity: D(10), price: D(10000) })]);
    await priceBondsFromEvidence(db); // ImportPage after the broker import: no coupon yet, so the frequency is a default
    // the bank statements arrive: it pays yearly, 10 × 10,000 × 9.5% = 9,500
    await add([row(bank.id, ncd.id, "2025-06-01", "INTEREST", "9500"), row(bank.id, ncd.id, "2026-06-01", "INTEREST", "9500")]);
    await priceBondsFromEvidence(db); // ImportPage after the bank import, and maintenance on every open
    // 30 May 2026: 363 of the 365 days toward the 1 Jun coupon accrued → 1,00,000 + 9,500 × 363/365 = 1,09,447.95
    expect((await valueOn(ncd.id, "2026-05-30")).toFixed(2)).toBe("109447.95");
    expect(termsOf((await repo.getInstrument(db, ncd.id))!)!.couponFrequency).toBe("yearly");
  });

  it("a G-sec whose redemption is booked after its terms were derived matures on the redemption day, no longer assumed", async () => {
    const { db, broker, bank, bond, add } = await setup();
    const gsec = await bond("712GS2027", "IN0020170001");
    await add([
      row(broker.id, gsec.id, "2025-09-17", "DEPOSIT", "30000", { quantity: D(300), price: D(100) }),
      row(bank.id, gsec.id, "2025-10-22", "INTEREST", "1068"),
      row(bank.id, gsec.id, "2026-04-22", "INTEREST", "1068"),
    ]);
    await priceBondsFromEvidence(db);
    expect(termsOf((await repo.getInstrument(db, gsec.id))!)!.maturityDate).toBe("2027-10-22"); // assumed from the symbol's year
    // the next bank statement retires it
    await add([row(broker.id, gsec.id, "2026-10-22", "MATURITY", "30000", { quantity: D(300), price: D(100) })]);
    await priceBondsFromEvidence(db);
    const t = termsOf((await repo.getInstrument(db, gsec.id))!)!;
    expect(t.maturityDate).toBe("2026-10-22");
    expect(isAssumed(t, "maturityDate")).toBe(false);
  });
});

describe("review: a part-redeemed bond with terms entered by hand", () => {
  it("the coupon paid with the part-redemption is per unit of what was held while it accrued, not of what is left", async () => {
    const { db, broker, bank, bond, add, valueOn } = await setup();
    // 100 units at ₹1,000 face, 9.60% monthly on actual days: 31 days = 1,00,000 × 9.60% × 31/365 = 815.34
    const terms: FixedIncomeTerms = { kind: "bond", principal: D(100000), rate: D("9.60"), couponRate: D("9.60"), couponFrequency: "monthly", faceValue: D(1000), startDate: "2024-01-01", maturityDate: "2025-12-15", compounding: "simple", payout: "monthly" };
    const b = await bond("960SAMPLE25", "INE000B07011", serialiseTerms(terms));
    await add([
      row(broker.id, b.id, "2024-01-01", "BUY", "100000", { quantity: D(100), price: D(1000) }),
      row(bank.id, b.id, "2024-11-15", "INTEREST", "815.34"),
      row(bank.id, b.id, "2024-12-15", "INTEREST", "789.04"),
      // two fifths of the face back on 15 Jan with that month's coupon on all 100 units inside the credit
      row(broker.id, b.id, "2025-01-15", "MATURITY", "40000", { quantity: D(40), price: D(1000) }),
      row(broker.id, b.id, "2025-01-15", "INTEREST", "815.34"),
      row(bank.id, b.id, "2025-02-15", "INTEREST", "489.20"),
    ]);
    await rebuildAccrualPrices(db, (await repo.getInstrument(db, b.id))!, "2025-10-29");
    const own = (await repo.listTransactions(db, { instrumentId: b.id }, { limit: 100, offset: 0 })).rows;
    // 14 Jan, 100 units held: 1,00,000 + 815.34 × 30/31 = 1,00,789.04
    expect((await valueOn(b.id, "2025-01-14")).toFixed(2)).toBe("100789.04");
    expect(couponCreditsPerUnit(b.id, own).find((c) => c.date === "2025-01-15")!.perUnit.toFixed(4)).toBe("8.1534");
  });
});

describe("review: Reconcile's 'verified' line still looks at the ledger and the print", () => {
  const steps: [string, number][] = [["2021-08-31", 80000], ["2021-09-30", 80767], ["2021-10-31", 80767], ["2021-11-30", 80767], ["2021-12-31", 82192], ["2022-01-31", 82192], ["2022-02-28", 82192], ["2022-03-31", 83611], ["2022-04-30", 83611], ["2022-05-31", 83611], ["2022-06-30", 85070], ["2022-07-31", 85070]];
  const terms: FixedIncomeTerms = { kind: "fd", principal: D(80000), rate: D("7"), startDate: "2021-08-11", maturityDate: "2023-08-11", compounding: "quarterly", payout: "cumulative", issuer: "Sample Bank", unit: "deposit", reference: "92104XXXXX00001", maturityAmount: D(91911), convention: "periodic", rounding: "nearest" };

  async function deposit(bookings: number, lastPrint: number) {
    const { db, bank } = await setup();
    const inst = await repo.createInstrument(db, { kind: "fd", name: "FD 00001", symbol: "FD-00001", isin: null, exchange: null, currency: "INR", assetClass: "debt", subClass: "FD", geography: "india", liquidity: "locked", identifiers: serialiseTerms(terms), priceSource: "accrual", manualValued: true, notes: null });
    for (let i = 0; i < bookings; i++) await repo.createTransaction(db, row(bank.id, inst.id, "2021-08-11", "BUY", "80000", { quantity: D(1), price: D(80000) }));
    for (const [date, value] of [...steps, ["2022-08-31", lastPrint] as [string, number]]) await repo.addCheckpoint(db, { accountId: bank.id, date, kind: "holding", instrumentId: inst.id, value: D(value), currency: "INR", source: "sample" });
    await rebuildAccrualPrices(db, inst, "2026-10-29");
    const r = await reconcileAccounts(db, "2022-08-31");
    return r.find((x) => x.account.id === bank.id)!.lines.find((l) => l.instrumentId === inst.id)!;
  }

  it("the same deposit booked twice (net worth carries 2 × ₹85k) is not 'ok' against one printed balance", async () => {
    const line = await deposit(2, 85070);
    expect([line.status, line.engine!.gt(D(160000))]).toEqual(["fail", true]);
  });

  it("a print of half the balance (a part-withdrawal the ledger never saw) is not 'ok'", async () => {
    const line = await deposit(1, 42535);
    expect(line.status).toBe("fail");
  });
});
