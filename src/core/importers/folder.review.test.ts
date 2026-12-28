// Review: the folder import's placing of files and its copy of the Import page's commit chain.
// Each test states the behaviour the Import page (the reference, statementImport.ts head) or the guides give.
// Invented data only.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { ACTIONS } from "@/core/decisions/actions";
import * as repo from "@/core/repo";
import { parserById } from "./bespoke/registry";
import { sha256HexBytes } from "./commit";
import { placeHint, planFolder, runFolderPlan, RunPasswords, type PlanLine, type Reader } from "./folder";
import { loadGrid } from "./loadGrid";
import { findBuiltinPreset } from "./presets";
import { commitStatement, readStatement } from "./statementImport";

const FIXTURES = join(process.cwd(), "fixtures");
const read = async (p: string) => new Uint8Array(readFileSync(p));
const entries = (files: string[]) => files.map((f) => ({ path: join(FIXTURES, f), relPath: f }));
const io = () => ({ read, passwords: new RunPasswords(async () => null) });
const where = (l: PlanLine) => (l.target.kind === "existing" || l.target.kind === "new" ? `${l.target.kind}: ${l.target.account.institution} · ${l.target.account.name}` : l.target.kind);
const parserReader = (id: string): Reader => {
  const parser = parserById(id)!;
  return { kind: "parser", id, label: parser.label, parser };
};

describe("a file placed by its guide", () => {
  it("the HDFC fixed deposit summary goes to the HDFC savings account its guide names (fd-advice-hdfc: 'HDFC · Savings')", async () => {
    // a statements folder can hold one: a NetBanking "FDSummary" PDF whose name carries no bank name and whose parser gives no hint
    const { db } = await testDb();
    const target = placeHint(null, { accounts: [], reader: parserReader("hdfc_fd_summary"), filename: "12345678_FDSummary_15Sep2026.pdf", sha256: "x", batches: [] });
    // FINDING: "none: The file does not say whose it is" — hintWithInstitution looks for a catalogue account whose own guide is
    // fd-advice-hdfc, but the catalogue keys each account by the first guide naming it (bank-statement-hdfc), so no guide
    // other than an account's first ever places a file
    expect(target).toMatchObject({ kind: "new", account: { institution: "HDFC", name: "Savings", type: "bank" } });

    const plan = await planFolder(db, entries(["hdfc/hdfc_savings_like.pdf", "hdfc/hdfc_fd_summary_like.pdf"]), io());
    expect(plan.lines.map((l) => [l.file.relPath, where(l), l.status])).toEqual([
      ["hdfc/hdfc_savings_like.pdf", "new: HDFC · Savings", "new"],
      ["hdfc/hdfc_fd_summary_like.pdf", "new: HDFC · Savings", "new"],
    ]);
    const a = await repo.createAccount(db, { institution: "HDFC Bank", name: "Salary", type: "bank", currency: "INR", country: "IN" });
    const again = await planFolder(db, entries(["hdfc/hdfc_fd_summary_like.pdf"]), io());
    expect(again.lines[0]!.target).toMatchObject({ kind: "existing", account: { id: a.id } });
  }, 30_000);
});

