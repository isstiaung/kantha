// Review 5b: statement starts and differences. Synthetic data only.
import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import * as repo from "@/core/repo";
import { deleteImport } from "./commit";
import { parseFile } from "./generic/parseFile";
import { BUILTIN_PRESETS } from "./presets/builtin";
import { afterStatements, commitStatement, readStatement } from "./statementImport";

type Line = [day: string, narration: string, out: string, inn: string, balance: string];
const csv = (lines: Line[]) => new TextEncoder().encode(["HDFC Bank Ltd.", "Account No: XXXXXXXX1111", "", "Date,Narration,Withdrawal Amt.,Deposit Amt.,Closing Balance", ...lines.map((l) => l.join(","))].join("\n"));

async function importOne(db: Db, name: string, lines: Line[]) {
  const account = (await repo.listAccounts(db))[0]!;
  const preset = BUILTIN_PRESETS.find((p) => p.id === "hdfc_savings")!;
  const bytes = csv(lines);
  const read = await readStatement({ filename: name, bytes, sha256: name, grid: parseFile(bytes, name) }, { kind: "preset", id: preset.id, label: preset.label, preset }, account);
  const committed = (await commitStatement(db, account, read)).commit !== null;
  await afterStatements(db, account, { committed, pick: { files: [{ name, rows: [] }], committed } });
}

async function ledger(runs: [string, Line[]][], after?: (db: Db) => Promise<void>) {
  const { db, close } = await testDb();
  const a = await repo.createAccount(db, { institution: "HDFC Bank", name: "Savings", type: "bank", currency: "INR", country: "IN", identifiers: { last4: "1111" } });
  for (const [n, l] of runs) await importOne(db, n, l);
  if (after) await after(db);
  const rows = (await repo.allTransactions(db)).filter((t) => t.accountId === a.id).map((t) => `${t.tradeDate} ${t.type} ${t.amount.toFixed(2)}`).sort();
  close();
  return rows;
}

describe("review 5b: a printed balance is reached at its place in its day", () => {
  // a download taken part-way through 20 Jan ends on that day's rows so far; the next download prints the whole day
  const EARLY: Line[] = [["05/01/24", "SALARY", "", "500.00", "1500.00"], ["20/01/24", "RENT", "200.00", "", "1300.00"]];
  const NEXT: Line[] = [["20/01/24", "RENT", "200.00", "", "1300.00"], ["20/01/24", "ATM", "100.00", "", "1200.00"], ["03/02/24", "REFUND", "", "50.00", "1250.00"]];

  it("a download that ends part-way through a day, then one printing the whole day: no adjustment, every row adds up", async () => {
    for (const runs of [[["early.csv", EARLY], ["next.csv", NEXT]], [["next.csv", NEXT], ["early.csv", EARLY]]] as [string, Line[]][][]) {
      const rows = await ledger(runs);
      expect({ order: runs.map((r) => r[0]), plugs: rows.filter((r) => r.includes("OPENING_BALANCE")) }).toEqual({ order: runs.map((r) => r[0]), plugs: ["2024-01-04 OPENING_BALANCE 1000.00"] });
    }
  }, 60_000);

  // February's table lost a credit of 100 between its first two rows; a short download of 18-25 Feb holds only rows February has
  const FEB_BROKEN: Line[] = [["03/02/24", "UPI-SHOP-REF0001", "100.00", "", "1200.00"], ["18/02/24", "NEFT IN-REF0002", "", "300.00", "1600.00"], ["25/02/24", "ATM", "50.00", "", "1550.00"]];
  const LATE_FEB: Line[] = [["18/02/24", "NEFT IN-REF0002", "", "300.00", "1600.00"], ["25/02/24", "ATM", "50.00", "", "1550.00"]];

  it("a statement with a difference inside it and a shorter download of its last rows: the same ledger in either order", async () => {
    const a = await ledger([["feb.csv", FEB_BROKEN], ["late-feb.csv", LATE_FEB]]);
    const b = await ledger([["late-feb.csv", LATE_FEB], ["feb.csv", FEB_BROKEN]]);
    expect(b).toEqual(a);
  }, 60_000);

  const JAN: Line[] = [["05/01/24", "SALARY", "", "500.00", "1500.00"], ["20/01/24", "RENT", "200.00", "", "1300.00"]];
  const MID_FEB: Line[] = [["10/02/24", "CASHBACK", "", "100.00", "1300.00"]];

  it("deleting the download that printed a statement's lost row leaves what never importing it leaves: the adjustment is back", async () => {
    const without = await ledger([["jan.csv", JAN], ["feb.csv", FEB_BROKEN]]);
    expect(without.filter((r) => r.includes("OPENING_BALANCE"))).toEqual(["2024-01-04 OPENING_BALANCE 1000.00", "2024-02-25 OPENING_BALANCE 100.00"]);
    const deleted = await ledger([["jan.csv", JAN], ["feb.csv", FEB_BROKEN], ["mid-feb.csv", MID_FEB]], async (db) => {
      await deleteImport(db, (await repo.listImportBatches(db)).find((b) => b.filename === "mid-feb.csv")!.id);
    });
    expect(deleted).toEqual(without);
  }, 60_000);
});
