// An import made before its reader recorded the days its file covers is brought up to it from the copy the import kept, in
// place: its rows untouched, and a second reading changes nothing (recorded.ts). Synthetic data.
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { importBatches } from "@/core/db/schema";
import { testDb } from "@/core/db/testing";
import * as repo from "@/core/repo";
import { sha256HexBytes } from "./commit";
import { planFolder, RunPasswords } from "./folder";
import { parseFile } from "./generic/parseFile";
import { BUILTIN_PRESETS } from "./presets/builtin";
import { refreshFromStoredCopies, STORED_COPIES_READ_KEY } from "./recorded";
import { commitStatement, readStatement, type Reader } from "./statementImport";
import { zerodhaLedger } from "./zerodha/ledger";

const jupiter = new TextEncoder().encode(
  [
    "Name:,A B SAMPLE HOLDER,,,Branch Name:,Sample Branch,,,",
    "Currency:,INR,,,,,,,",
    " Statement of Account for the period of 01-JAN-2024 to 31-DEC-2024",
    ",,,,,,,,",
    "Date,Value Date,Particulars,Tran Type,Cheque Details,Withdrawals,Deposits,Balance,Dr/Cr",
    ",,Opening Balance,,,,,12000.00,",
    "02/01/2024,02/01/2024,UPI IN/1/a@b,TFR,,,25000.00,37000.00,Cr",
    "05/03/2024,05/03/2024,UPI OUT/2/c@d,TFR,,1000.00,,36000.00,Dr",
  ].join("\n"),
);

const ledger = new TextEncoder().encode(
  ["Client ID,XX0000", "Ledger for Equity from 2023-04-01 to 2024-03-31", "Particulars,Posting Date,Cost Center,Voucher Type,Debit,Credit,Net Balance", "Opening Balance,,,,,,0.0000", "Funds added using UPI,2023-05-04,NSE-EQ,Bank Receipts,0,1000,1000", "Closing Balance,,,,,,1000"].join("\n"),
);