describe("the copy of the Import page's commit chain (statementImport.ts)", () => {
  /** An HDFC NetBanking-style CSV for the built-in `hdfc_savings` preset: the account's number above the table. */
  const csv = (last4: string, rows: [date: string, narration: string, withdrawal: string, deposit: string, balance: string][]) =>
    new TextEncoder().encode(["HDFC Bank Ltd.", `Account No: XXXXXXXX${last4}`, "", "Date,Narration,Withdrawal Amt.,Deposit Amt.,Closing Balance", ...rows.map((r) => r.join(","))].join("\n"));

  it("statement gaps are judged once per pick, over all its files, as the page does: an overlap anywhere means no plugs", async () => {
    const { db } = await testDb();
    const a = await repo.createAccount(db, { institution: "HDFC Bank", name: "A", type: "bank", currency: "INR", country: "IN", identifiers: { last4: "1111" } });
    await repo.createAccount(db, { institution: "HDFC Bank", name: "B", type: "bank", currency: "INR", country: "IN", identifiers: { last4: "2222" } });
    // account A: three statements; the second opens 500 above the first's close (a gap), the third overlaps the second
    // account B: two statements dated between A's, so the plan interleaves the two accounts' lines (same guide, same rank)
    const files = new Map<string, Uint8Array>([
      ["a1.csv", csv("1111", [["01/01/24", "OPENING CREDIT", "", "500.00", "1500.00"], ["15/01/24", "SHOP", "100.00", "", "1400.00"]])],
      ["b1.csv", csv("2222", [["01/02/24", "SALARY", "", "1000.00", "1000.00"], ["05/02/24", "SHOP", "50.00", "", "950.00"]])],
      ["a2.csv", csv("1111", [["01/03/24", "CREDIT ONE", "", "100.00", "2000.00"], ["20/03/24", "CREDIT TWO", "", "50.00", "2050.00"]])],
      ["b2.csv", csv("2222", [["10/03/24", "REFUND", "", "10.00", "960.00"]])],
      ["a3.csv", csv("1111", [["20/03/24", "CREDIT TWO", "", "50.00", "2050.00"], ["10/04/24", "CREDIT THREE", "", "10.00", "2060.00"]])],
    ]);
    const mem = { read: async (p: string) => files.get(p)!, passwords: new RunPasswords(async () => null) };
    const plan = await planFolder(db, [...files.keys()].map((k) => ({ path: k, relPath: `hdfc/${k}` })), mem);
    expect(plan.lines.map((l) => [l.file.relPath, where(l), l.status])).toEqual([
      ["hdfc/a1.csv", "existing: HDFC Bank · A", "new"],
      ["hdfc/b1.csv", "existing: HDFC Bank · B", "new"],
      ["hdfc/a2.csv", "existing: HDFC Bank · A", "new"],
      ["hdfc/b2.csv", "existing: HDFC Bank · B", "new"],
      ["hdfc/a3.csv", "existing: HDFC Bank · A", "new"],
    ]);
    const r = await runFolderPlan(db, plan.lines, { read: mem.read });
    expect(r.failed).toEqual([]);
    // the page, given A's three files as one pick, sees the chain a1 → a2 (gap) → a3 (overlap) and records nothing (the rule:
    // "never over overlapping statements"). FINDING: the folder judges the chain whenever the next line is another pick's
    // (lastOfPick is "the next line differs", not "no later line is of this pick"), so after a2 it plugs the gap, and a3's
    // overlap arrives too late to stop it
    const plugs = (await repo.allTransactions(db)).filter((t) => t.accountId === a.id && (t.raw as Record<string, unknown> | null)?.adjustment === "statement_gap");
    expect(plugs.map((t) => `${t.tradeDate} ${t.amount.toFixed()}`)).toEqual([]);
  }, 30_000);
});

describe("a single-file import followed by the folder (flow check; passes)", () => {
  it("the file imported by hand into an account named differently from the catalogue is found there; nothing is imported twice", async () => {
    const { db } = await testDb();
    const mine = await repo.createAccount(db, { institution: "Canara Bank", name: "Salary", type: "bank", currency: "INR", country: "IN" });
    const bytes = await read(join(FIXTURES, "presets/canara_savings.csv"));
    const preset = findBuiltinPreset("canara_savings")!;
    const grid = (await loadGrid(bytes, "canara_savings.csv")).grid;
    const one = await readStatement({ filename: "canara_savings.csv", bytes, sha256: await sha256HexBytes(bytes), grid }, { kind: "preset", id: preset.id, label: preset.label, preset }, mine);
    expect((await commitStatement(db, mine, one)).commit?.inserted).toBeGreaterThan(0);
    const rows = (await repo.allTransactions(db)).length;
    const plan = await planFolder(db, entries(["presets/canara_savings.csv"]), io());
    expect(plan.lines.map((l) => [where(l), l.target.kind === "existing" ? l.target.by : "", l.status])).toEqual([["existing: Canara Bank · Salary", "imported there before", "imported"]]);
    expect(await runFolderPlan(db, plan.lines, { read })).toMatchObject({ done: 0, failed: [] });
    expect((await repo.allTransactions(db)).length).toBe(rows);
    expect((await repo.listAccounts(db)).filter((a) => /canara/i.test(a.institution))).toHaveLength(1);
  }, 30_000);
});

describe("the import.assign decision", () => {
  it("describes a whole-file assignment without an empty bracket", () => {
    // a flat statement's one hint has no part, currency or demat: its key is "||"
    const text = ACTIONS["import.assign"].describe({ sha256: "x".repeat(64), filename: "salary.csv", part: "||", account: null });
    expect(text).not.toContain("()");
    expect(text).toBe("Do not import salary.csv");
  });
});
