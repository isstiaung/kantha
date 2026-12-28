// Review probes (deposits exactness: terms, accrual, book, scan). Synthetic numbers; deposit numbers are made up.
// A failing test here documents a defect; delete it or move it into exactness.test.ts once fixed.
import { afterEach, describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Transaction } from "@/core/db/schema";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { buildPositionBook } from "@/core/engine/positions";
import { maturityValue } from "./accrual";
import { depositChecks, rebuildAccrualPrices } from "./book";
import { adoptDeposit, healDeposits, scanDepositsDetailed, splitRenewedDeposit } from "./scan";
import { serialiseTerms, termsOf, type FixedIncomeTerms } from "./terms";

type NewRow = Omit<Transaction, "id" | "createdAt">;
let seq = 0;
function row(accountId: string, tradeDate: string, type: Transaction["type"], amount: string, narration: string): NewRow {
  seq++;
  return { accountId, instrumentId: null, type, tradeDate, tradeAt: null, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", fxRateToInr: null, narration, notes: null, groupId: null, flowClass: null, importBatchId: null, sourceRowHash: `r${seq}`, raw: null };
}

let closeDb: (() => void) | null = null;
afterEach(() => {
  closeDb?.();
  closeDb = null;
});

async function bank(institution: string, rows: (accountId: string) => NewRow[]) {
  const { db, close } = await testDb();
  closeDb = close;
  const account = await repo.createAccount(db, { name: "Savings", institution, type: "bank", currency: "INR", country: "IN", status: "active", openedAt: null, closedAt: null, identifiers: {}, notes: null });
  for (const r of rows(account.id)) await repo.createTransaction(db, r);
  const all = async () => (await repo.listTransactions(db, { accountId: account.id }, { limit: 10_000, offset: 0 })).rows;
  const cash = async () => buildPositionBook(await all()).positions().find((p) => p.instrumentId === null)?.quantity.toFixed() ?? "0";
  return { db, account, all, cash };
}

async function priceOn(db: Awaited<ReturnType<typeof testDb>>["db"], instrumentId: string, date: string) {
  return (await repo.pricesFor(db, instrumentId)).find((p) => p.date === date)?.price;
}

function printedDeposit(terms: FixedIncomeTerms, name: string) {
  return {
    kind: "fd" as const, name, symbol: name.replace(/\W+/g, "-"), isin: null, exchange: null, currency: "INR", assetClass: "debt" as const, subClass: terms.kind === "rd" ? "RD" : "FD", geography: "india" as const, liquidity: "locked" as const,
    identifiers: serialiseTerms(terms), priceSource: "accrual", manualValued: true, notes: null,
  };
}

const own = async (db: Awaited<ReturnType<typeof testDb>>["db"], id: string) => (await repo.listTransactions(db, { instrumentId: id }, { limit: 10_000, offset: 0 })).rows;

describe("a deposit withdrawn in parts (HDFC partial premature withdrawal) is not a renewal chain", () => {
  const ref = "50300099990001";
  const parts = (a: string) => [
    row(a, "2021-02-16", "WITHDRAWAL", "100000", `FD THROUGH NET-${ref}:A N OTHER`),
    // 40,000 broken after six months with its interest, the rest closed at a year
    row(a, "2021-08-16", "DEPOSIT", "40000", `IB FD PREMAT PRINCIPAL-${ref}`),
    row(a, "2021-08-16", "INTEREST", "1000", `IB FD PREMAT INT PAID-${ref}`),
    row(a, "2022-02-16", "DEPOSIT", "60000", `${ref}-LAST PART OF DEPOSIT`),
    row(a, "2022-02-16", "INTEREST", "4200", `IB FD PREMAT INT PAID-${ref}`),
  ];
  const held = async (all: () => Promise<Transaction[]>, date: string) =>
    buildPositionBook(await all(), date).positions().filter((p) => p.instrumentId !== null).reduce((s, p) => s.plus(p.quantity), ZERO);

  it("an interest credit paid with a principal credit is a part withdrawal, not a term end", async () => {
    const { all } = await bank("HDFC Bank", parts);
    const [c] = scanDepositsDetailed(await all()).candidates;
    expect(c!.renewals).toBeUndefined();
  });

  it("adding it keeps the 60,000 left on deposit as a holding until the last part is paid", async () => {
    const { db, all, cash } = await bank("HDFC Bank", parts);
    const before = await cash();
    const [c] = scanDepositsDetailed(await all()).candidates;
    await adoptDeposit(db, c!, { issuer: "HDFC Bank" });
    expect(await cash()).toBe(before);
    // today: term 1 matures 2021-08-16 (synthetic MATURITY 1,00,000), term 2 is bought for 1,00,000 and its
    // 40,000 SELL (quantity null) closes all of it, so nothing is held from 2021-08-16 to 2022-02-16
    expect((await held(all, "2022-02-15")).gt(0)).toBe(true);
  });

  it("booked as one rupee-unit deposit, the units left are worth what the bank paid for them on the closing day", async () => {
    const { db, all } = await bank("HDFC Bank", parts);
    const [c] = scanDepositsDetailed(await all()).candidates;
    const { instrument } = await adoptDeposit(db, { ...c!, renewals: undefined }, { issuer: "HDFC Bank" });
    const units = await held(all, "2022-02-15");
    expect(units.toFixed()).toBe("60000");
    // the rate is solved as if all 1,00,000 ran the year (closure proceeds 1,05,200): 60,000 × 1.052 = 63,120
    expect((await priceOn(db, instrument.id, "2022-02-16"))!.times(units).toFixed(2)).toBe("64200.00");
  });

  it("an open deposit with one part withdrawn is still open with the rest", async () => {
    const { db, all } = await bank("HDFC Bank", (a) => parts(a).slice(0, 3));
    const [c] = scanDepositsDetailed(await all()).candidates;
    expect(c!.closedDate).toBeNull();
    await adoptDeposit(db, c!, { issuer: "HDFC Bank", ratePct: D(7), maturityDate: "2022-02-16", asOf: "2021-09-01" });
    expect((await held(all, "2021-09-01")).gt(0)).toBe(true);
  });
});

describe("a closure paid with paise", () => {
  it("an HDFC FD closed with interest 3,002.41: the series ends at 40,002.41 and no check line says the terms miss it", async () => {
    const ref = "50300099990002";
    const { db, all } = await bank("HDFC Bank", (a) => [
      row(a, "2020-11-19", "WITHDRAWAL", "37000", `FD THROUGH NET-${ref}:A N OTHER`),
      row(a, "2022-05-04", "DEPOSIT", "37000", `IB FD PREMAT PRINCIPAL-${ref}`),
      row(a, "2022-05-04", "INTEREST", "3002.41", `IB FD PREMAT INT PAID-${ref}`),
    ]);
    const [c] = scanDepositsDetailed(await all()).candidates;
    const { instrument } = await adoptDeposit(db, c!, { issuer: "HDFC Bank" });
    const inst = (await repo.getInstrument(db, instrument.id))!;
    expect((await priceOn(db, inst.id, "2022-05-04"))!.toFixed(2)).toBe("40002.41");
    expect(depositChecks(inst, await own(db, inst.id), "2026-10-29")).toEqual([]);
  });

  it("the same on an Axis-convention deposit (periodic, nearest)", async () => {
    const ref = "923040000099903";
    const { db, all } = await bank("Axis Bank", (a) => [
      row(a, "2019-09-26", "WITHDRAWAL", "28000", `MOB-TD/${ref}/A N OTHER`),
      row(a, "2021-12-13", "DEPOSIT", "32016.45", `MBB-TD/${ref}/CLOSURE`),
    ]);
    const [c] = scanDepositsDetailed(await all()).candidates;
    const { instrument } = await adoptDeposit(db, c!, { issuer: "Axis Bank" });
    const inst = (await repo.getInstrument(db, instrument.id))!;
    expect((await priceOn(db, inst.id, "2021-12-13"))!.toFixed(2)).toBe("32016.45");
    expect(depositChecks(inst, await own(db, inst.id), "2026-10-29")).toEqual([]);
  });
});

describe("a payout FD whose closing credit carries the last period's interest", () => {
  it("the scanner reads the rate from everything paid over principal, not the interest rows alone", async () => {
    const ref = "50300099990004";
    const { all } = await bank("Sample Bank", (a) => [
      row(a, "2020-03-02", "WITHDRAWAL", "100000", `FD BOOKED THROUGH NET-${ref}`),
      row(a, "2021-03-02", "INTEREST", "7000", `INT. AUTO_REDEMPTION ${ref}`),
      row(a, "2022-03-02", "INTEREST", "7000", `INT. AUTO_REDEMPTION ${ref}`),
      // principal and the third year's interest in one credit
      row(a, "2023-03-02", "DEPOSIT", "107000", `PRIN AND INT AUTO_REDEEM ${ref}`),
    ]);
    const [c] = scanDepositsDetailed(await all()).candidates;
    expect(c!.payout).toBe("yearly");
    // 21,000 over three years on 1,00,000: 7%, not 14,000 / 3 = 4.67%
    expect(c!.impliedRatePct!.toFixed(2)).toBe("7.00");
  });

  it("the closing day is what the bank paid (principal + the last year's interest)", async () => {
    const ref = "50300099990004";
    const { db, all } = await bank("Sample Bank", (a) => [
      row(a, "2020-03-02", "WITHDRAWAL", "100000", `FD BOOKED THROUGH NET-${ref}`),
      row(a, "2021-03-02", "INTEREST", "7000", `INT. AUTO_REDEMPTION ${ref}`),
      row(a, "2022-03-02", "INTEREST", "7000", `INT. AUTO_REDEMPTION ${ref}`),
      row(a, "2023-03-02", "DEPOSIT", "107000", `PRIN AND INT AUTO_REDEEM ${ref}`),
    ]);
    const [c] = scanDepositsDetailed(await all()).candidates;
    const { instrument } = await adoptDeposit(db, c!, {});
    // on the closing day it is what the bank paid
    expect((await priceOn(db, instrument.id, "2023-03-02"))!.toFixed(2)).toBe("107000.00");
    expect((await priceOn(db, instrument.id, "2023-03-01"))!.gt(106900)).toBe(true);
  });
});

describe("an auto-renewing deposit with the bank's maturity amount for its current term", () => {
  it("after the term rolls, the old term's figure is not compared with the new term's maturity (no false check line)", async () => {
    const { db } = await bank("Sample Bank", () => []);
    const t: FixedIncomeTerms = { kind: "fd", principal: D(10000), rate: D(7), startDate: "2023-04-03", maturityDate: "2023-10-03", compounding: "quarterly", payout: "cumulative", issuer: "Sample Bank", unit: "deposit", autoRenew: true, termMonths: 6, convention: "periodic", rounding: "nearest" };
    const inst = await repo.createInstrument(db, printedDeposit({ ...t, maturityAmount: maturityValue(t) }, "FD 99905"));
    expect(depositChecks(inst, [], "2023-09-20")).toEqual([]);
    await rebuildAccrualPrices(db, inst, "2023-10-20");
    const rolled = (await repo.getInstrument(db, inst.id))!;
    expect(termsOf(rolled)!.maturityDate).toBe("2024-04-03");
    expect(depositChecks(rolled, [], "2023-10-20")).toEqual([]);
  });
});

describe("series rebuild cost for ten-year deposits", () => {
  it("an HDFC (actual/actual) 120-instalment RD rebuilds in well under a second", async () => {
    const { db } = await bank("HDFC Bank", () => []);
    const t: FixedIncomeTerms = { kind: "rd", principal: D(1200000), rate: D("7.1"), startDate: "2016-01-05", maturityDate: "2026-01-05", compounding: "quarterly", payout: "cumulative", instalment: D(10000), months: 120, unit: "rupee", issuer: "HDFC Bank" };
    const inst = await repo.createInstrument(db, printedDeposit(t, "RD 99906"));
    const t0 = performance.now();
    await rebuildAccrualPrices(db, inst, "2026-10-29");
    const ms = performance.now() - t0;
    console.log(`act_act RD 120 rebuild: ${ms.toFixed(0)} ms`);
    expect(ms).toBeLessThan(1000);
  }, 120_000);

  it("a monthly-payout FD with 120 credits rebuilds in well under a second", async () => {
    const ref = "50300099990007";
    const { db, all } = await bank("HDFC Bank", (a) => [
      row(a, "2016-01-05", "WITHDRAWAL", "500000", `FD BOOKED THROUGH NET-${ref}`),
      ...Array.from({ length: 119 }, (_, i) => {
        const m = 1 + i;
        return row(a, `${2016 + Math.floor(m / 12)}-${String((m % 12) + 1).padStart(2, "0")}-05`, "INTEREST", "2900", `INT. AUTO_REDEMPTION ${ref}`);
      }),
      row(a, "2026-01-05", "DEPOSIT", "500000", `PRIN AND INT AUTO_REDEEM ${ref}`),
      row(a, "2026-01-05", "INTEREST", "2900", `INT. AUTO_REDEMPTION ${ref}`),
    ]);
    const [c] = scanDepositsDetailed(await all()).candidates;
    expect(c!.payout).toBe("monthly");
    const { instrument } = await adoptDeposit(db, c!, { issuer: "HDFC Bank" });
    const t0 = performance.now();
    await rebuildAccrualPrices(db, (await repo.getInstrument(db, instrument.id))!, "2026-10-29");
    const ms = performance.now() - t0;
    console.log(`monthly payout 120 rebuild: ${ms.toFixed(0)} ms`);
    expect(ms).toBeLessThan(1000);
  }, 120_000);
});

describe("settling a closed ten-year HDFC RD", () => {
  it("adding a closed 120-instalment RD (rate solved on actual/actual) takes under two seconds", async () => {
    const ref = "50400099990011";
    const { db, all } = await bank("HDFC Bank", (a) => [
      row(a, "2016-01-05", "WITHDRAWAL", "10000", `IB RD OPENING DR-${ref}`),
      ...Array.from({ length: 119 }, (_, i) => {
        const m = 1 + i;
        return row(a, `${2016 + Math.floor(m / 12)}-${String((m % 12) + 1).padStart(2, "0")}-05`, "WITHDRAWAL", "10000", `${ref}- RD INSTALLMENT-${i}`);
      }),
      row(a, "2026-01-05", "DEPOSIT", "1745000", `MATURED RD. TRANSFER CR ${ref}`),
    ]);
    const [c] = scanDepositsDetailed(await all()).candidates;
    const t0 = performance.now();
    await adoptDeposit(db, c!, { issuer: "HDFC Bank" });
    const ms = performance.now() - t0;
    console.log(`closed act_act RD 120 adopt: ${ms.toFixed(0)} ms`);
    expect(ms).toBeLessThan(2000);
  }, 300_000);
});

describe("renewal split under repeated maintenance and user edits", () => {
  const ref = "50300099990008";
  const rows = (a: string) => [
    row(a, "2015-03-21", "WITHDRAWAL", "32000", `FD BOOKED THROUGH NET-${ref}`),
    row(a, "2019-03-22", "INTEREST", "12285", `INT. AUTO_REDEMPTION ${ref}`),
    row(a, "2021-09-07", "DEPOSIT", "32000", `IB FD PREMAT PRINCIPAL-${ref}`),
    row(a, "2021-09-07", "INTEREST", "4343", `IB FD PREMAT INT PAID-${ref}`),
  ];
  it("a renamed old 'yearly payout' holding keeps its name, splits once, cash is unchanged, and a direct second split is a no-op", async () => {
    const { db, all, cash } = await bank("HDFC Bank", rows);
    const before = await cash();
    const [c] = scanDepositsDetailed(await all()).candidates;
    const old = await adoptDeposit(db, { ...c!, renewals: undefined, payout: "yearly" }, { issuer: "HDFC Bank" });
    await repo.updateInstrument(db, old.instrument.id, { name: "My FD" });
    expect((await healDeposits(db, "2026-10-29")).split).toEqual(["My FD"]);
    expect((await repo.getInstrument(db, old.instrument.id))!.name).toBe("My FD");
    const rescan = scanDepositsDetailed(await all(), await repo.listInstruments(db)).candidates;
    for (const x of rescan) expect(await splitRenewedDeposit(db, x)).toBeNull();
    expect((await healDeposits(db, "2026-10-29")).split).toEqual([]);
    expect((await repo.listInstruments(db)).filter((i) => i.kind === "fd")).toHaveLength(2);
    expect(await cash()).toBe(before);
  });
});

describe("an RD renewed into an FD under another number", () => {
  it("the handover MATURITY and BUY net to zero cash", async () => {
    const { db, all, cash } = await bank("HDFC Bank", (a) => [
      row(a, "2017-01-17", "WITHDRAWAL", "2000", "RD THROUGH MOBILE-50400099990009 :A N OTHER"),
      ...Array.from({ length: 11 }, (_, i) => row(a, `${2017 + Math.floor((1 + i) / 12)}-${String(((1 + i) % 12) + 1).padStart(2, "0")}-17`, "WITHDRAWAL", "2000", `50400099990009- RD INSTALLMENT-M${i}`)),
      row(a, "2018-08-30", "DEPOSIT", "24902", "IB FD PREMAT PRINCIPAL-50300099990010"),
      row(a, "2018-08-30", "INTEREST", "860", "IB FD PREMAT INT PAID-50300099990010"),
    ]);
    const before = await cash();
    const scan = scanDepositsDetailed(await all());
    const rd = scan.candidates.find((x) => x.renewedInto)!;
    const fd = scan.candidates.find((x) => x.renewedFrom)!;
    await adoptDeposit(db, rd, { issuer: "HDFC Bank" }, fd);
    expect(await cash()).toBe(before);
    expect(buildPositionBook(await all()).positions().filter((p) => p.instrumentId !== null).every((p) => p.quantity.isZero())).toBe(true);
  });
});
