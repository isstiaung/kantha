// A fixed coupon recurs: the coupons no report lists are read from the ones that are known.
import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import { serialiseTerms } from "@/core/fixedincome/terms";
import { commitImport, deleteImport } from "@/core/importers/commit";
import type { HashedRow } from "@/core/importers/hash";
import { MAINTENANCE_TASKS, runMaintenance } from "@/core/maintenance";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { attributeRecurringCoupons, attributeReportedIncome, couponMonthsOf, RECURRING_MARK, RECURRING_PRIOR_TYPE, releaseIncomeMatchesOf, suggestRecurringCoupons } from "./index";

const ISSUER = "NEFT CR-SAMP0000001-SAMPLE GOLD BOND ISSUER-A HOLDER-SAMPN";
const OTHER = "NEFT CR-OTHR0000002-ANOTHER COMPANY LTD-A HOLDER-OTHRN";
/** Half-yearly payment days, some moved by a weekend. */
const DAYS = ["2023-12-28", "2024-06-27", "2024-12-27", "2025-06-27", "2025-12-29", "2026-06-29"];

function credit(i: number, date: string, amount: string, narration: string): HashedRow {
  return { row: { tradeDate: date, type: "DEPOSIT", amount: D(amount), fees: D(0), taxes: D(0), currency: "INR", narration: `${narration}${2500000 + i}`, rowIndex: i, raw: { Narration: narration } }, hash: `bank-${i}-${date}-${amount}` };
}

async function setup() {
  const { db, close } = await testDb();
  const bank = await repo.createAccount(db, { name: "Savings", institution: "Northfield Bank", type: "bank", currency: "INR", country: "IN" });
  const broker = await repo.createAccount(db, { name: "Demat", institution: "Harbour Broking", type: "broker", currency: "INR", country: "IN" });
  const sgb = await repo.createInstrument(db, { name: "Sample Gold Bond 2031", symbol: "SGBSAMP31", isin: "IN0020239999", kind: "sgb", currency: "INR", assetClass: "gold", geography: "india" });
  const buy = (instrumentId: string, date: string, units: number) =>
    repo.createTransaction(db, { accountId: broker.id, instrumentId, type: "BUY", tradeDate: date, quantity: D(units), price: D(6000), amount: D(6000 * units), fees: D(0), taxes: D(0), currency: "INR" });
  return { db, close, bank, broker, sgb, buy };
}

const bankFile = (accountId: string, fresh: HashedRow[], name = "bank.csv") => ({ source: "generic", accountId, currency: "INR", filename: name, sha256: `sha-${name}`, storedPath: null, params: {}, checkpoint: null, fresh });

/** The broker's report: the three latest coupons of the instrument. */
const report = (accountId: string, instrumentId: string, amount = "2500", dates = ["2025-06-12", "2025-12-12", "2026-06-12"], name = "taxpnl.xlsx") => ({
  source: "zerodha_taxpnl",
  accountId,
  currency: "INR",
  filename: name,
  sha256: `sha-${name}`,
  storedPath: null,
  params: { parser: "zerodha_taxpnl" },
  fresh: [] as HashedRow[],
  checkpoint: null,
  reportedIncome: dates.map((date) => ({ kind: "INTEREST" as const, date, instrumentId, symbol: "SGBSAMP31", isin: "IN0020239999", quantity: D(40), perUnit: D("62.5"), amount: D(amount), currency: "INR" })),
});

const bankRows = async (db: Db, accountId: string) =>
  (await repo.listTransactions(db, { accountId }, { limit: 1000, offset: 0 })).rows
    .sort((a, b) => a.tradeDate.localeCompare(b.tradeDate) || a.amount.cmp(b.amount) || (a.narration ?? "").localeCompare(b.narration ?? ""))
    .map((t) => `${t.tradeDate} ${t.type} ${t.amount.toFixed()}-${t.taxes.toFixed()} ${t.instrumentId ? "linked" : "-"}${(t.raw as Record<string, unknown> | null)?.[RECURRING_MARK] ? " repeat" : ""}`);

