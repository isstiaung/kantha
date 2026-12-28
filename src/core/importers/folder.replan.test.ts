// The folder's plan after a choice about one file (`replanFolder`) is the plan the whole folder would give if read again: what a
// file is told against the others (two downloads of one period, a gap) is not lost by reading one file alone. Synthetic data.
import * as XLSX from "xlsx";
import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import { accountRefOf, perform, type AccountRef } from "@/core/decisions";
import * as repo from "@/core/repo";
import { planFolder, replanFolder, RunPasswords, type FolderPlan, type PlanLine } from "./folder";

function taxPnl(year: number, brokerage: string, dated: string[][]): Uint8Array {
  const span = `from ${year}-04-01 to ${year + 1}-03-31`;
  const wb = XLSX.utils.book_new();
  const sheet = (name: string, rows: string[][]) => XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name);
  sheet("Equity", [[`P&L Statement for Equity ${span}`], [], ["Charges"], ["Account Head", "Amount"], ["Brokerage - Z", brokerage]]);
  sheet("Other Debits and Credits", [[`Other Debits and Credits ${span}`], ["Particulars", "Posting Date", "Debit", "Credit"], ...dated]);
  sheet("Ledger Balances", [[`Ledger Balances ${span}`], ["Zerodha"], ["Opening Balance", "1000"], ["Closing Balance", "900"]]);
  sheet(`Tradewise Exits from ${year}`, [[`Tradewise Exits ${span}`]]);
  return new Uint8Array(XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer);
}
const charge = (name: string, day: string) => [`DP Charges for Sale of ${name} on ${day}`, day, "15.93", "0"];

// two downloads of 2024-25, each with a line the other lacks; and a file two years before them, which leaves a gap
const FILES: Record<string, Uint8Array> = {
  "zerodha/a/taxpnl.xlsx": taxPnl(2024, "50.00", [charge("SAMPLE", "2024-05-04")]),
  "zerodha/b/taxpnl.xlsx": taxPnl(2024, "60.00", [charge("OTHER", "2024-11-10")]),
  "zerodha/old/taxpnl.xlsx": taxPnl(2022, "10.00", [charge("OLDER", "2022-06-10")]),
};
const io = { read: async (p: string) => FILES[p]!, passwords: new RunPasswords(async () => null) };
const whole = (db: Db) => planFolder(db, Object.keys(FILES).map((path) => ({ path, relPath: path })), io);
const seen = (p: FolderPlan) => p.lines.map((l) => ({ file: l.file.relPath, status: l.status, detail: l.detail, warnings: l.warnings, downloads: l.choice?.downloads.map((d) => d.filename) }));
const assign = (db: Db, l: PlanLine, account: AccountRef | null) => perform(db, "import.assign", { sha256: l.file.sha256, filename: l.file.filename, part: l.hintKey, account });

describe("the plan after a choice about one file", () => {
  it("keeps the question between two downloads, and the gaps, through an account changed and changed back", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const first = await whole(db);
    const statusOf = (p: FolderPlan) => Object.fromEntries(p.lines.map((l) => [l.file.relPath, l.status]));
    expect(statusOf(first)).toEqual({ "zerodha/a/taxpnl.xlsx": "choose", "zerodha/b/taxpnl.xlsx": "choose", "zerodha/old/taxpnl.xlsx": "new" });
    expect(first.lines.some((l) => l.status === "choose" && l.warnings?.length)).toBe(true);
    const a = first.lines.find((l) => l.file.relPath === "zerodha/a/taxpnl.xlsx")!;

    await assign(db, a, null);
    const skipped = await replanFolder(db, first, [a.file], io);
    expect(statusOf(skipped)).toEqual({ "zerodha/a/taxpnl.xlsx": "skipped", "zerodha/b/taxpnl.xlsx": "new", "zerodha/old/taxpnl.xlsx": "new" });
    expect(seen(skipped)).toEqual(seen(await whole(db)));

    await assign(db, a, await accountRefOf(db, broker.id));
    const back = await replanFolder(db, skipped, [a.file], io);
    expect(statusOf(back)).toEqual(statusOf(first));
    expect(seen(back)).toEqual(seen(await whole(db)));

    const b = back.lines.find((l) => l.file.relPath === "zerodha/b/taxpnl.xlsx")!;
    const { period } = b.choice!;
    await perform(db, "import.pick", { chosen: { sha256: b.file.sha256, filename: "b" }, others: [{ sha256: a.file.sha256, filename: "a" }], period });
    const kept = await replanFolder(db, back, [b.file], io);
    expect(statusOf(kept)).toEqual({ "zerodha/a/taxpnl.xlsx": "skipped", "zerodha/b/taxpnl.xlsx": "new", "zerodha/old/taxpnl.xlsx": "new" });
    expect(seen(kept)).toEqual(seen(await whole(db)));
    close();
  }, 60_000);
});
