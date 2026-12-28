// An RD or FD added by hand with its number after the app had added the same deposit by itself from the bank's rows: the
// app's copy gives way, the bank's rows are the hand deposit's, it keeps the name typed, and the result is the same as when the
// hand deposit came first, a Start over's replay included. Synthetic data only.
import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import { afterImportCommitted, loadSetup, parseSetup, perform, serialiseSetup } from "@/core/decisions";
import { setupStatus } from "@/core/decisions/journal";
import { buildPositions } from "@/core/engine/positions";
import { withLedgerLock } from "@/core/ledgerLock";
import { D, ZERO } from "@/core/model/decimal";
import { addDays, today } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { afterImport } from "@/core/importers/afterImport";
import { commitImport } from "@/core/importers/commit";
import type { HashedRow } from "@/core/importers/hash";
import { afterStatements } from "@/core/importers/statementImport";
import type { CanonicalRow } from "@/core/importers/types";
import { addMonths } from "./accrual";
import { listAppAddedDeposits } from "./appAdded";
import { termsOf, type FixedIncomeTerms } from "./terms";

const NUMBER = "000999888666";
const START = addMonths(addDays(today(), -5), -2);
const DUE = [0, 1, 2].map((k) => addMonths(START, k));
const terms: FixedIncomeTerms = { kind: "rd", principal: D(60000), rate: D("6.8"), startDate: START, maturityDate: addMonths(START, 12), compounding: "quarterly", payout: "cumulative", instalment: D(5000), months: 12, unit: "rupee", reference: NUMBER };

type Line = [date: string, type: CanonicalRow["type"], amount: string, narration: string];
async function statement(db: Db, accountId: string, file: string, opening: string, lines: Line[]): Promise<void> {
  let balance = D(opening);
  const fresh: HashedRow[] = lines.map(([date, type, amount, narration], i) => {
    balance = type === "WITHDRAWAL" ? balance.minus(amount) : balance.plus(amount);
    return { row: { tradeDate: date, type, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration, balance, rowIndex: i, raw: {} }, hash: `${file}-${i}` };
  });
  await commitImport(db, { source: "generic", accountId, currency: "INR", filename: `${file}.csv`, sha256: Buffer.from(file).toString("hex").padEnd(64, "0"), storedPath: null, params: {}, fresh, checkpoint: { date: lines.at(-1)![0], balance } });
}
const OLD: Line[] = [[addDays(START, -10), "DEPOSIT", "100000", "SALARY SAMPLE EMPLOYER"]];
// two of the three months' debits are in the statements; the third month keeps its hand row
const NEW: Line[] = DUE.slice(0, 2).map((d) => [addDays(d, 1), "WITHDRAWAL", "5000", `${NUMBER}-RD INSTALLMENT`] as Line);

async function state(db: Db, accountId: string) {
  const fds = (await repo.listInstruments(db)).filter((i) => i.kind === "fd");
  const txns = await repo.allTransactions(db);
  const pos = buildPositions(txns);
  return {
    deposits: fds.length,
    names: fds.map((f) => f.name),
    rate: fds.map((f) => termsOf(f)?.rate.toFixed()),
    principalHeld: pos.filter((p) => p.instrumentId !== null && fds.some((f) => f.id === p.instrumentId)).reduce((s, p) => s.plus(p.quantity), ZERO).toFixed(),
    cash: pos.find((p) => p.accountId === accountId && p.instrumentId === null)?.quantity.toFixed(),
    rows: txns.filter((t) => t.instrumentId !== null).map((t) => `${t.tradeDate} ${t.type} ${t.amount.toFixed()}`).sort(),
  };
}

const create = (accountId: string, t: FixedIncomeTerms = terms, name = "Sample RD") => ({ accountId, name, terms: t, booking: "opening_balance" as const, units: D(1) });
const bank = (db: Db) => repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });

