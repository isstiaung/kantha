// The folder import with Canara's PPF statement PDF: recognised, placed into its PPF account (a new "Canara · PPF" when there is
// none, never the Canara savings account), imported with the money held before its range as its start; a statement with a line
// the reader does not know is held for import by hand.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import * as repo from "@/core/repo";
import { planFolder, runFolderPlan, RunPasswords, type PlanLine } from "../folder";

const FIXTURES = join(process.cwd(), "fixtures");
const read = async (p: string) => new Uint8Array(readFileSync(p));
const entries = (files: string[]) => files.map((f) => ({ path: join(FIXTURES, f), relPath: f }));
const io = () => ({ read, passwords: new RunPasswords(async () => null) });
const where = (l: PlanLine) => (l.target.kind === "existing" || l.target.kind === "new" ? `${l.target.kind}: ${l.target.account.institution} · ${l.target.account.name}` : l.target.kind);

describe("Canara PPF statement in a folder", () => {
  it("is read by its own reader and placed into a new Canara · PPF account, beside a Canara savings account", async () => {
    const { db } = await testDb();
    await repo.createAccount(db, { institution: "Canara", name: "Savings", type: "bank", currency: "INR", country: "IN" });
    const plan = await planFolder(db, entries(["retirement/canara_ppf_like.pdf"]), io());
    expect(plan.lines.map((l) => [l.file.relPath, l.file.reader?.id ?? null, where(l), l.status])).toEqual([["retirement/canara_ppf_like.pdf", "canara_ppf", "new: Canara · PPF", "new"]]);
    expect(plan.lines[0]!.target).toMatchObject({ kind: "new", account: { type: "ppf", currency: "INR" } });

    const r = await runFolderPlan(db, plan.lines, { read });
    expect(r).toMatchObject({ done: 1, failed: [] });
    expect(r.accountsCreated).toEqual(["Canara · PPF"]);
    const ppf = (await repo.listAccounts(db)).find((a) => a.name === "PPF")!;
    expect(ppf).toMatchObject({ institution: "Canara", type: "ppf", identifiers: { last4: "5432" } });
    const txns = (await repo.listTransactions(db, { accountId: ppf.id }, { limit: 1000, offset: 0 })).rows;
    const byType = (t: string) => txns.filter((x) => x.type === t).map((x) => [x.tradeDate, x.amount.toFixed()]);
    expect(byType("INTEREST")).toHaveLength(6);
    expect(byType("FEE")).toEqual([["2022-05-09", "50"]]);
    expect(byType("DEPOSIT").sort()).toEqual([
      ["2018-06-10", "15000"],
      ["2019-04-05", "5000"],
      ["2020-04-08", "5000"],
      ["2022-05-09", "1000"],
      ["2022-05-09", "50"],
      ["2023-12-12", "20000"],
    ]);
    // the 25,000 held before the statement's first line is its start
    expect(byType("OPENING_BALANCE")).toEqual([["2018-06-09", "25000"]]);

    // read again: the same file in that account
    const again = await planFolder(db, entries(["retirement/canara_ppf_like.pdf"]), io());
    expect(again.lines.map((l) => [where(l), l.status])).toEqual([["existing: Canara · PPF", "imported"]]);
  }, 60_000);

  it("finds an existing PPF account of Canara by institution and type, and never the savings account", async () => {
    const { db } = await testDb();
    await repo.createAccount(db, { institution: "Canara", name: "Savings", type: "bank", currency: "INR", country: "IN" });
    await repo.createAccount(db, { institution: "Canara", name: "PPF", type: "ppf", currency: "INR", country: "IN" });
    const plan = await planFolder(db, entries(["retirement/canara_ppf_like.pdf"]), io());
    expect(plan.lines.map((l) => [where(l), l.status])).toEqual([["existing: Canara · PPF", "new"]]);
  }, 60_000);

  it("a statement with a line the reader does not know is held for import by hand, the line named", async () => {
    const { db } = await testDb();
    const plan = await planFolder(db, entries(["retirement/canara_ppf_unknown_like.pdf"]), io());
    expect(plan.lines.map((l) => [where(l), l.status])).toEqual([["new: Canara · PPF", "by_hand"]]);
    expect(plan.lines[0]!.detail).toMatch(/import it by hand: 3 rows of it could not be read/);
    expect(plan.lines[0]!.detail).toMatch(/PPF Transfer ?In.*not recognised/);
    const r = await runFolderPlan(db, plan.lines, { read });
    expect(r.done).toBe(0);
    expect(await repo.listImportBatches(db)).toEqual([]);
  }, 60_000);
});
