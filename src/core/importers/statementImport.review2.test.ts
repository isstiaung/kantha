// Second review of printed periods: the period a statement prints is what it covers, rows or no rows. Synthetic files only, in the
// layout of fixtures/presets/jupiter_federal.csv.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import * as repo from "@/core/repo";
import { parseFile } from "./generic/parseFile";
import { BUILTIN_PRESETS } from "./presets/builtin";
import { commitStatement, readStatement, type Reader } from "./statementImport";

const preset = BUILTIN_PRESETS.find((p) => p.id === "jupiter_federal")!;
const reader: Reader = { kind: "preset", id: preset.id, label: preset.label, preset };

function statement(period: string, rows: string[]) {
  const csv = [
    "Name:,A B SAMPLE HOLDER,,,Branch Name:,Sample Branch,,,",
    "Currency:,INR,,,,,,,",
    ` Statement of Account for the period of ${period}`,
    ",,,,,,,,",
    "Date,Value Date,Particulars,Tran Type,Cheque Details,Withdrawals,Deposits,Balance,Dr/Cr",
    "******,************,**********,***********,*****************,*************,**********,*********,*******",
    ",,Opening Balance,,,,,12000.00,",
    ...rows,
    ",,GRAND TOTAL,,,0.00,0.00,,",
  ].join("\n");
  const bytes = new TextEncoder().encode(csv);
  return { filename: `AccountStatement_${period.replace(/ /g, "_")}.csv`, bytes, sha256: period.replace(/[^A-Z0-9]/gi, "").padEnd(64, "0"), grid: parseFile(bytes, "statement.csv") };
}

const coversOf = async (db: Parameters<typeof repo.listImportBatches>[0]) => (await repo.listImportBatches(db)).map((b) => b.params.covers);

describe("review 2: what a table statement says it covers", () => {
  it("a year's statement with no rows (one file a calendar year, a quiet year) is recorded with its period", async () => {
    const { db, close } = await testDb();
    const account = await repo.createAccount(db, { name: "Savings", institution: "Jupiter", type: "bank", currency: "INR", country: "IN" });
    const read = await readStatement(statement("01-JAN-2023 to 31-DEC-2023", []), reader, account);
    // the reader does its part: no rows, and the period
    expect([read.rows.length, read.covers]).toEqual([0, { from: "2023-01-01", to: "2023-12-31" }]);
    const out = await commitStatement(db, account, read);
    // "nothing new: every row is already on the ledger": no import is written, so the year stays a year no statement covers
    // (such a file was recorded only for a parser's `period`, never for a table's `covers`)
    expect(out.skipped).toBeNull();
    expect(await coversOf(db)).toEqual([{ from: "2023-01-01", to: "2023-12-31" }]);
    close();
  });

  it("a later download that prints a longer period and holds no new row extends what is covered", async () => {
    const { db, close } = await testDb();
    const account = await repo.createAccount(db, { name: "Savings", institution: "Jupiter", type: "bank", currency: "INR", country: "IN" });
    const line = "02/01/2024,02/01/2024,UPI IN/1/a@b,TFR,,,25000.00,37000.00,Cr";
    await commitStatement(db, account, await readStatement(statement("01-JAN-2024 to 30-JUN-2024", [line]), reader, account));
    expect(await coversOf(db)).toEqual([{ from: "2024-01-01", to: "2024-06-30" }]);
    // the whole year, downloaded later: the account was quiet from January, and the file says so to 31 December
    await commitStatement(db, account, await readStatement(statement("01-JAN-2024 to 31-DEC-2024", [line]), reader, account));
    const reaches = (await coversOf(db)).map((c) => (c as { to?: string } | undefined)?.to).sort().pop();
    expect(reaches).toBe("2024-12-31");
    close();
  });
});
