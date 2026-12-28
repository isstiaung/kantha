// An RD added by hand gets its later instalments by linking the bank's debits (owner's answer to 31a): its RD number makes the
// scanner take the debits under that number for this RD's, never a new deposit; linking is a recorded decision that replays; each
// debit takes the place of the hand row of its month, so nothing is held twice and the instalment check is satisfied.
// Synthetic data: no real deposit numbers.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { perform } from "@/core/decisions/journal";
import { loadSetup, parseSetup, serialiseSetup } from "@/core/decisions/file";
import { buildPositions } from "@/core/engine/positions";
import { D } from "@/core/model/decimal";
import { addDays, today } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { addMonths } from "./accrual";
import { depositChecks } from "./book";
import { handInstalmentsTaken } from "./rdBooking";
import { linkLateBookings, scanDepositsDetailed } from "./scan";
import type { FixedIncomeTerms } from "./terms";

type Db = Awaited<ReturnType<typeof testDb>>["db"];
const NUMBER = "000999888777";
const START = addMonths(addDays(today(), -5), -2); // three instalments due by today: START, +1 month, +2 months
const DUE = [0, 1, 2].map((k) => addMonths(START, k));

const terms: FixedIncomeTerms = {
  kind: "rd",
  principal: D(60000),
  rate: D("7"),
  startDate: START,
  maturityDate: addMonths(START, 12),
  compounding: "quarterly",
  payout: "cumulative",
  instalment: D(5000),
  months: 12,
  unit: "rupee",
  reference: NUMBER,
};

async function setUp(db: Db, debits: number) {
  const bank = await perform(db, "account.create", { institution: "Sample Bank", name: "Savings", type: "bank", currency: "INR", country: "IN" });
  await perform(db, "txn.create", { accountId: bank.id, instrumentId: null, type: "DEPOSIT", tradeDate: addDays(START, -10), quantity: null, price: null, amount: D(100000), fees: D(0), taxes: D(0), currency: "INR", narration: "Salary", notes: null });
  await perform(db, "fixedIncome.create", { accountId: bank.id, name: "Sample RD", terms, booking: "opening_balance", units: D(1) });
  // the bank takes each instalment the day after it falls due, under the RD's number
  for (const d of DUE.slice(0, debits)) await debit(db, bank.id, addDays(d, 1));
  return bank;
}

const debit = (db: Db, accountId: string, date: string) =>
  perform(db, "txn.create", { accountId, instrumentId: null, type: "WITHDRAWAL", tradeDate: date, quantity: null, price: null, amount: D(5000), fees: D(0), taxes: D(0), currency: "INR", narration: `${NUMBER}-RD INSTALLMENT`, notes: null });

async function rdRows(db: Db) {
  const rd = (await repo.listInstruments(db)).filter((i) => i.kind === "fd");
  expect(rd.length).toBe(1);
  const rows = (await repo.allTransactions(db)).filter((t) => t.instrumentId === rd[0]!.id).sort((a, b) => a.tradeDate.localeCompare(b.tradeDate) || a.type.localeCompare(b.type));
  return { instrument: rd[0]!, rows, shown: rows.map((t) => [t.type, t.tradeDate, t.quantity!.toFixed()]) };
}

