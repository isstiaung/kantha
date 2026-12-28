// Audit: what an import records beside its rows (the period it covers, what its report carries) is written only
// when the file first goes in. A file imported by an earlier version of a reader is "Already imported" for ever in the folder
// plan (the sha match comes before the file is read), so it never gets what the reader has since learned to record.
// Synthetic data and the invented statements in fixtures/ only.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { importBatches } from "@/core/db/schema";
import { testDb } from "@/core/db/testing";
import { runMaintenance } from "@/core/maintenance";
import * as repo from "@/core/repo";
import { parserById } from "./bespoke/registry";
import { sha256HexBytes } from "./commit";
import { planFolder, runFolderPlan, RunPasswords } from "./folder";
import { parseFile } from "./generic/parseFile";
import { BUILTIN_PRESETS } from "./presets/builtin";
import { commitStatement, periodConflict, readStatement, type Reader } from "./statementImport";

async function readFolderAndImport(db: Db, files: Record<string, Uint8Array>) {
  const io = { read: async (p: string) => files[p]!, passwords: new RunPasswords(async () => null) };
  const plan = await planFolder(db, Object.keys(files).map((p) => ({ path: p, relPath: p })), io);
  await runFolderPlan(db, plan.lines, { read: io.read });
  return plan;
}

describe("audit: a bank statement imported before the reader recorded the period it prints", () => {
  it("gets its period when the folder is read again and the app's maintenance has run: its quiet months are not a gap", async () => {
    const { db, close } = await testDb();
    const account = await repo.createAccount(db, { name: "Savings", institution: "Jupiter", type: "bank", currency: "INR", country: "IN" });
    const preset = BUILTIN_PRESETS.find((p) => p.id === "jupiter_federal")!;
    const reader: Reader = { kind: "preset", id: preset.id, label: preset.label, preset };
    const bytes = new TextEncoder().encode(
      [
        "Name:,A B SAMPLE HOLDER,,,Branch Name:,Sample Branch,,,",
        "Currency:,INR,,,,,,,",
        " Statement of Account for the period of 01-JAN-2024 to 31-DEC-2024",
        ",,,,,,,,",
        "Date,Value Date,Particulars,Tran Type,Cheque Details,Withdrawals,Deposits,Balance,Dr/Cr",
        "******,************,**********,***********,*****************,*************,**********,*********,*******",
        ",,Opening Balance,,,,,12000.00,",
        "02/01/2024,02/01/2024,UPI IN/1/a@b,TFR,,,25000.00,37000.00,Cr",
        ",,GRAND TOTAL,,,0.00,25000.00,,",
      ].join("\n"),
    );
    const sha = await sha256HexBytes(bytes);
    const read = await readStatement({ filename: "2024.csv", bytes, sha256: sha, grid: parseFile(bytes, "2024.csv") }, reader, account);
    expect(read.covers).toEqual({ from: "2024-01-01", to: "2024-12-31" });
    const out = await commitStatement(db, account, read);
    // as a version that kept no printed period left it: the same batch and rows, no `covers`
    const [batch] = await repo.listImportBatches(db);
    const { covers: _covers, ...before } = batch!.params;
    await db.update(importBatches).set({ params: before }).where(eq(importBatches.id, out.commit!.batchId));

    const plan = await readFolderAndImport(db, { "banks/jupiter/2024.csv": bytes });
    expect(plan.lines.map((l) => l.target.kind)).toEqual(["existing"]);
    await runMaintenance(db);
    const covered = (await repo.listImportBatches(db)).filter((b) => b.accountId === account.id).map((b) => b.params.covers);
    expect(covered).toContainEqual({ from: "2024-01-01", to: "2024-12-31" });
    close();
  }, 60_000);
});

describe("audit: a Tax P&L imported before the app read its sold lots and dividends (a re-import that brings more is an upgrade)", () => {
  it("the folder plan offers the upgrade the Import page offers", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const parser = parserById("zerodha_taxpnl")!;
    const reader: Reader = { kind: "parser", id: parser.id, label: parser.label, parser };
    const bytes = new Uint8Array(readFileSync(join(process.cwd(), "fixtures/zerodha/taxpnl_like.xlsx")));
    const sha = await sha256HexBytes(bytes);
    const read = await readStatement({ filename: "taxpnl_like.xlsx", bytes, sha256: sha }, reader, broker);
    expect((read.parsed?.lots?.length ?? 0) + (read.parsed?.reportedIncome?.length ?? 0)).toBeGreaterThan(0);
    const out = await commitStatement(db, broker, read);
    // as an earlier version left it: the batch without what it has since learned to keep
    const [batch] = await repo.listImportBatches(db);
    const { features: _features, ...before } = batch!.params;
    await db.update(importBatches).set({ params: before }).where(eq(importBatches.id, out.commit!.batchId));
    await repo.deleteReportedLotsByBatch(db, out.commit!.batchId);
    await repo.deleteReportedIncomeByBatch(db, out.commit!.batchId);

    // the Import page: not a duplicate, it replaces the earlier import (commit.ts importConflicts, "upgrade")
    expect(await periodConflict(db, read, broker.id)).toEqual({ replaces: ["taxpnl_like.xlsx"] });
    // the folder: the same file, the same database
    const io = { read: async () => bytes, passwords: new RunPasswords(async () => null) };
    const plan = await planFolder(db, [{ path: "zerodha/taxpnl_like.xlsx", relPath: "zerodha/taxpnl_like.xlsx" }], io);
    expect(plan.lines.map((l) => [l.target.kind, l.status])).toEqual([["existing", "new"]]);
    close();
  }, 60_000);
});
