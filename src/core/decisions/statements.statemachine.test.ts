// A file seen again with nothing to commit counts as back only while the imports holding its rows
// are there; deleting that import makes the decisions waiting for the file wait again. Synthetic data only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { deleteImport, sha256HexBytes } from "@/core/importers/commit";
import { loadGrid } from "@/core/importers/loadGrid";
import { findBuiltinPreset } from "@/core/importers/presets";
import { commitStatement, readStatement } from "@/core/importers/statementImport";
import * as repo from "@/core/repo";
import { presentFiles } from "./statements";

/** An HDFC NetBanking-style CSV for the built-in `hdfc_savings` preset. */
const csv = (rows: [date: string, narration: string, withdrawal: string, deposit: string, balance: string][]) =>
  new TextEncoder().encode(["HDFC Bank Ltd.", "Account No: XXXXXXXX1111", "", "Date,Narration,Withdrawal Amt.,Deposit Amt.,Closing Balance", ...rows.map((r) => r.join(","))].join("\n"));

describe("a file back because another import holds its rows", () => {
  it("stops counting as back when that import is deleted", async () => {
    const { db, close } = await testDb();
    const account = await repo.createAccount(db, { institution: "HDFC Bank", name: "Savings", type: "bank", currency: "INR", country: "IN" });
    const preset = findBuiltinPreset("hdfc_savings")!;
    const commit = async (name: string, bytes: Uint8Array) => {
      const grid = (await loadGrid(bytes, name)).grid;
      const read = await readStatement({ filename: name, bytes, sha256: await sha256HexBytes(bytes), grid }, { kind: "preset", id: preset.id, label: preset.label, preset }, account);
      return { sha: read.file.sha256, outcome: await commitStatement(db, account, read) };
    };
    const feb: [string, string, string, string, string][] = [["01/02/24", "SALARY", "", "1000.00", "2400.00"], ["20/02/24", "SHOP", "50.00", "", "2350.00"]];
    // the longer statement first, then the shorter one at its end: every row and the closing balance are on the ledger already
    const long = await commit("jan-feb.csv", csv([["01/01/24", "OPENING CREDIT", "", "500.00", "1400.00"], ...feb]));
    const short = await commit("feb.csv", csv(feb));
    expect(short.outcome.nothingNew).toBe(true);
    expect(await (await presentFiles(db, new Set()))(short.sha)).toBe(true);

    await deleteImport(db, long.outcome.commit!.batchId);
    // the rows the file stood for are gone with the import: a decision waiting for it must wait again
    expect(await (await presentFiles(db, new Set()))(short.sha)).toBe(false);
    close();
  });
});
