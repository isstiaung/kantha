// DBS consolidated statements in the folder import: the months of one account go into one account kept in the statement's
// currency, made by the import itself; the first statement's balance brought forward is the account's start, each month's
// closing balance stands on its own day (a month with no entries too), and a statement whose lines do not reach its own
// figures waits for import by hand. The account's balance is worth rupees at the day's exchange rate. Synthetic fixtures.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { netWorthSeries } from "@/core/engine/networth";
import { D } from "@/core/model/decimal";
import { loadEngineInput } from "@/core/reconcile/load";
import * as repo from "@/core/repo";
import { planFolder, runFolderPlan, RunPasswords, type PlanLine } from "../folder";

const FIXTURES = join(process.cwd(), "fixtures");
const read = async (p: string) => new Uint8Array(readFileSync(p));
const entries = (files: string[]) => files.map((f) => ({ path: join(FIXTURES, f), relPath: f }));
const io = () => ({ read, passwords: new RunPasswords(async () => null) });
const where = (l: PlanLine) => (l.target.kind === "existing" || l.target.kind === "new" ? `${l.target.kind}: ${l.target.account.institution} · ${l.target.account.name}` : l.target.kind);
const MONTHS = ["dbs/dbs_consolidated_january_like.pdf", "dbs/dbs_consolidated_empty_like.pdf", "dbs/dbs_consolidated_like.pdf"];

describe("DBS consolidated statements in a folder", () => {
  it("three months go into one account in Singapore dollars, made by the import, and follow on from one another", async () => {
    const { db } = await testDb();
    // named as a download is, in no order: the plan goes by each statement's own days
    const files = [MONTHS[2]!, MONTHS[0]!, MONTHS[1]!];
    const plan = await planFolder(db, entries(files), io());
    expect(plan.lines.map((l) => [l.file.filename, l.file.reader?.id ?? null, where(l), l.status])).toEqual([
      ["dbs_consolidated_january_like.pdf", "dbs_consolidated_pdf", "new: DBS · Autosave Account", "new"],
      ["dbs_consolidated_empty_like.pdf", "dbs_consolidated_pdf", "new: DBS · Autosave Account", "new"],
      ["dbs_consolidated_like.pdf", "dbs_consolidated_pdf", "new: DBS · Autosave Account", "new"],
    ]);
    const r = await runFolderPlan(db, plan.lines, { read });
    expect(r).toMatchObject({ done: 3, failed: [] });
    expect(r.accountsCreated).toEqual(["DBS · Autosave Account"]);

    const accounts = await repo.listAccounts(db);
    expect(accounts.map((a) => [a.institution, a.name, a.type, a.currency, a.country, a.identifiers])).toEqual([["DBS", "Autosave Account", "bank", "SGD", "SG", { last4: "5678" }]]);
    const txns = (await repo.listTransactions(db, { accountId: accounts[0]!.id }, { limit: 1000, offset: 0 })).rows;
    // what January's statement brought forward, the day before its first row
    expect(txns.filter((t) => t.type === "OPENING_BALANCE").map((t) => [t.tradeDate, t.amount.toFixed(2), t.currency])).toEqual([["2023-12-31", "1800.00", "SGD"]]);
    // that start, January's five rows and March's ten: nothing is made up between the months
    expect(txns.length).toBe(1 + 5 + 10);
    expect(txns.every((t) => t.currency === "SGD")).toBe(true);
    expect((await repo.allCheckpoints(db)).map((c) => [c.date, c.value?.toFixed(2), c.currency]).sort()).toEqual([
      ["2024-01-31", "2789.81", "SGD"],
      ["2024-02-29", "2789.81", "SGD"],
      ["2024-03-31", "1187.11", "SGD"],
    ]);
    // each import records the month its statement covers, the month with no rows too
    expect((await repo.listImportBatches(db)).map((b) => b.params.covers).sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)))).toEqual([
      { from: "2024-01-01", to: "2024-01-31" },
      { from: "2024-02-01", to: "2024-02-29" },
      { from: "2024-03-01", to: "2024-03-31" },
    ]);

    // the balance is worth rupees at the day's exchange rate, whatever the currency: no rule of its own
    await repo.upsertFxRates(db, [
      { base: "SGD", quote: "INR", date: "2024-02-27", rate: D("55"), source: "test" },
      { base: "SGD", quote: "INR", date: "2024-03-31", rate: D("54.5"), source: "test" },
    ]);
    const worth = netWorthSeries(await loadEngineInput(db), ["2024-02-29", "2024-03-31"]);
    expect(worth.map((p) => [p.date, p.totalInr.toFixed(2)])).toEqual([
      ["2024-02-29", D("2789.81").times(55).toFixed(2)],
      ["2024-03-31", D("1187.11").times("54.5").toFixed(2)],
    ]);

    // read again: each file is in the account, found by the number the statements print
    const again = await planFolder(db, entries(files), io());
    expect(again.lines.map((l) => [where(l), l.status])).toEqual([
      ["existing: DBS · Autosave Account", "imported"],
      ["existing: DBS · Autosave Account", "imported"],
      ["existing: DBS · Autosave Account", "imported"],
    ]);
  }, 60_000);

  it("an account of the bank in that currency already there takes the statements, whatever it is called", async () => {
    const { db } = await testDb();
    const mine = await repo.createAccount(db, { name: "SGD savings", institution: "DBS", type: "bank", currency: "SGD", country: "SG" });
    await repo.createAccount(db, { name: "Savings", institution: "DBS", type: "bank", currency: "INR", country: "IN" });
    const plan = await planFolder(db, entries([MONTHS[0]!]), io());
    expect(plan.lines.map((l) => [where(l), l.status])).toEqual([["existing: DBS · SGD savings", "new"]]);
    const r = await runFolderPlan(db, plan.lines, { read });
    expect(r).toMatchObject({ done: 1, failed: [], accountsCreated: [] });
    expect((await repo.getAccount(db, mine.id))!.identifiers).toEqual({ last4: "5678" });
  }, 60_000);

  it("a statement whose lines do not reach its own figures is held for import by hand", async () => {
    const { db } = await testDb();
    const plan = await planFolder(db, entries(["dbs/dbs_consolidated_misread_like.pdf"]), io());
    expect(plan.lines.map((l) => l.status)).toEqual(["by_hand"]);
    expect(plan.lines[0]!.detail).toMatch(/import it by hand: 2 rows of it could not be read/);
    expect((await runFolderPlan(db, plan.lines.filter((l) => l.status === "new"), { read })).done).toBe(0);
    expect(await repo.listAccounts(db)).toEqual([]);
  }, 60_000);
});