/** The statements first (the app adds the deposit by itself), then the hand deposit; then a Start over of that. */
async function statementsFirst(newLines: Line[], hand: (accountId: string) => ReturnType<typeof create>) {
  const two = await testDb();
  const bank2 = await bank(two.db);
  await statement(two.db, bank2.id, "old", "0", OLD);
  await afterStatements(two.db, bank2, { committed: true });
  await statement(two.db, bank2.id, "new", "100000", newLines);
  await afterStatements(two.db, bank2, { committed: true });
  const appAdded = (await listAppAddedDeposits(two.db)).length;
  await perform(two.db, "fixedIncome.create", hand(bank2.id));
  const after = { appAdded, left: (await listAppAddedDeposits(two.db)).length, ...(await state(two.db, bank2.id)) };
  const setup = await serialiseSetup(two.db);
  const three = await testDb();
  const bank3 = await bank(three.db);
  await withLedgerLock(three.db, () => loadSetup(three.db, parseSetup(setup)));
  await statement(three.db, bank3.id, "old", "0", OLD);
  await afterStatements(three.db, bank3, { committed: true, auto: false });
  await statement(three.db, bank3.id, "new", "100000", newLines);
  await afterStatements(three.db, bank3, { committed: true, auto: false });
  await afterImport(three.db, { accountId: bank3.id });
  await afterImportCommitted(three.db);
  const rebuilt = { failed: (await setupStatus(three.db)).failed.map((f) => f.what), ...(await state(three.db, bank3.id)) };
  two.close();
  three.close();
  return { after, rebuilt };
}

describe("a hand deposit added after the app added it from the bank's rows", () => {
  it("an RD takes the app's copy over: held once, its name and terms, the debits as its instalments, a hand row only for the month without one", async () => {
    // the hand RD first
    const one = await testDb();
    const bank1 = await bank(one.db);
    await statement(one.db, bank1.id, "old", "0", OLD);
    await afterStatements(one.db, bank1, { committed: true });
    await perform(one.db, "fixedIncome.create", create(bank1.id));
    await statement(one.db, bank1.id, "new", "100000", NEW);
    await afterStatements(one.db, bank1, { committed: true });
    const handFirst = await state(one.db, bank1.id);
    expect(handFirst).toEqual({
      deposits: 1,
      names: ["Sample RD"],
      rate: ["6.8"],
      principalHeld: "15000",
      cash: "90000",
      rows: [`${addDays(DUE[0]!, 1)} BUY 5000`, `${addDays(DUE[1]!, 1)} BUY 5000`, `${DUE[2]} OPENING_BALANCE 5000`].sort(),
    });
    one.close();

    const { after, rebuilt } = await statementsFirst(NEW, (id) => create(id));
    expect(after).toEqual({ appAdded: 1, left: 0, ...handFirst });
    expect(rebuilt).toEqual({ failed: [], ...handFirst });
  }, 60_000);

  it("an FD does the same: held once, its name and terms, the bank's booking in place of its opening balance", async () => {
    const FD = "000777666555";
    const fd: FixedIncomeTerms = { kind: "fd", principal: D(50000), rate: D("7.1"), startDate: START, maturityDate: addMonths(START, 12), compounding: "quarterly", payout: "cumulative", unit: "deposit", reference: FD };
    const BOOKED: Line[] = [[START, "WITHDRAWAL", "50000", `FD BOOKED THROUGH NET - ${FD}`]];
    const hand = (accountId: string) => create(accountId, fd, "Sample FD");
    const one = await testDb();
    const bank1 = await bank(one.db);
    await statement(one.db, bank1.id, "old", "0", OLD);
    await afterStatements(one.db, bank1, { committed: true });
    await perform(one.db, "fixedIncome.create", hand(bank1.id));
    await statement(one.db, bank1.id, "new", "100000", BOOKED);
    await afterStatements(one.db, bank1, { committed: true });
    const handFirst = await state(one.db, bank1.id);
    expect(handFirst).toEqual({ deposits: 1, names: ["Sample FD"], rate: ["7.1"], principalHeld: "1", cash: "50000", rows: [`${START} BUY 50000`] });
    one.close();

    const { after, rebuilt } = await statementsFirst(BOOKED, hand);
    expect(after).toEqual({ appAdded: 1, left: 0, ...handFirst });
    expect(rebuilt).toEqual({ failed: [], ...handFirst });
  }, 60_000);
});