describe("an RD added by hand, linked to the bank's debits", () => {
  it("is found as that RD, linked by a decision that replays, held once, nothing missing", async () => {
    const one = await testDb();
    const bank = await setUp(one.db, 3);
    // the scanner takes the three debits for the hand RD's, with its three hand rows to give way: no new deposit
    const scan = scanDepositsDetailed(await repo.allTransactions(one.db), await repo.listInstruments(one.db));
    const found = scan.candidates.filter((c) => c.accountId === bank.id);
    expect(found.length).toBe(1);
    const { instrument } = await rdRows(one.db);
    expect([found[0]!.known?.instrumentId, found[0]!.known?.entered?.length, found[0]!.bookings.length]).toEqual([instrument.id, 3, 3]);

    await perform(one.db, "deposit.add", { candidate: found[0]!, opts: {} });
    const after = await rdRows(one.db);
    // the bank's debits are the instalments now, in rupee units; the hand rows went
    expect(after.shown).toEqual(DUE.map((d) => ["BUY", addDays(d, 1), "5000"]));
    // cash is what the bank says: ₹1,00,000 in, three ₹5,000 instalments out
    const cash = buildPositions(await repo.allTransactions(one.db)).find((p) => p.accountId === bank.id && p.instrumentId === null)!;
    expect(cash.quantity.toFixed()).toBe("85000");
    // the instalment check is satisfied, and nothing is left to add
    expect(depositChecks(after.instrument, after.rows, today())).toEqual([]);
    const again = scanDepositsDetailed(await repo.allTransactions(one.db), await repo.listInstruments(one.db));
    expect(again.candidates.filter((c) => !c.adopted).length).toBe(0);

    // Start over: the same rows
    const two = await testDb();
    await loadSetup(two.db, parseSetup(await serialiseSetup(one.db)));
    expect((await rdRows(two.db)).shown).toEqual(after.shown);
    one.close();
    two.close();
  });

  it("a month the statement does not show yet keeps its hand row until its debit arrives, then the debit takes its place", async () => {
    const { db, close } = await testDb();
    const bank = await setUp(db, 2);
    const scan = scanDepositsDetailed(await repo.allTransactions(db), await repo.listInstruments(db));
    const c = scan.candidates.find((x) => x.accountId === bank.id)!;
    expect(c.known?.entered?.length).toBe(2);
    await perform(db, "deposit.add", { candidate: c, opts: {} });
    expect((await rdRows(db)).shown).toEqual([
      ["BUY", addDays(DUE[0]!, 1), "5000"],
      ["BUY", addDays(DUE[1]!, 1), "5000"],
      ["OPENING_BALANCE", DUE[2]!, "5000"],
    ]);
    // the next statement brings the third debit: linked after the import with no question, the hand row gives way
    await debit(db, bank.id, addDays(DUE[2]!, 1));
    expect(await linkLateBookings(db)).toBe(1);
    const after = await rdRows(db);
    expect(after.shown).toEqual(DUE.map((d) => ["BUY", addDays(d, 1), "5000"]));
    expect(depositChecks(after.instrument, after.rows, today())).toEqual([]);
    close();
  });
});

describe("handInstalmentsTaken", () => {
  const hand = (id: string, date: string, amount = 5000) => ({ id, type: "OPENING_BALANCE" as const, importBatchId: null, tradeDate: date, amount: D(amount) });
  const deb = (date: string, amount = 5000) => ({ tradeDate: date, amount: D(amount) });

  it("each debit takes its own month's hand row, the same whatever order they come in", () => {
    const rows = [hand("a", "2026-01-05"), hand("b", "2026-02-05"), hand("c", "2026-03-05")];
    const debits = [deb("2026-03-06"), deb("2026-01-07"), deb("2026-02-04")];
    expect(handInstalmentsTaken(debits, rows).sort()).toEqual(["a", "b", "c"]);
    expect(handInstalmentsTaken([...debits].reverse(), [...rows].reverse()).sort()).toEqual(["a", "b", "c"]);
  });

  it("never another amount, another month, an imported row or a purchase", () => {
    expect(handInstalmentsTaken([deb("2026-01-05", 6000)], [hand("a", "2026-01-05")])).toEqual([]);
    expect(handInstalmentsTaken([deb("2026-01-25")], [hand("a", "2026-01-05")])).toEqual([]);
    expect(handInstalmentsTaken([deb("2026-01-05")], [{ ...hand("a", "2026-01-05"), importBatchId: "batch" }])).toEqual([]);
    expect(handInstalmentsTaken([deb("2026-01-05")], [{ ...hand("a", "2026-01-05"), type: "BUY" as const }])).toEqual([]);
    // two debits in one month take one hand row; the other is simply linked
    expect(handInstalmentsTaken([deb("2026-01-05"), deb("2026-01-06")], [hand("a", "2026-01-05")])).toEqual(["a"]);
  });
});
