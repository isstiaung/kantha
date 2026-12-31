// Import's "View transactions" opens the rows of the files that brought some (`importsWithRows`), and the account's rows when
// none did: an import can be written without a row of its own. Invented data.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import * as repo from "@/core/repo";
import { parseFile } from "./generic/parseFile";
import { BUILTIN_PRESETS } from "./presets/builtin";
import { commitStatement, readStatement } from "./statementImport";

type Line = [day: string, narration: string, out: string, inn: string, balance: string];
const csv = (lines: Line[]) => new TextEncoder().encode(["HDFC Bank Ltd.", "Account No: XXXXXXXX1111", "", "Date,Narration,Withdrawal Amt.,Deposit Amt.,Closing Balance", ...lines.map((l) => l.join(","))].join("\n"));

describe("what Import's View transactions opens", () => {
  it("a file whose every row was in already is recorded without rows, and is left out of what is opened", async () => {
    const { db, close } = await testDb();
    const account = await repo.createAccount(db, { institution: "HDFC Bank", name: "Savings", type: "bank", currency: "INR", country: "IN", identifiers: { last4: "1111" } });
    const preset = BUILTIN_PRESETS.find((p) => p.id === "hdfc_savings")!;
    const importOne = async (name: string, lines: Line[]) => {
      const bytes = csv(lines);
      const read = await readStatement({ filename: name, bytes, sha256: name, grid: parseFile(bytes, name) }, { kind: "preset", id: preset.id, label: preset.label, preset }, account);
      return commitStatement(db, account, read);
    };
    const ALL: Line[] = [["05/01/24", "SALARY", "", "500.00", "1500.00"], ["20/01/24", "RENT", "200.00", "", "1300.00"], ["03/02/24", "REFUND", "", "50.00", "1350.00"]];
    const first = await importOne("jan-feb.csv", ALL);
    expect(first.commit?.inserted).toBeGreaterThan(0);

    // a shorter download of the same account: every row is in already, its closing balance (20 Jan) is new
    const second = await importOne("jan.csv", ALL.slice(0, 2));
    expect(second.commit).not.toBeNull();
    // the second file is recorded, and has no row of its own to show
    expect(await repo.importsWithRows(db, [first.commit!.batchId, second.commit!.batchId])).toEqual([first.commit!.batchId]);
    expect(await repo.importsWithRows(db, [])).toEqual([]);
    close();
  }, 60_000);
});
