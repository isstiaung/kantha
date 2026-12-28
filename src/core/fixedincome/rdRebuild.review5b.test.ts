// Review 5b: an RD added by hand, then linked to the bank's debits, after Start over and a folder import of the same
// files. In a rebuild every statement is in before the hand RD's decision replays. Synthetic data only.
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
import { scanDepositsDetailed } from "./scan";
import type { FixedIncomeTerms } from "./terms";

const NUMBER = "000999888777";
const START = addMonths(addDays(today(), -5), -2);
const DUE = [0, 1, 2].map((k) => addMonths(START, k));
const terms: FixedIncomeTerms = { kind: "rd", principal: D(60000), rate: D("7"), startDate: START, maturityDate: addMonths(START, 12), compounding: "quarterly", payout: "cumulative", instalment: D(5000), months: 12, unit: "rupee", reference: NUMBER };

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
const NEW: Line[] = DUE.map((d) => [addDays(d, 1), "WITHDRAWAL", "5000", `${NUMBER}-RD INSTALLMENT`] as Line);

async function state(db: Db, accountId: string) {
  const fds = (await repo.listInstruments(db)).filter((i) => i.kind === "fd");
  const txns = await repo.allTransactions(db);
  const pos = buildPositions(txns);
  return {
    deposits: fds.length,
    principalHeld: pos.filter((p) => p.instrumentId !== null && fds.some((f) => f.id === p.instrumentId)).reduce((s, p) => s.plus(p.quantity), ZERO).toFixed(),
    cash: pos.find((p) => p.accountId === accountId && p.instrumentId === null)?.quantity.toFixed(),
    rows: txns.filter((t) => t.instrumentId !== null).map((t) => `${t.tradeDate} ${t.type} ${t.amount.toFixed()}`).sort(),
  };
}

describe("review 5b: a hand RD linked to its bank debits survives Start over", () => {
  it("the rebuild holds the RD once, as before", async () => {
    // in the app: an old statement, the RD added by hand, then the statement with its debits; the debits linked to it
    const one = await testDb();
    const bank1 = await repo.createAccount(one.db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    await statement(one.db, bank1.id, "old", "0", OLD);
    await afterStatements(one.db, bank1, { committed: true });
    await perform(one.db, "fixedIncome.create", { accountId: bank1.id, name: "Sample RD", terms, booking: "opening_balance", units: D(1) });
    await statement(one.db, bank1.id, "new", "100000", NEW);
    await afterStatements(one.db, bank1, { committed: true });
    const open = scanDepositsDetailed(await repo.allTransactions(one.db), await repo.listInstruments(one.db)).candidates.filter((c) => !c.adopted);
    for (const c of open) await perform(one.db, "deposit.add", { candidate: c, opts: {} });
    const before = await state(one.db, bank1.id);
    expect([before.deposits, before.principalHeld, before.cash]).toEqual([1, "15000", "85000"]);
    const setup = await serialiseSetup(one.db);

    // Start over: setup loaded, the folder run's sequence (both files, then the app's steps once, then the replay)
    const two = await testDb();
    const bank2 = await repo.createAccount(two.db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    await withLedgerLock(two.db, () => loadSetup(two.db, parseSetup(setup)));
    await statement(two.db, bank2.id, "old", "0", OLD);
    await afterStatements(two.db, bank2, { committed: true, auto: false });
    await statement(two.db, bank2.id, "new", "100000", NEW);
    await afterStatements(two.db, bank2, { committed: true, auto: false });
    await afterImport(two.db, { accountId: bank2.id });
    await afterImportCommitted(two.db);
    const after = await state(two.db, bank2.id);
    expect({ failed: (await setupStatus(two.db)).failed.map((f) => `${f.what}: ${f.message}`), ...after }).toEqual({ failed: [], ...before });
    one.close();
    two.close();
  }, 60_000);
});
