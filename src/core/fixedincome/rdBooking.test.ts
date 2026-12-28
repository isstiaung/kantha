// A recurring deposit added by hand on Fixed income: one row of rupee units per instalment paid by the day
// it was added, never the whole schedule in one row; valued by its accrual; no "instalments missing" on the day; it replays the
// same rows. Synthetic data.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { perform } from "@/core/decisions/journal";
import { loadSetup, parseSetup, serialiseSetup } from "@/core/decisions/file";
import { buildPositions } from "@/core/engine/positions";
import { D } from "@/core/model/decimal";
import { addDays, today } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { addMonths, rdValueOn } from "./accrual";
import { createFixedIncomeHolding, depositChecks, holdingValueOn } from "./book";
import { principalPaid } from "./principal";
import { rdInstalmentsToBook } from "./rdBooking";
import { termsOf, type FixedIncomeTerms } from "./terms";

const rd = (startDate: string, maturityDate: string): FixedIncomeTerms => ({
  kind: "rd",
  principal: D(60000),
  rate: D("7"),
  startDate,
  maturityDate,
  compounding: "quarterly",
  payout: "cumulative",
  instalment: D(5000),
  months: 12,
  unit: "rupee",
});

describe("rdInstalmentsToBook", () => {
  it("every instalment due by the day it is added, and at least the first", () => {
    const t = rd("2026-09-05", "2027-09-05");
    expect(rdInstalmentsToBook(t, "2026-12-21").map((x) => [x.date, x.amount.toFixed(), x.n])).toEqual([
      ["2026-09-05", "5000", 1],
      ["2026-10-05", "5000", 2],
      ["2026-11-05", "5000", 3],
      ["2026-12-05", "5000", 4],
    ]);
    expect(rdInstalmentsToBook(t, "2026-09-01").map((x) => x.date)).toEqual(["2026-09-05"]);
    expect(rdInstalmentsToBook(t, "2028-01-01").length).toBe(12);
  });
});

describe("an RD added by hand", () => {
  it("is booked as the instalments paid, valued by its accrual, with nothing missing", async () => {
    const { db, close } = await testDb();
    const account = await repo.createAccount(db, { institution: "Sample Bank", name: "Savings", type: "bank", currency: "INR", country: "IN" });
    const t = rd("2026-09-05", "2027-09-05");
    const { instrument } = await createFixedIncomeHolding(db, { accountId: account.id, name: "Sample RD", terms: t, booking: "opening_balance", asOf: "2026-12-21" });
    const rows = (await repo.allTransactions(db)).filter((x) => x.instrumentId === instrument.id);
    expect(rows.map((x) => [x.type, x.tradeDate, x.quantity!.toFixed(), x.amount.toFixed()])).toEqual([
      ["OPENING_BALANCE", "2026-09-05", "5000", "5000"],
      ["OPENING_BALANCE", "2026-10-05", "5000", "5000"],
      ["OPENING_BALANCE", "2026-11-05", "5000", "5000"],
      ["OPENING_BALANCE", "2026-12-05", "5000", "5000"],
    ]);
    expect([instrument.kind, instrument.subClass, instrument.liquidity, termsOf(instrument)?.kind]).toEqual(["fd", "RD", "locked", "rd"]);
    // Principal on the page: what was paid in, ₹20,000, not the ₹60,000 the schedule makes
    expect(principalPaid(buildPositions(rows), instrument.id).toFixed()).toBe("20000");
    // worth what the four instalments have grown to, as the accrual has it
    const value = (await holdingValueOn(db, instrument, D(20000), "2026-12-21"))!;
    expect(value.minus(rdValueOn(t, "2026-12-21")).abs().lt(1)).toBe(true);
    expect(value.gt(20000)).toBe(true);
    // the instalments the deposit checks expect are all there
    expect(depositChecks(instrument, rows, "2026-12-21")).toEqual([]);
    // a month later, with no new instalment booked, the check says one is missing
    expect(depositChecks(instrument, rows, "2027-01-20").map((c) => c.kind)).toEqual(["rd_instalments_missing"]);
    close();
  });

  it("from this account's cash: each instalment is a purchase that takes the cash", async () => {
    const { db, close } = await testDb();
    const account = await repo.createAccount(db, { institution: "Sample Bank", name: "RD wallet", type: "fd_platform", currency: "INR", country: "IN" });
    const { instrument } = await createFixedIncomeHolding(db, { accountId: account.id, name: "Sample RD", terms: rd("2026-09-05", "2027-09-05"), booking: "buy", asOf: "2026-10-10" });
    const all = await repo.allTransactions(db);
    expect(all.filter((x) => x.instrumentId === instrument.id).map((x) => [x.type, x.tradeDate])).toEqual([
      ["BUY", "2026-09-05"],
      ["BUY", "2026-10-05"],
    ]);
    const cash = buildPositions(all).find((p) => p.accountId === account.id && p.instrumentId === null)!;
    expect(cash.quantity.toFixed()).toBe("-10000");
    close();
  });

  it("through the decision it books the instalments due on the decision's own day, and replays the same rows", async () => {
    const one = await testDb();
    const account = await perform(one.db, "account.create", { institution: "Sample Bank", name: "Savings", type: "bank", currency: "INR", country: "IN" });
    const start = addMonths(addDays(today(), -3), -2);
    await perform(one.db, "fixedIncome.create", { accountId: account.id, name: "Sample RD", terms: rd(start, addMonths(start, 12)), booking: "opening_balance", units: D(1) });
    const booked = (db: typeof one.db) => repo.allTransactions(db).then((r) => r.filter((x) => x.instrumentId !== null).map((x) => [x.type, x.tradeDate, x.quantity!.toFixed()]));
    const before = await booked(one.db);
    expect(before.length).toBe(3);
    const two = await testDb();
    await loadSetup(two.db, parseSetup(await serialiseSetup(one.db)));
    expect(await booked(two.db)).toEqual(before);
    one.close();
    two.close();
  });
});
