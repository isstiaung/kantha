// Behaviours the deposit exactness audit found unpinned, one block per finding.
// All numbers are synthetic, rounded as the bank rounds them; deposit numbers are made up.
import { afterEach, describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Instrument, Transaction } from "@/core/db/schema";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { buildPositionBook } from "@/core/engine/positions";
import { fdValueOn, maturityValue, unitValueOn } from "./accrual";
import { accruedAnchors, accruedAsOf, applyPrintedTerms, depositChecks, printedValueBasis, rebuildAccrualPrices } from "./book";
import { adoptDeposit, healDeposits, linkLateBookings, regularCadence, scanDepositsDetailed } from "./scan";
import { depositTerm, isAssumed, rolledMaturity, serialiseTerms, termsOf, type FixedIncomeTerms } from "./terms";

type NewRow = Omit<Transaction, "id" | "createdAt">;
let seq = 0;
function row(accountId: string, tradeDate: string, type: Transaction["type"], amount: string, narration: string): NewRow {
  seq++;
  return { accountId, instrumentId: null, type, tradeDate, tradeAt: null, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", fxRateToInr: null, narration, notes: null, groupId: null, flowClass: null, importBatchId: null, sourceRowHash: `x${seq}`, raw: null };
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

describe("a closed deposit's series ends exactly at what the bank paid", () => {
  it("an HDFC FD closed early: the rate is solved on the series' own model (actual/actual), not a closed form at 2 dp", async () => {
    const { db, all, cash } = await bank("HDFC Bank", (a) => [
      row(a, "2020-08-26", "WITHDRAWAL", "90000", "FD THROUGH MOBILE-50300000000031:A N OTHER"),
      row(a, "2022-03-16", "DEPOSIT", "90000", "IB FD PREMAT PRINCIPAL-50300000000031"),
      row(a, "2022-03-16", "INTEREST", "7368", "IB FD PREMAT INT PAID-50300000000031"),
    ]);
    const before = await cash();
    const [c] = scanDepositsDetailed(await all()).candidates;
    const { instrument } = await adoptDeposit(db, c!, { issuer: "HDFC Bank" });
    const t = termsOf(instrument)!;
    expect(t.maturityDate).toBe("2022-03-16");
    // the card rate it was paid at: 5.1% on actual days, the amount rounded to the nearest rupee
    expect([t.rate.toFixed(), t.convention, t.rounding]).toEqual(["5.1", "act_act", "nearest"]);
    expect(t.maturityAmount?.toFixed()).toBe("97368");
    expect((await priceOn(db, instrument.id, "2022-03-16"))!.toFixed(2)).toBe("97368.00");
    expect(maturityValue(t).toFixed()).toBe("97368");
    expect(await cash()).toBe(before);
  });

  it("an RD closed at maturity ends at its proceeds on the ledger's units", async () => {
    const { db, all } = await bank("HDFC Bank", (a) => [
      row(a, "2015-08-09", "WITHDRAWAL", "5500", "IB RD OPENING DR-50400000000032"),
      ...Array.from({ length: 23 }, (_, i) => {
        const m = 8 + i;
        return row(a, `${2015 + Math.floor(m / 12)}-${String((m % 12) + 1).padStart(2, "0")}-09`, "WITHDRAWAL", "5500", `50400000000032- RD INSTALLMENT-${i}`);
      }),
      row(a, "2017-08-09", "DEPOSIT", "142525", "MATURED RD. TRANSFER CR 50400000000032"),
    ]);
    const [c] = scanDepositsDetailed(await all()).candidates;
    expect(c!.months).toBe(24);
    const { instrument } = await adoptDeposit(db, c!, { issuer: "HDFC Bank" });
    expect(termsOf(instrument)!.rate.toFixed()).toBe("7.35");
    expect((await priceOn(db, instrument.id, "2017-08-09"))!.times(132000).toFixed(2)).toBe("142525.00");
    expect(depositChecks(instrument, await repo.listTransactions(db, { instrumentId: instrument.id }, { limit: 1000, offset: 0 }).then((r) => r.rows), "2026-10-29")).toEqual([]);
  });

  it("both legs of an RD renewed into an FD end at the amounts the bank moved and paid", async () => {
    const { db, all } = await bank("HDFC Bank", (a) => [
      row(a, "2019-10-08", "WITHDRAWAL", "8000", "RD THROUGH MOBILE-50400000000021 :A N OTHER"),
      ...Array.from({ length: 11 }, (_, i) => row(a, `${2019 + Math.floor((10 + i) / 12)}-${String(((10 + i) % 12) + 1).padStart(2, "0")}-08`, "WITHDRAWAL", "8000", `50400000000021- RD INSTALLMENT-M${i}`)),
      row(a, "2021-04-19", "DEPOSIT", "99645", "IB FD PREMAT PRINCIPAL-50300000000022"),
      row(a, "2021-04-19", "INTEREST", "2900", "IB FD PREMAT INT PAID-50300000000022"),
    ]);
    const scan = scanDepositsDetailed(await all());
    const rd = scan.candidates.find((x) => x.renewedInto)!;
    const fd = scan.candidates.find((x) => x.renewedFrom)!;
    const r = await adoptDeposit(db, rd, { issuer: "HDFC Bank" }, fd);
    expect((await priceOn(db, r.instrument.id, rd.closedDate!))!.times(96000).toFixed(2)).toBe("99645.00");
    expect((await priceOn(db, r.partner!.instrument.id, "2021-04-19"))!.toFixed(2)).toBe("102545.00");
  });
});

describe("a printed deposit is valued with the convention that reproduces its printed maturity amount", () => {
  it("an open HDFC FD: the series reaches the printed 41,466 on its maturity date, not 41,477.38", async () => {
    const { db } = await bank("HDFC Bank", () => []);
    const t: FixedIncomeTerms = { kind: "fd", principal: D(35000), rate: D("6.85"), startDate: "2020-01-09", maturityDate: "2022-07-09", compounding: "quarterly", payout: "cumulative", issuer: "HDFC Bank", unit: "deposit", maturityAmount: D(41466) };
    const inst = await repo.createInstrument(db, printedDeposit(t, "FD 00051"));
    await rebuildAccrualPrices(db, inst);
    expect((await priceOn(db, inst.id, "2022-07-09"))!.toFixed()).toBe("41466");
    expect(depositChecks(inst, [], "2026-10-29")).toEqual([]);
  });

  it("a printed amount the terms cannot reproduce is a check line, with both figures", () => {
    const t: FixedIncomeTerms = { kind: "fd", principal: D(35000), rate: D("6.85"), startDate: "2020-01-09", maturityDate: "2022-07-09", compounding: "quarterly", payout: "cumulative", issuer: "HDFC Bank", unit: "deposit", maturityAmount: D(41600) };
    const [check] = depositChecks({ id: "i", name: "FD", kind: "fd", identifiers: serialiseTerms(t) }, [], "2026-10-29");
    expect(check).toMatchObject({ kind: "maturity_amount_differs" });
    expect(check!.expected.toFixed()).toBe("41600");
    expect(check!.actual.toFixed()).toBe("41466");
  });
});

describe("a printed balance that only steps at credit dates is not an accrued value", () => {
  // month-end balances as Axis prints an FD's: interest credited at calendar quarter-ends only
  const steps: [string, number][] = [
    ["2020-02-29", 50000], ["2020-03-31", 50378], ["2020-04-30", 50378], ["2020-05-31", 50378], ["2020-06-30", 51245], ["2020-07-31", 51245], ["2020-08-31", 51245],
    ["2020-09-30", 52136], ["2020-10-31", 52136], ["2020-11-30", 52136], ["2020-12-31", 53043], ["2021-01-31", 53043], ["2021-02-28", 53043],
  ];
  const base: FixedIncomeTerms = { kind: "fd", principal: D(50000), rate: D("6.9"), startDate: "2020-02-20", maturityDate: "2022-02-20", compounding: "quarterly", payout: "cumulative", issuer: "Axis Bank", unit: "deposit", reference: "92004XXXXX00033" };

  async function withPrints(t: FixedIncomeTerms, closing?: string) {
    const { db, account } = await bank("Axis Bank", () => []);
    const inst = await repo.createInstrument(db, printedDeposit(t, "FD 00033"));
    await repo.createTransaction(db, { ...row(account.id, "2020-02-20", "BUY", "50000", "MOB-TD/920040000000033/A N OTHER"), instrumentId: inst.id, quantity: D(1), price: D(50000) });
    if (closing) await repo.createTransaction(db, { ...row(account.id, "2022-02-20", "MATURITY", closing, "TD TO For 920040000000033"), instrumentId: inst.id });
    for (const [date, value] of steps) await repo.addCheckpoint(db, { accountId: account.id, date, kind: "holding", instrumentId: inst.id, value: D(value), currency: "INR", source: "axis_relationship" });
    await rebuildAccrualPrices(db, inst);
    return { db, inst };
  }

  it("terms that reproduce the printed maturity value are not anchored at all: the series keeps accruing and ends at 57,331", async () => {
    const { db, inst } = await withPrints({ ...base, maturityAmount: D(57331), convention: "periodic", rounding: "nearest" }, "57331");
    const q = (await priceOn(db, inst.id, "2020-12-31"))!;
    const q1 = (await priceOn(db, inst.id, "2021-01-31"))!;
    const q2 = (await priceOn(db, inst.id, "2021-02-28"))!;
    expect(q1.gt(q)).toBe(true);
    expect(q2.gt(q1)).toBe(true);
    expect((await priceOn(db, inst.id, "2022-02-20"))!.toFixed()).toBe("57331");
  });

  it("without a figure to check against, only the prints where the interest changes are anchors, compared on that date", async () => {
    const t = { ...base, issuer: "Sample Bank" };
    const anchors = accruedAnchors(t, steps.map(([date, value]) => ({ date, value: D(value), units: D(1) })));
    expect(anchors.map((a) => a.date)).toEqual(["2020-03-31", "2020-06-30", "2020-09-30", "2020-12-31"]);
    const { db, inst } = await withPrints(t);
    // the series passes through the quarter-end credit and keeps accruing through the two months after it
    expect((await priceOn(db, inst.id, "2020-12-31"))!.toFixed(2)).toBe("53043.00");
    expect((await priceOn(db, inst.id, "2021-01-31"))!.gt(D(53043))).toBe(true);
    expect((await priceOn(db, inst.id, "2021-02-28"))!.gt((await priceOn(db, inst.id, "2021-01-31"))!)).toBe(true);
    // what a printed February balance is compared on: the 31 December credit
    expect(accruedAsOf(t, steps.map(([date, value]) => ({ date, value: D(value), units: D(1) })), "2021-02-28")).toBe("2020-12-31");
  });

  it("tells Reconcile which day a printed balance speaks for, and whether the terms are already verified by the bank's own figure", async () => {
    const verified = await withPrints({ ...base, maturityAmount: D(57331), convention: "periodic", rounding: "nearest" });
    const cps = await repo.allCheckpoints(verified.db);
    const own = (await repo.listTransactions(verified.db, { instrumentId: verified.inst.id }, { limit: 100, offset: 0 })).rows;
    expect(printedValueBasis(verified.inst, cps, own, "2021-02-28")).toMatchObject({ date: "2020-12-31", verified: true });
    expect(printedValueBasis(verified.inst, cps, own, "2020-12-31")).toMatchObject({ date: "2020-12-31", verified: true });
    const unverified = printedValueBasis({ ...verified.inst, identifiers: serialiseTerms({ ...base, issuer: "Sample Bank" }) }, cps, own, "2021-02-28");
    expect(unverified).toMatchObject({ date: "2020-12-31", verified: false });
    expect(unverified.paidIn.toFixed()).toBe("0");
  });

  it("an RD's printed balance steps with each instalment too: the interest part is what is compared", () => {
    const rd: FixedIncomeTerms = { kind: "rd", principal: D(60000), rate: D("6.4"), startDate: "2019-06-05", maturityDate: "2021-06-05", compounding: "quarterly", payout: "cumulative", instalment: D(2500), months: 24, unit: "rupee" };
    const prints: [string, number, number][] = [["2019-06-30", 2500, 2500], ["2019-07-31", 5000, 5000], ["2019-08-31", 7500, 7500], ["2019-09-30", 10125, 10000], ["2019-10-31", 12625, 12500], ["2019-11-30", 15125, 15000], ["2019-12-31", 17862, 17500]];
    const anchors = accruedAnchors(rd, prints.map(([date, value, units]) => ({ date, value: D(value), units: D(units) })));
    expect(anchors.map((a) => a.date)).toEqual(["2019-09-30", "2019-12-31"]);
  });

  it("a single print, or prints that change every month, are anchored as printed", () => {
    expect(accruedAnchors(base, [{ date: "2020-08-31", value: D(50900) }]).length).toBe(1);
    const rising = [["2020-08-31", 50900], ["2020-09-30", 51200], ["2020-10-31", 51500]] as const;
    expect(accruedAnchors(base, rising.map(([date, value]) => ({ date, value: D(value), units: D(1) }))).length).toBe(3);
  });
});

describe("an Axis RD's first instalment ('FUNDING TO ACC : <number>') belongs to the RD", () => {
  const ref = "916010000000018";
  const rdTerms: FixedIncomeTerms = { kind: "rd", principal: D(63000), rate: D("6.7"), startDate: "2016-03-21", maturityDate: "2017-09-21", compounding: "quarterly", payout: "cumulative", instalment: D(3500), months: 18, unit: "rupee", issuer: "Axis Bank", reference: "91601XXXXX00018", maturityAmount: D(66430), convention: "periodic", rounding: "nearest", termMonths: 18 };
  const instalments = (a: string) => Array.from({ length: 17 }, (_, i) => {
    const m = 3 + i;
    return row(a, `${2016 + Math.floor(m / 12)}-${String((m % 12) + 1).padStart(2, "0")}-21`, "WITHDRAWAL", "3500", `DEBIT VIA SI TO- RD/${ref}/A N OTHER`);
  });

  it("is the RD's booking: all 18 instalments are in the ledger, the printed 6.7% stays and the series ends at 66,430", async () => {
    const { db, all } = await bank("Axis Bank", (a) => [row(a, "2016-03-21", "WITHDRAWAL", "3500", `FUNDING TO ACC : ${ref}`), ...instalments(a), row(a, "2017-09-21", "DEPOSIT", "66430", `TO FOR ${ref}`)]);
    const printed = await repo.createInstrument(db, printedDeposit(rdTerms, "RD 00018"));
    const [c] = scanDepositsDetailed(await all(), [printed]).candidates;
    expect(c!.bookings).toHaveLength(18);
    expect(c!.principal.toFixed()).toBe("63000");
    const { instrument } = await adoptDeposit(db, c!, {});
    const t = termsOf(instrument)!;
    expect(t.rate.toFixed()).toBe("6.7");
    expect((await priceOn(db, instrument.id, "2017-09-21"))!.times(63000).toFixed(2)).toBe("66430.00");
    const own = (await repo.listTransactions(db, { instrumentId: instrument.id }, { limit: 1000, offset: 0 })).rows;
    expect(depositChecks(instrument, own, "2026-10-29")).toEqual([]);
  });

  it("added before the rule existed: the RD is short one instalment, which is reported and then linked from the statement", async () => {
    const { db, account, all } = await bank("Axis Bank", (a) => [...instalments(a), row(a, "2017-09-21", "DEPOSIT", "66430", `TO FOR ${ref}`)]);
    const printed = await repo.createInstrument(db, printedDeposit(rdTerms, "RD 00018"));
    const [c] = scanDepositsDetailed(await all(), [printed]).candidates;
    const { instrument } = await adoptDeposit(db, c!, {});
    const own = async () => (await repo.listTransactions(db, { instrumentId: instrument.id }, { limit: 1000, offset: 0 })).rows;
    const [check] = depositChecks((await repo.getInstrument(db, instrument.id))!, await own(), "2026-10-29");
    expect(check).toMatchObject({ kind: "rd_instalments_missing" });
    expect(check!.expected.minus(check!.actual).toFixed()).toBe("3500");
    // the row is in the ledger, unlinked (a bank withdrawal)
    await repo.createTransaction(db, row(account.id, "2016-03-21", "WITHDRAWAL", "3500", `FUNDING TO ACC : ${ref}`));
    expect(await linkLateBookings(db)).toBe(1);
    const inst = (await repo.getInstrument(db, instrument.id))!;
    expect(depositChecks(inst, await own(), "2026-10-29")).toEqual([]);
    expect(termsOf(inst)!.rate.toFixed()).toBe("6.7");
    expect((await priceOn(db, instrument.id, "2017-09-21"))!.times(63000).toFixed(2)).toBe("66430.00");
    // a duplicate of an instalment the RD already holds is not linked: the schedule is full
    await repo.createTransaction(db, row(account.id, "2016-04-21", "WITHDRAWAL", "3500", `DEBIT VIA SI TO- RD/${ref}/A N OTHER`));
    expect(await linkLateBookings(db)).toBe(0);
  });

  it("a UPI remark that says LAST PART OF DEPOSIT after a reference number is not a deposit closure; a deposit number leading the narration is", () => {
    const scan = scanDepositsDetailed([
      { ...row("h", "2017-01-07", "WITHDRAWAL", "1000", "UPI-50100012345678-SOMEONE@HDFCBANK-700712345678-LAST PART OF DEPOSIT"), id: "u1", createdAt: "" },
      { ...row("h", "2017-02-07", "DEPOSIT", "1000", "50300000000069-LAST PART OF DEPOSIT"), id: "u2", createdAt: "" },
    ]);
    expect(scan.candidates).toEqual([]);
    expect(scan.orphans.map((o) => o.reference)).toEqual(["50300000000069"]);
  });
});

describe("interest credits years apart are a renewal under the same number, not a yearly payout", () => {
  const ref = "50300000000071";
  const rows = (a: string) => [
    row(a, "2015-07-15", "WITHDRAWAL", "75000", `FD BOOKED THROUGH NET-${ref}`),
    row(a, "2018-07-16", "INTEREST", "20419", `INT. AUTO_REDEMPTION ${ref}`),
    row(a, "2020-12-03", "DEPOSIT", "75000", `IB FD PREMAT PRINCIPAL-${ref}`),
    row(a, "2020-12-03", "INTEREST", "10232", `IB FD PREMAT INT PAID-${ref}`),
  ];

  it("two credits years apart are no cadence; regular yearly credits are", () => {
    expect(regularCadence("2015-07-15", ["2018-07-16", "2020-12-03"])).toBeNull();
    expect(regularCadence("2017-06-06", ["2018-06-07", "2019-06-08", "2020-06-09"])).toBe("yearly");
    expect(regularCadence("2024-01-05", ["2024-02-05", "2024-03-05", "2024-04-05"])).toBe("monthly");
  });

  it("reads a five-year cumulative term whose interest was paid out and whose principal was renewed", async () => {
    const { all } = await bank("HDFC Bank", rows);
    const [c] = scanDepositsDetailed(await all()).candidates;
    expect(c!.payout).toBe("cumulative");
    expect(c!.renewals?.map((r) => [r.date, r.interest.toFixed(), r.termMonths])).toEqual([["2018-07-16", "20419", 36]]);
  });

  it("adding it books one holding per term: each ends at what the bank paid, cash is unchanged", async () => {
    const { db, all, cash } = await bank("HDFC Bank", rows);
    const before = await cash();
    const [c] = scanDepositsDetailed(await all()).candidates;
    const r = await adoptDeposit(db, c!, { issuer: "HDFC Bank" });
    expect(r.partner).toBeDefined();
    expect(await cash()).toBe(before);
    expect((await priceOn(db, r.instrument.id, "2018-07-16"))!.toFixed(2)).toBe("95419.00");
    // three days before the first term ended, the deposit was worth nearly that (a payout model would put it near its principal)
    expect((await priceOn(db, r.instrument.id, "2018-07-13"))!.gt(95300)).toBe(true);
    expect((await priceOn(db, r.partner!.instrument.id, "2020-12-03"))!.toFixed(2)).toBe("85232.00");
    const book = buildPositionBook(await all());
    expect(book.positions().filter((p) => p.instrumentId !== null).every((p) => p.quantity.isZero())).toBe(true);
    expect(scanDepositsDetailed(await all(), await repo.listInstruments(db)).candidates.every((x) => x.adopted)).toBe(true);
  });

  it("one an earlier version added as a 'yearly payout' is split into its terms by healDeposits", async () => {
    const { db, all, cash } = await bank("HDFC Bank", rows);
    const before = await cash();
    const [c] = scanDepositsDetailed(await all()).candidates;
    // what the old classification booked
    const old = await adoptDeposit(db, { ...c!, renewals: undefined, payout: "yearly" }, { issuer: "HDFC Bank" });
    expect(termsOf(old.instrument)!.payout).toBe("yearly");
    const report = await healDeposits(db, "2026-10-29");
    expect(report.split).toHaveLength(1);
    const fds = (await repo.listInstruments(db)).filter((i) => i.kind === "fd");
    expect(fds).toHaveLength(2);
    const first = fds.find((i) => i.id === old.instrument.id)!;
    const second = fds.find((i) => i.id !== old.instrument.id)!;
    expect(termsOf(first)).toMatchObject({ payout: "cumulative", maturityDate: "2018-07-16", termMonths: 36 });
    expect((await priceOn(db, first.id, "2018-07-16"))!.toFixed(2)).toBe("95419.00");
    expect((await priceOn(db, second.id, "2020-12-03"))!.toFixed(2)).toBe("85232.00");
    expect(await cash()).toBe(before);
    // running it again changes nothing
    expect((await healDeposits(db, "2026-10-29")).split).toEqual([]);
  });
});

describe("a payout deposit is valued from the credits it actually received", () => {
  it("accrues toward each credit at the rate it implies and resets on the day it lands, not on the modelled anniversary", async () => {
    const ref = "50400000000041";
    const { db, all } = await bank("HDFC Bank", (a) => [
      row(a, "2017-06-06", "WITHDRAWAL", "40000", `FD BOOKED THROUGH NET-${ref}`),
      row(a, "2018-06-07", "INTEREST", "2920", `INT. AUTO_REDEMPTION ${ref}`),
      row(a, "2019-06-08", "INTEREST", "2650", `INT. AUTO_REDEMPTION ${ref}`),
      row(a, "2020-06-09", "INTEREST", "2480", `INT. AUTO_REDEMPTION ${ref}`),
      row(a, "2020-09-14", "DEPOSIT", "40000", `IB FD PREMAT PRINCIPAL-${ref}`),
      row(a, "2020-09-14", "INTEREST", "430", `IB FD PREMAT INT PAID-${ref}`),
    ]);
    const [c] = scanDepositsDetailed(await all()).candidates;
    expect(c!.payout).toBe("yearly");
    const { instrument } = await adoptDeposit(db, c!, { issuer: "HDFC Bank" });
    // the day before the first credit: 40,000 + 2,920 × 365/366
    expect((await priceOn(db, instrument.id, "2018-06-06"))!.toFixed(2)).toBe(D(40000).plus(D(2920).times(365).div(366)).toFixed(2));
    expect((await priceOn(db, instrument.id, "2018-06-07"))!.toFixed()).toBe("40000");
    // the closing day: what the bank paid
    expect((await priceOn(db, instrument.id, "2020-09-14"))!.toFixed(2)).toBe("40430.00");
  });
});

describe("an auto-renewing deposit renews by its own term, every time", () => {
  it("a rolled maturity whose span exceeds ten years is twelve months, assumed: the second roll is a year on, not sixteen", () => {
    const t = { startDate: "2002-05-20", maturityDate: "2018-05-20", autoRenew: true };
    expect(depositTerm(t)).toEqual({ months: 12, days: 0, assumed: true });
    expect(rolledMaturity(t, "2018-06-02")).toBe("2019-05-20");
    expect(rolledMaturity({ ...t, startDate: "2003-01-15", maturityDate: "2016-01-15" }, "2017-02-01")).toBe("2018-01-15");
  });

  it("the term is written back on the first roll and used on the next, marked assumed when it was", async () => {
    const { db } = await bank("Sample Bank", () => []);
    const inst = await repo.createInstrument(db, printedDeposit({ kind: "fd", principal: D(8000), rate: D(7), startDate: "2002-05-20", maturityDate: "2018-05-20", compounding: "quarterly", payout: "cumulative", issuer: "Sample Bank", unit: "deposit", autoRenew: true }, "FD 222-1"));
    await rebuildAccrualPrices(db, inst, "2018-06-02");
    let t = termsOf((await repo.getInstrument(db, inst.id))!)!;
    expect(t).toMatchObject({ maturityDate: "2019-05-20", termMonths: 12 });
    expect(isAssumed(t, "termMonths")).toBe(true);
    await rebuildAccrualPrices(db, (await repo.getInstrument(db, inst.id))!, "2019-06-15");
    t = termsOf((await repo.getInstrument(db, inst.id))!)!;
    expect(t.maturityDate).toBe("2020-05-20");
    // the value keeps compounding from the first day: the interest is reinvested at each renewal
    expect(fdValueOn(t, "2020-05-20").toFixed(2)).toBe(D(8000).times(D("1.0175").pow(72)).toFixed(2));
  });

  it("a stored term and a 29 February start roll on the start's grid", () => {
    expect(rolledMaturity({ startDate: "2020-01-10", maturityDate: "2022-01-10", termMonths: 24 }, "2023-03-01")).toBe("2024-01-10");
    const leap = { startDate: "2024-02-29", maturityDate: "2025-02-28", termMonths: 12 };
    expect(rolledMaturity(leap, "2025-03-01")).toBe("2026-02-28");
    expect(rolledMaturity(leap, "2028-01-01")).toBe("2028-02-29");
  });

  it("a payout deposit that auto-renews keeps paying its interest out: the principal does not roll up", () => {
    const t: FixedIncomeTerms = { kind: "fd", principal: D(25000), rate: D(7), startDate: "2019-11-25", maturityDate: "2020-11-25", compounding: "quarterly", payout: "yearly", autoRenew: true, unit: "deposit" };
    const rolled = { ...t, maturityDate: rolledMaturity(t, "2023-07-10") };
    expect(rolled.maturityDate).toBe("2023-11-25");
    const v = unitValueOn(rolled, "2023-07-10");
    expect(v.gt(25000)).toBe(true);
    expect(v.lt(D(25000).times("1.07"))).toBe(true);
  });

  it("adding an open deposit as auto-renewing keeps the term it was given; the dialog's default maturity makes it assumed", async () => {
    const { db, all } = await bank("Canara Bank", (a) => [row(a, "2021-03-09", "WITHDRAWAL", "6500", "TD1234567890 TD. Payin Casa Xfer.:")]);
    const [c] = scanDepositsDetailed(await all()).candidates;
    const { instrument } = await adoptDeposit(db, c!, { ratePct: D(7), maturityDate: "2022-03-09", autoRenew: true, asOf: "2024-07-01", assumed: ["rate", "maturityDate"] });
    const t = termsOf(instrument)!;
    expect(t).toMatchObject({ maturityDate: "2025-03-09", termMonths: 12, autoRenew: true });
    expect(isAssumed(t, "termMonths")).toBe(true);
    expect(isAssumed(t, "rate")).toBe(true);
  });
});

describe("printed terms on a deposit taken as auto-renewing", () => {
  it("the bank's printed maturity is believed (no renewal), and the same summary again changes nothing and rebuilds nothing", async () => {
    const { db, all } = await bank("Axis Bank", (a) => [
      row(a, "2020-07-17", "WITHDRAWAL", "1500", "INB-RD/912345678900004/A N OTHER"),
      row(a, "2020-08-17", "WITHDRAWAL", "1500", "DEBIT VIA SI TO- RD/912345678900004/A N OTHER"),
    ]);
    const [c] = scanDepositsDetailed(await all()).candidates;
    // added with a maturity long past and no closure: taken as renewing
    const { instrument } = await adoptDeposit(db, c!, { ratePct: D(6), maturityDate: "2022-07-17", asOf: "2023-05-20" });
    expect(termsOf(instrument)!.autoRenew).toBe(true);
    const printed = serialiseTerms({ kind: "rd", principal: D(36000), rate: D("5.9"), startDate: "2020-07-17", maturityDate: "2022-07-17", compounding: "quarterly", payout: "cumulative", reference: "9XXXXXXXXX0004", unit: "rupee", instalment: D(1500), months: 24 });
    expect(await applyPrintedTerms(db, instrument, printed)).toBe(true);
    const t = termsOf((await repo.getInstrument(db, instrument.id))!)!;
    expect(t.autoRenew).toBeUndefined();
    expect(t.maturityDate).toBe("2022-07-17");
    // the next monthly statement prints the same terms: nothing to do
    expect(await applyPrintedTerms(db, (await repo.getInstrument(db, instrument.id))!, printed)).toBe(false);
  });
});

describe("existing deposits are brought up to the rules from the ledger alone (healDeposits)", () => {
  it("settles a closed deposit's 2-dp implied rate so its series ends at the proceeds", async () => {
    const { db, all } = await bank("HDFC Bank", (a) => [
      row(a, "2019-04-25", "WITHDRAWAL", "55000", "FD THROUGH NET-50300000000051:A N OTHER"),
      row(a, "2021-10-25", "INTEREST", "9944", "INT. AUTO_REDEMPTION 50300000000051"),
      row(a, "2021-10-25", "DEPOSIT", "55000", "PRIN AND INT AUTO_REDEEM 50300000000051"),
    ]);
    const [c] = scanDepositsDetailed(await all()).candidates;
    // what an older adoption stored: a 2-dp closed-form rate
    const r = await adoptDeposit(db, c!, { issuer: "HDFC", ratePct: D("6.69") });
    expect((await priceOn(db, r.instrument.id, "2021-10-25"))!.toFixed(2)).not.toBe("64944.00");
    const report = await healDeposits(db, "2026-10-29");
    expect(report.settled).toHaveLength(1);
    expect(termsOf((await repo.getInstrument(db, r.instrument.id))!)!.rate.toFixed()).toBe("6.7");
    expect((await priceOn(db, r.instrument.id, "2021-10-25"))!.toFixed(2)).toBe("64944.00");
  });

  it("leaves a deposit whose printed terms already reproduce the bank's figure as it is", async () => {
    const { db } = await bank("HDFC Bank", () => []);
    const inst: Instrument = await repo.createInstrument(db, printedDeposit({ kind: "fd", principal: D(120000), rate: D("6.45"), startDate: "2020-12-11", maturityDate: "2024-03-11", compounding: "quarterly", payout: "cumulative", issuer: "HDFC Bank", unit: "deposit", maturityAmount: D(147725) }, "FD 00052"));
    const report = await healDeposits(db, "2026-10-29");
    expect(report.settled).toEqual([]);
    expect(termsOf((await repo.getInstrument(db, inst.id))!)!.rate.toFixed()).toBe("6.45");
    expect((await priceOn(db, inst.id, "2024-03-11"))!.toFixed()).toBe("147725");
  });
});
