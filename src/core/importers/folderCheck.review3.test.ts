// Review 3 of the folder check and of reports with nothing new in them. Synthetic data.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import * as repo from "@/core/repo";
import { loadStatementCoverage } from "@/core/transfers";
import { isCovered } from "@/core/transfers/coverage";
import { folderChecks, planFolder, RunPasswords, yearInName, type PlanLine, type ScannedFile } from "./folder";
import { commitStatement, readStatement } from "./statementImport";
import { zerodhaLedger } from "./zerodha/ledger";

const empty = (from: string, to: string) =>
  new TextEncoder().encode(["Client ID,XX0000", `Ledger for Equity from ${from} to ${to}`, "Particulars,Posting Date,Cost Center,Voucher Type,Debit,Credit,Net Balance", "Opening Balance,,,,,,0.0000", "Closing Balance,,,,,,0.0000"].join("\n"));

describe("yearInName (review 3)", () => {
  it("reads FY2020-21", () => {
    expect(yearInName("taxpnl-FY2020-21.xlsx")).toEqual({ from: "2020-04-01", to: "2021-03-31" });
  });
  it("reads 2020-21", () => {
    expect(yearInName("tradebook_2020-21.csv")).toEqual({ from: "2020-04-01", to: "2021-03-31" });
  });
  it("does not read a financial year out of an ISO date in the name", () => {
    expect(yearInName("statement-2025-11-12.pdf")).toBeNull();
    expect(yearInName("cas_2026-01-02.pdf")).toBeNull();
  });
  it("a file named by its download date is not told it is the wrong year", () => {
    const f: ScannedFile = { path: "a", relPath: "a", filename: "statement-2025-11-12.pdf", sha256: "a", reader: { kind: "parser", id: "x", label: "", parser: {} as never }, hints: [], period: { from: "2025-10-01", to: "2025-10-31" }, printed: null, problem: null, rowsKey: "k" };
    expect(folderChecks([f], []).get("a")).toBeUndefined();
  });
});

describe("gap check (review 3)", () => {
  const file = (name: string, from: string, to: string): ScannedFile => ({ path: name, relPath: name, filename: name, sha256: name, reader: { kind: "parser", id: "sample_ledger", label: "", parser: {} as never }, hints: [], period: { from, to }, printed: { from, to }, problem: null, rowsKey: name });
  const line = (f: ScannedFile, status: PlanLine["status"] = "new"): PlanLine => ({ id: f.sha256, file: f, hint: null, hintKey: "file", target: { kind: "existing", account: { id: "acc" } as never, by: "" }, status, detail: "", order: { source: 0, rank: 0, date: f.period!.from, path: f.relPath, part: 0 } });
  it("a gap inside one file's period that a wider file covers is no gap", () => {
    const a = file("a", "2019-04-01", "2022-03-31");
    const b = file("b", "2019-04-01", "2020-03-31");
    const c = file("c", "2021-04-01", "2022-03-31");
    const w = folderChecks([a, b, c], [line(a), line(b), line(c)]);
    expect([...w.values()].flat().filter((x) => /no statement of this kind/.test(x))).toEqual([]);
  });
});

describe("an empty printed-period report in a folder (review 3)", () => {
  it("is imported by a folder run into an account that exists already", async () => {
    const { db, close } = await testDb();
    await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const files = new Map<string, Uint8Array>([["ledger-XX0000-26-27.csv", empty("2026-04-01", "2026-11-10")]]);
    const plan = await planFolder(db, [...files.keys()].map((k) => ({ path: k, relPath: k })), { read: async (p) => files.get(p)!, passwords: new RunPasswords(async () => null) });
    const l = plan.lines[0]!;
    expect(l.file.reader?.id, l.detail).toBe("zerodha_ledger");
    expect(l.target.kind, l.detail).toBe("existing");
    // only "new" lines are imported by the folder run and by Rebuild
    expect(l.status, l.detail).toBe("new");
    close();
  });

  it("a period printed into the future does not cover days after the download", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const reader = { kind: "parser" as const, id: zerodhaLedger.id, label: zerodhaLedger.label, parser: zerodhaLedger };
    const read = await readStatement({ filename: "ledger-26-27.csv", bytes: empty("2026-04-01", "2027-03-31"), sha256: "a".repeat(64) }, reader, broker);
    await commitStatement(db, broker, read);
    const coverage = await loadStatementCoverage(db);
    expect(isCovered(coverage, broker.id, "2027-02-01")).toBe(false);
    close();
  });
});
