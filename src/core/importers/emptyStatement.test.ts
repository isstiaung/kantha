// A report that prints its period and holds nothing new (a year with no trades, a platform report with no purchase) is
// recorded all the same, so its days count as looked at. Synthetic data.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import * as repo from "@/core/repo";
import { planFolder, RunPasswords } from "./folder";
import { commitStatement, readStatement } from "./statementImport";
import { zerodhaLedger } from "./zerodha/ledger";

const empty = (from: string, to: string) =>
  new TextEncoder().encode(["Client ID,XX0000", `Ledger for Equity from ${from} to ${to}`, "Particulars,Posting Date,Cost Center,Voucher Type,Debit,Credit,Net Balance", "Opening Balance,,,,,,0.0000", "Closing Balance,,,,,,0.0000"].join("\n"));

describe("a statement with nothing new in its period", () => {
  it("is recorded as an import with its period; a later download of the period replaces it", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const reader = { kind: "parser" as const, id: zerodhaLedger.id, label: zerodhaLedger.label, parser: zerodhaLedger };
    const read = await readStatement({ filename: "ledger-26-27.csv", bytes: empty("2026-04-01", "2026-11-10"), sha256: "a".repeat(64) }, reader, broker);
    const out = await commitStatement(db, broker, read);
    expect(out.nothingNew).toBe(false);
    const [batch] = await repo.listImportBatches(db);
    expect(batch?.params.period).toMatchObject({ from: "2026-04-01", to: "2026-11-10" });
    // another download of the same period with the same lines and figures: one import of the period, the one with the lower
    // file fingerprint, whichever came last
    const lower = await readStatement({ filename: "ledger-26-27 (0).csv", bytes: empty("2026-04-01", "2026-11-10"), sha256: "0".repeat(64) }, reader, broker);
    await commitStatement(db, broker, lower);
    expect((await repo.listImportBatches(db)).map((b) => b.filename)).toEqual(["ledger-26-27 (0).csv"]);
    const higher = await readStatement({ filename: "ledger-26-27 (1).csv", bytes: empty("2026-04-01", "2026-11-10"), sha256: "b".repeat(64) }, reader, broker);
    expect((await commitStatement(db, broker, higher)).nothingNew).toBe(true);
    expect((await repo.listImportBatches(db)).map((b) => b.filename)).toEqual(["ledger-26-27 (0).csv"]);
    close();
  });

  it("a second download of the same empty period, kept in the folder, is nothing new: the two do not replace each other for ever", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    // the same period, different bytes (a second download): a trailing blank line
    const files: Record<string, Uint8Array> = { "zerodha/ledger-26-27.csv": empty("2026-04-01", "2026-11-10"), "zerodha/ledger-26-27 (1).csv": new Uint8Array([...empty("2026-04-01", "2026-11-10"), 10]) };
    const io = { read: async (p: string) => files[p]!, passwords: new RunPasswords(async () => null) };
    const entries = Object.keys(files).map((p) => ({ path: p, relPath: p }));
    const status = async () => Object.fromEntries((await planFolder(db, entries, io)).lines.map((l) => [l.file.filename, l.status]));
    const first = (await planFolder(db, entries, io)).lines.find((l) => l.file.filename === "ledger-26-27.csv")!;
    expect(first.target.kind).toBe("existing");
    const reader = { kind: "parser" as const, id: zerodhaLedger.id, label: zerodhaLedger.label, parser: zerodhaLedger };
    await commitStatement(db, broker, await readStatement({ filename: first.file.filename, bytes: files[first.file.path]!, sha256: first.file.sha256 }, reader, broker));
    // the one in is imported; the other has nothing to add, and says which import already records its period
    expect(await status()).toEqual({ "ledger-26-27.csv": "imported", "ledger-26-27 (1).csv": "nothing_new" });
    const other = (await planFolder(db, entries, io)).lines.find((l) => l.file.filename === "ledger-26-27 (1).csv")!;
    expect(other.detail).toBe("ledger-26-27.csv already records 1 Apr 2026 to 10 Nov 2026, and nothing in this statement is new");
    close();
  });
});