async function importedWithout(keys: string[]) {
  const t = await testDb();
  const bank = await repo.createAccount(t.db, { name: "Savings", institution: "Jupiter", type: "bank", currency: "INR", country: "IN" });
  const broker = await repo.createAccount(t.db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
  const preset = BUILTIN_PRESETS.find((p) => p.id === "jupiter_federal")!;
  const presetReader: Reader = { kind: "preset", id: preset.id, label: preset.label, preset };
  const parserReader: Reader = { kind: "parser", id: zerodhaLedger.id, label: zerodhaLedger.label, parser: zerodhaLedger };
  const files: Record<string, Uint8Array> = { "/kept/jupiter.csv": jupiter, "/kept/ledger.csv": ledger };
  await commitStatement(t.db, bank, await readStatement({ filename: "jupiter.csv", bytes: jupiter, sha256: await sha256HexBytes(jupiter), grid: parseFile(jupiter, "jupiter.csv") }, presetReader, bank), { archive: async () => "/kept/jupiter.csv" });
  await commitStatement(t.db, broker, await readStatement({ filename: "ledger.csv", bytes: ledger, sha256: await sha256HexBytes(ledger) }, parserReader, broker), { archive: async () => "/kept/ledger.csv" });
  const full = await repo.listImportBatches(t.db);
  // as an earlier version of the readers left them: the same imports and rows, without what they cover
  for (const b of full) {
    const params = { ...b.params };
    for (const k of keys) delete params[k];
    await t.db.update(importBatches).set({ params }).where(eq(importBatches.id, b.id));
  }
  return { ...t, bank, broker, files, full };
}

const ledgerRows = async (db: Parameters<typeof repo.allTransactions>[0]) => (await repo.allTransactions(db)).map((r) => `${r.id} ${r.accountId} ${r.tradeDate} ${r.type} ${r.amount.toFixed()} ${r.sourceRowHash} ${r.importBatchId}`).sort();

describe("imports made before their reader recorded what the file covers", () => {
  it("get it from the copy each import kept, their rows untouched; reading again changes nothing", async () => {
    const { db, close, files, full } = await importedWithout(["period", "covers", "span"]);
    const rows = await ledgerRows(db);
    const checkpoints = (await repo.allCheckpoints(db)).length;
    let reads = 0;
    const read = async (p: string) => {
      reads += 1;
      return files[p]!;
    };
    expect(await refreshFromStoredCopies(db, read)).toBe(2);
    const after = await repo.listImportBatches(db);
    // what a fresh import of the same files records
    expect(after.map((b) => b.params).sort((a, b) => String(a.covers ?? a.period).localeCompare(String(b.covers ?? b.period)))).toEqual(full.map((b) => b.params).sort((a, b) => String(a.covers ?? a.period).localeCompare(String(b.covers ?? b.period))));
    expect(after.find((b) => b.filename === "jupiter.csv")!.params.covers).toEqual({ from: "2024-01-01", to: "2024-12-31" });
    expect(after.find((b) => b.filename === "ledger.csv")!.params.period).toMatchObject({ from: "2023-04-01", to: "2024-03-31" });
    expect(await ledgerRows(db)).toEqual(rows);
    expect((await repo.allCheckpoints(db)).length).toBe(checkpoints);
    // each copy is read once: the next open reads nothing
    expect(reads).toBe(2);
    expect(await refreshFromStoredCopies(db, read)).toBe(0);
    expect(reads).toBe(2);
    // and with every copy read again (the version changed), nothing changes either
    await repo.setSetting(db, STORED_COPIES_READ_KEY, { version: 0, ids: [] });
    expect(await refreshFromStoredCopies(db, read)).toBe(0);
    expect(await ledgerRows(db)).toEqual(rows);
    close();
  }, 60_000);

  it("a copy that is gone or is not the file imported is left alone", async () => {
    const { db, close } = await importedWithout(["covers", "period"]);
    const before = (await repo.listImportBatches(db)).map((b) => b.params);
    expect(await refreshFromStoredCopies(db, async (p) => (p.endsWith("jupiter.csv") ? new TextEncoder().encode("Date,Amount\n01/01/2024,5") : Promise.reject(new Error("gone"))))).toBe(0);
    expect((await repo.listImportBatches(db)).map((b) => b.params)).toEqual(before);
    close();
  }, 60_000);

  it("a copy the file system could not give is read again on the next open; one that is not the file imported is not", async () => {
    const { db, close, files, full } = await importedWithout(["covers", "period"]);
    const before = (await repo.listImportBatches(db)).map((b) => b.params);
    let reads = 0;
    // the first open: the bank statement's copy cannot be had (a disk not mounted), the ledger's copy is another file's bytes
    const firstOpen = async (p: string) => {
      reads += 1;
      if (p.endsWith("jupiter.csv")) throw new Error("EIO: the copy could not be read");
      return new TextEncoder().encode("Date,Amount\n01/01/2024,5");
    };
    expect(await refreshFromStoredCopies(db, firstOpen)).toBe(0);
    expect((await repo.listImportBatches(db)).map((b) => b.params)).toEqual(before);
    expect(reads).toBe(2);
    // the next open: the bank statement's copy is read and recorded; the ledger's, settled as not the file imported, is not read
    reads = 0;
    const nextOpen = async (p: string) => {
      reads += 1;
      return files[p]!;
    };
    expect(await refreshFromStoredCopies(db, nextOpen)).toBe(1);
    expect(reads).toBe(1);
    const after = await repo.listImportBatches(db);
    expect(after.find((b) => b.filename === "jupiter.csv")!.params).toEqual(full.find((b) => b.filename === "jupiter.csv")!.params);
    // and nothing is left to read
    expect(await refreshFromStoredCopies(db, nextOpen)).toBe(0);
    expect(reads).toBe(1);
    close();
  }, 60_000);

  it("get it when the folder is read again, their rows untouched; reading it once more changes nothing", async () => {
    const { db, close, files, full } = await importedWithout(["period", "covers"]);
    const rows = await ledgerRows(db);
    const io = { read: async (p: string) => files[p]!, passwords: new RunPasswords(async () => null) };
    const entries = Object.keys(files).map((p) => ({ path: p, relPath: p.slice(1) }));
    const plan = await planFolder(db, entries, io);
    expect(plan.lines.map((l) => l.status)).toEqual(["imported", "imported"]);
    expect(plan.lines.map((l) => l.detail).join(" ")).toMatch(/what it covers is now recorded/);
    expect((await repo.listImportBatches(db)).map((b) => b.params)).toEqual(full.map((b) => b.params));
    expect(await ledgerRows(db)).toEqual(rows);
    const again = await planFolder(db, entries, io);
    expect(again.lines.map((l) => l.detail).join(" ")).not.toMatch(/now recorded/);
    close();
  }, 60_000);
});