describe("a coupon no report lists", () => {
  it("is the instrument's interest when the same payer paid the same money whole periods from a known coupon on the same units", async () => {
    const { db, close, bank, broker, sgb, buy } = await setup();
    await buy(sgb.id, "2023-06-20", 40);
    await commitImport(db, bankFile(bank.id, [
      // the first coupon a paisa more: the payer's rounding of a broken period
      ...DAYS.map((d, i) => credit(i, d, i === 0 ? "2500.01" : "2500", ISSUER)),
      credit(10, "2024-06-28", "2500", OTHER), // the same money on a coupon day, from somebody else
      credit(11, "2024-12-30", "2500.5", ISSUER), // not the same money
      credit(12, "2024-09-27", "2500", ISSUER), // the same money, three months off the half-yearly rhythm
    ]));
    await commitImport(db, report(broker.id, sgb.id));
    // as an import and every open run it: the report's lines, then the coupons that repeat them
    expect(await attributeReportedIncome(db)).toHaveLength(3);
    const expected = [
      "2023-12-28 INTEREST 2500.01-0 linked repeat",
      "2024-06-27 INTEREST 2500-0 linked repeat",
      "2024-06-28 DEPOSIT 2500-0 -",
      "2024-09-27 DEPOSIT 2500-0 -",
      "2024-12-27 INTEREST 2500-0 linked repeat",
      "2024-12-30 DEPOSIT 2500.5-0 -",
      "2025-06-27 INTEREST 2500-0 linked",
      "2025-12-29 INTEREST 2500-0 linked",
      "2026-06-29 INTEREST 2500-0 linked",
    ];
    expect(await bankRows(db, bank.id)).toEqual(expected);
    const typed = (await repo.allTransactions(db)).filter((t) => (t.raw as Record<string, unknown> | null)?.[RECURRING_MARK]);
    expect(typed.every((t) => t.instrumentId === sgb.id && (t.raw as Record<string, unknown>)[RECURRING_MARK] === sgb.id && (t.raw as Record<string, unknown>)[RECURRING_PRIOR_TYPE] === "DEPOSIT" && (t.raw as Record<string, unknown>).Narration !== undefined)).toBe(true);

    // again, and again as the open runs it: nothing changes, nothing is written
    const before = JSON.stringify(await repo.allTransactions(db));
    await attributeReportedIncome(db);
    expect(await attributeRecurringCoupons(db)).toHaveLength(3);
    await runMaintenance(db, MAINTENANCE_TASKS.filter((x) => x.key === "match-income"));
    expect(JSON.stringify(await repo.allTransactions(db))).toBe(before);
    close();
  });

  it("reaches the same rows whichever file comes first, and on a database an earlier version made", async () => {
    const { db, close, bank, broker, sgb, buy } = await setup();
    await commitImport(db, report(broker.id, sgb.id));
    await attributeReportedIncome(db);
    await commitImport(db, bankFile(bank.id, DAYS.slice(0, 3).map((d, i) => credit(i, d, "2500", ISSUER)), "older.csv"));
    await attributeReportedIncome(db);
    expect(await bankRows(db, bank.id)).toEqual(["2023-12-28 DEPOSIT 2500-0 -", "2024-06-27 DEPOSIT 2500-0 -", "2024-12-27 DEPOSIT 2500-0 -"]);
    await commitImport(db, bankFile(bank.id, DAYS.slice(3).map((d, i) => credit(3 + i, d, "2500", ISSUER)), "newer.csv"));
    await buy(sgb.id, "2023-06-20", 40);
    // the every-open task alone brings it up to the rule
    await runMaintenance(db, MAINTENANCE_TASKS.filter((x) => x.key === "match-income"));
    expect(await bankRows(db, bank.id)).toEqual([
      "2023-12-28 INTEREST 2500-0 linked repeat",
      "2024-06-27 INTEREST 2500-0 linked repeat",
      "2024-12-27 INTEREST 2500-0 linked repeat",
      "2025-06-27 INTEREST 2500-0 linked",
      "2025-12-29 INTEREST 2500-0 linked",
      "2026-06-29 INTEREST 2500-0 linked",
    ]);
    close();
  });

  it("is left when the units held then were not the units held at the known coupon", async () => {
    const { db, close, bank, broker, sgb, buy } = await setup();
    await buy(sgb.id, "2023-06-20", 30);
    await buy(sgb.id, "2024-03-01", 10);
    await commitImport(db, bankFile(bank.id, DAYS.map((d, i) => credit(i, d, "2500", ISSUER))));
    await commitImport(db, report(broker.id, sgb.id));
    await attributeReportedIncome(db);
    expect((await bankRows(db, bank.id)).slice(0, 3)).toEqual(["2023-12-28 DEPOSIT 2500-0 -", "2024-06-27 INTEREST 2500-0 linked repeat", "2024-12-27 INTEREST 2500-0 linked repeat"]);
    close();
  });

  it("is left when nothing is held, when one known coupon gives no rhythm, and when two instruments could claim it", async () => {
    const { db, close, bank, broker, sgb, buy } = await setup();
    // nothing held on the ledger
    await commitImport(db, bankFile(bank.id, DAYS.map((d, i) => credit(i, d, "2500", ISSUER))));
    const batch = await commitImport(db, report(broker.id, sgb.id));
    await attributeReportedIncome(db);
    expect(await suggestRecurringCoupons(db)).toEqual([]);
    // one known coupon: no rhythm to go by
    await deleteImport(db, batch.batchId);
    await buy(sgb.id, "2023-06-20", 40);
    await commitImport(db, report(broker.id, sgb.id, "2500", ["2026-06-12"], "one.xlsx"));
    expect(await attributeReportedIncome(db)).toHaveLength(1);
    expect((await bankRows(db, bank.id)).filter((r) => r.includes("repeat"))).toEqual([]);
    // a second instrument of the same payer, the same money, rhythm and units: each period's two credits could be either's
    const twin = await repo.createInstrument(db, { name: "Sample Gold Bond 2032", symbol: "SGBSAMP32", isin: "IN0020239998", kind: "sgb", currency: "INR", assetClass: "gold", geography: "india" });
    await buy(twin.id, "2023-06-20", 40);
    await commitImport(db, bankFile(bank.id, DAYS.map((d, i) => credit(20 + i, d, "2500", ISSUER)), "twin.csv"));
    await commitImport(db, report(broker.id, sgb.id, "2500", ["2025-06-12", "2025-12-12"], "rest.xlsx"));
    await commitImport(db, { ...report(broker.id, twin.id, "2500", ["2025-06-12", "2025-12-12", "2026-06-12"], "twin.xlsx"), reportedIncome: report(broker.id, twin.id).reportedIncome.map((l) => ({ ...l, symbol: "SGBSAMP32", isin: "IN0020239998" })) });
    expect(await attributeReportedIncome(db)).toHaveLength(5);
    expect((await bankRows(db, bank.id)).filter((r) => r.includes("repeat"))).toEqual([]);
    expect((await bankRows(db, bank.id)).filter((r) => r.includes("linked"))).toHaveLength(6);
    close();
  });

  it("takes its period from the bond's terms where they state one, books the credit as it arrived, and leaves what the terms' rule typed", async () => {
    const { db, close, bank, broker } = await setup();
    const terms = serialiseTerms({ kind: "bond", principal: D(100000), rate: D(11), startDate: "2024-01-15", maturityDate: "2027-01-15", compounding: "simple", payout: "quarterly", faceValue: D(10000), couponRate: D(11), couponFrequency: "quarterly", issuer: "Sample Finance Ltd" });
    const bond = await repo.createInstrument(db, { name: "Sample Finance 2027", symbol: "1100SFL27", isin: "INE999X07011", kind: "bond", currency: "INR", assetClass: "debt", geography: "india", identifiers: terms });
    await repo.createTransaction(db, { accountId: broker.id, instrumentId: bond.id, type: "BUY", tradeDate: "2024-01-15", quantity: D(10), price: D(10000), amount: D(100000), fees: D(0), taxes: D(0), currency: "INR" });
    const payer = "NEFT CR-SAMP0000003-SAMPLE FINANCE LIMITED-A HOLDER-SFLN";
    await commitImport(db, bankFile(bank.id, [credit(0, "2024-04-15", "2475", payer), credit(1, "2024-07-15", "2475", payer), credit(2, "2024-08-16", "2475", payer), credit(3, "2024-10-15", "2475", payer)]));
    // one coupon known (typed by hand, with the tax its certificate shows): 2,750 less 275
    const known = (await repo.allTransactions(db)).find((t) => t.tradeDate === "2024-10-15")!;
    await repo.updateTransaction(db, known.id, { type: "INTEREST", instrumentId: bond.id, amount: D(2750), taxes: D(275) });
    // one the terms' rule had typed as this bond's coupon is that rule's: it stays as it is, and is no known coupon either
    const fromTerms = (await repo.allTransactions(db)).find((t) => t.tradeDate === "2024-07-15")!;
    await repo.updateTransaction(db, fromTerms.id, { type: "INTEREST", instrumentId: bond.id, raw: { ...(fromTerms.raw as Record<string, unknown>), payoutOf: bond.id } });
    await attributeRecurringCoupons(db);
    // 2,475 arrived, the same money as the known coupon's 2,750 less 275: booked as it arrived, no tax worked back
    expect(await bankRows(db, bank.id)).toEqual(["2024-04-15 INTEREST 2475-0 linked repeat", "2024-07-15 INTEREST 2475-0 linked", "2024-08-16 DEPOSIT 2475-0 -", "2024-10-15 INTEREST 2750-275 linked"]);
    expect(((await repo.getTransaction(db, fromTerms.id))!.raw as Record<string, unknown>).payoutOf).toBe(bond.id);
    // one the terms' rule typed and the user typed back: not typed here either
    await repo.updateTransaction(db, fromTerms.id, { type: "DEPOSIT", instrumentId: null });
    await attributeRecurringCoupons(db);
    expect((await bankRows(db, bank.id))[1]).toBe("2024-07-15 DEPOSIT 2475-0 -");
    // the known coupon goes: the repeat is what the bank printed again
    await repo.updateTransaction(db, known.id, { type: "DEPOSIT", instrumentId: null, amount: D(2475), taxes: D(0) });
    expect(await attributeRecurringCoupons(db)).toEqual([]);
    expect(await bankRows(db, bank.id)).toEqual(["2024-04-15 DEPOSIT 2475-0 -", "2024-07-15 DEPOSIT 2475-0 -", "2024-08-16 DEPOSIT 2475-0 -", "2024-10-15 DEPOSIT 2475-0 -"]);
    // without stated terms, one known coupon tells no period
    expect(couponMonthsOf({ kind: "bond", identifiers: {} }, ["2024-10-15"])).toBeNull();
    expect(couponMonthsOf(bond, ["2024-10-15"])).toBe(3);
    expect(couponMonthsOf({ kind: "sgb", identifiers: {} }, ["2025-06-27", "2025-12-29", "2026-06-29"])).toBe(6);
    expect(couponMonthsOf({ kind: "sgb", identifiers: {} }, ["2025-06-27", "2026-06-29"])).toBe(12);
    // payments that keep no one rhythm, and a gap that is no coupon period
    expect(couponMonthsOf({ kind: "sgb", identifiers: {} }, ["2025-06-27", "2025-12-29", "2026-09-29"])).toBeNull();
    expect(couponMonthsOf({ kind: "sgb", identifiers: {} }, ["2025-06-27", "2025-07-15"])).toBeNull();
    expect(couponMonthsOf({ kind: "sgb", identifiers: {} }, ["2025-06-27", "2025-08-27"])).toBeNull();
    close();
  });

  it("stays as the user left it: a repeat typed back by hand, and a known coupon taken off its line, are not typed again", async () => {
    const { db, close, bank, broker, sgb, buy } = await setup();
    await buy(sgb.id, "2023-06-20", 40);
    await commitImport(db, bankFile(bank.id, DAYS.map((d, i) => credit(i, d, "2500", ISSUER))));
    await commitImport(db, report(broker.id, sgb.id));
    await attributeReportedIncome(db);
    const row = async (date: string) => (await repo.allTransactions(db)).find((t) => t.tradeDate === date)!;
    // a repeat the user says is not the bond's interest (an edit of the row, as the Transactions page makes it)
    await repo.updateTransaction(db, (await row("2024-06-27")).id, { type: "DEPOSIT", instrumentId: null });
    // a known coupon the user takes off its reported line
    const taken = await row("2026-06-29");
    await repo.updateTransaction(db, taken.id, { type: "DEPOSIT", instrumentId: null });
    await releaseIncomeMatchesOf(db, taken.id);
    await attributeReportedIncome(db);
    expect(await bankRows(db, bank.id)).toEqual([
      "2023-12-28 INTEREST 2500-0 linked repeat",
      "2024-06-27 DEPOSIT 2500-0 - repeat",
      "2024-12-27 INTEREST 2500-0 linked repeat",
      "2025-06-27 INTEREST 2500-0 linked",
      "2025-12-29 INTEREST 2500-0 linked",
      "2026-06-29 DEPOSIT 2500-0 -",
    ]);
    // the known coupons left a year apart tell a yearly rhythm only: the half-year repeats between them are given back
    const middle = await row("2025-12-29");
    await repo.updateTransaction(db, middle.id, { type: "DEPOSIT", instrumentId: null });
    await releaseIncomeMatchesOf(db, middle.id);
    await repo.updateTransaction(db, taken.id, { type: "INTEREST", instrumentId: sgb.id });
    await attributeRecurringCoupons(db);
    expect(await bankRows(db, bank.id)).toEqual([
      "2023-12-28 DEPOSIT 2500-0 -",
      "2024-06-27 DEPOSIT 2500-0 - repeat",
      "2024-12-27 DEPOSIT 2500-0 -",
      "2025-06-27 INTEREST 2500-0 linked",
      "2025-12-29 DEPOSIT 2500-0 -",
      "2026-06-29 INTEREST 2500-0 linked",
    ]);
    close();
  });

  it("goes back to what the bank printed when the coupon it repeats is no longer known, and to the report when one lists it", async () => {
    const { db, close, bank, broker, sgb, buy } = await setup();
    await buy(sgb.id, "2023-06-20", 40);
    await commitImport(db, bankFile(bank.id, DAYS.map((d, i) => credit(i, d, "2500", ISSUER))));
    const latest = await commitImport(db, report(broker.id, sgb.id));
    await attributeReportedIncome(db);
    // an older report now lists one of the repeats: the line takes the credit, which is a known coupon from then on
    await commitImport(db, report(broker.id, sgb.id, "2500", ["2024-06-12"], "older.xlsx"));
    expect(await attributeReportedIncome(db)).toHaveLength(1);
    expect((await bankRows(db, bank.id)).slice(0, 3)).toEqual(["2023-12-28 INTEREST 2500-0 linked repeat", "2024-06-27 INTEREST 2500-0 linked", "2024-12-27 INTEREST 2500-0 linked repeat"]);
    expect((await repo.allReportedIncome(db)).find((l) => l.date === "2024-06-12")).toMatchObject({ matchedPriorType: "DEPOSIT" });
    // the latest report is deleted: one known coupon is left, which tells no rhythm, and the repeats are plain deposits again
    await deleteImport(db, latest.batchId);
    expect(await bankRows(db, bank.id)).toEqual(["2023-12-28 DEPOSIT 2500-0 -", "2024-06-27 INTEREST 2500-0 linked", "2024-12-27 DEPOSIT 2500-0 -", "2025-06-27 DEPOSIT 2500-0 -", "2025-12-29 DEPOSIT 2500-0 -", "2026-06-29 DEPOSIT 2500-0 -"]);
    expect((await repo.allTransactions(db)).every((t) => (t.raw as Record<string, unknown> | null)?.[RECURRING_MARK] === undefined)).toBe(true);
    close();
  });

  it("is never read from a deposit's interest, a credit that names nobody, or a person's payment", async () => {
    const { db, close, bank, broker, sgb, buy } = await setup();
    await buy(sgb.id, "2023-06-20", 40);
    const nobody = "INTEREST ON GOLD BOND ";
    await commitImport(db, bankFile(bank.id, [...DAYS.map((d, i) => credit(i, d, "2500", nobody)), credit(10, "2024-06-27", "2500", "UPI-SAMPLE GOLD BOND ISSUER-payer@bank-")]));
    for (const d of DAYS.slice(3)) await repo.updateTransaction(db, (await repo.allTransactions(db)).find((t) => t.tradeDate === d)!.id, { type: "INTEREST", instrumentId: sgb.id });
    // an FD's monthly interest, typed by hand, in the same bank
    const fd = await repo.createInstrument(db, { name: "FD 1", symbol: "FD-1", isin: null, kind: "fd", currency: "INR", assetClass: "debt", geography: "india" });
    await repo.createTransaction(db, { accountId: broker.id, instrumentId: fd.id, type: "BUY", tradeDate: "2023-01-01", quantity: D(1), price: D(100000), amount: D(100000), fees: D(0), taxes: D(0), currency: "INR" });
    await commitImport(db, bankFile(bank.id, ["2024-01-05", "2024-02-05", "2024-03-05", "2024-04-05"].map((d, i) => credit(30 + i, d, "600", "NEFT CR-SAMP0000004-SAMPLE DEPOSITS LIMITED-A HOLDER-SDLN")), "fd.csv"));
    for (const d of ["2024-03-05", "2024-04-05"]) await repo.updateTransaction(db, (await repo.allTransactions(db)).find((t) => t.tradeDate === d)!.id, { type: "INTEREST", instrumentId: fd.id });
    expect(await attributeRecurringCoupons(db)).toEqual([]);
    close();
  });
});
