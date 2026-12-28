// Review 4 of the import pipeline: two downloads of one printed period where the reader sums something over the
// period (a Tax P&L's charges). Synthetic workbooks only.
import * as XLSX from "xlsx";
import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import * as repo from "@/core/repo";
import { perform } from "@/core/decisions";
import { sha256HexBytes } from "./commit";
import { planFolder, runFolderPlan, RunPasswords } from "./folder";

// a past year, so nothing here depends on the day the test runs
const FROM = "2024-04-01";
const TO = "2025-03-31";
const NAME = "taxpnl-XX0000-2024_2025-Q1-Q4.xlsx";

function workbook(brokerage: string, stt: string, dated: string[][], closing: string): Uint8Array {
  const wb = XLSX.utils.book_new();
  const sheet = (name: string, rows: string[][]) => XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(rows), name);
  sheet("Equity", [[`P&L Statement for Equity from ${FROM} to ${TO}`], [], ["Charges"], ["Account Head", "Amount"], ["Brokerage - Z", brokerage], ["Securities Transaction Tax - Z", stt]]);
  sheet("Other Debits and Credits", [[`Other Debits and Credits from ${FROM} to ${TO}`], ["Particulars", "Posting Date", "Debit", "Credit"], ...dated]);
  sheet("Ledger Balances", [[`Ledger Balances from ${FROM} to ${TO}`], ["Zerodha"], ["Opening Balance", "1000"], ["Closing Balance", closing]]);
  sheet("Tradewise Exits from 2024", [[`Tradewise Exits from ${FROM} to ${TO}`]]);
  return new Uint8Array(XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer);
}

const may = ["DP Charges for Sale of SAMPLE on 02/05/2024", "2024-05-04", "15.93", "0"];
const nov = ["DP Charges for Sale of OTHER on 08/11/2024", "2024-11-10", "15.93", "0"];
// downloaded in October: the year's charges so far, and the May line
const october = workbook("50.00", "30.00", [may], "904.07");
// downloaded after the year: the whole year's charges, and both lines
const yearEnd = workbook("120.50", "80.00", [may, nov], "767.64");

async function importFolder(db: Db, files: Record<string, Uint8Array>) {
  const io = { read: async (p: string) => files[p]!, passwords: new RunPasswords(async () => null) };
  const plan = await planFolder(db, Object.keys(files).map((p) => ({ path: p, relPath: p })), io);
  const result = await runFolderPlan(db, plan.lines, { read: io.read });
  return { plan, result };
}
const statuses = async (db: Db, files: Record<string, Uint8Array>) => {
  const io = { read: async (p: string) => files[p]!, passwords: new RunPasswords(async () => null) };
  const plan = await planFolder(db, Object.keys(files).map((p) => ({ path: p, relPath: p })), io);
  return plan.lines.map((l) => `${l.file.relPath}: ${l.status}`);
};
const ledgerOf = async (db: Db, accountId: string) =>
  (await repo.allTransactions(db))
    .filter((t) => t.accountId === accountId)
    .map((t) => `${t.tradeDate} ${t.type} ${t.amount.toFixed(2)}`)
    .sort();

const WHOLE_YEAR = ["2024-05-04 FEE 15.93", "2024-11-10 FEE 15.93", "2025-03-31 FEE 120.50", "2025-03-31 TAX 80.00"];

describe("review 4: a Tax P&L downloaded part-way through its year and again after it, both kept in the folder", () => {
  for (const [label, files] of [
    ["the year-end download read first", { [`zerodha/a/${NAME}`]: yearEnd, [`zerodha/b/${NAME}`]: october }],
    ["the October download read first", { [`zerodha/a/${NAME}`]: october, [`zerodha/b/${NAME}`]: yearEnd }],
  ] as const) {
    it(`${label}: the year's rows are on the ledger, and stay there when the folder is imported again`, async () => {
      const { db, close } = await testDb();
      const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
      const first = await importFolder(db, files);
      expect(first.result.failed).toEqual([]);
      const once = await ledgerOf(db, broker.id);
      const plan = await statuses(db, files);
      await importFolder(db, files);
      const twice = await ledgerOf(db, broker.id);
      expect({ once, twice }).toEqual({ once: WHOLE_YEAR, twice: WHOLE_YEAR });
      // at rest: neither file is offered as new (one replacing the other at every reading)
      expect(plan.filter((s) => s.endsWith(": new"))).toEqual([]);
      close();
    }, 120_000);
  }
});

// Two downloads of one year with the same dated lines and different period sums
// keep the later figures: the later last dated line, then the larger sums, then the lower file fingerprint.
describe("two downloads of one year with the same dated lines and different charges", () => {
  // taken a few days apart: the same two DP lines, the year's charges summed to a different figure
  const larger = workbook("120.50", "80.00", [may, nov], "767.64");
  const smaller = workbook("118.00", "80.00", [may, nov], "770.14");
  for (const [label, files] of [
    ["the larger charges read first", { [`zerodha/a/${NAME}`]: larger, [`zerodha/b/${NAME}`]: smaller }],
    ["the smaller charges read first", { [`zerodha/a/${NAME}`]: smaller, [`zerodha/b/${NAME}`]: larger }],
  ] as const) {
    it(`${label}: the larger charges are kept, and stay when the folder is imported again`, async () => {
      const { db, close } = await testDb();
      const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
      expect((await importFolder(db, files)).result.failed).toEqual([]);
      const once = await ledgerOf(db, broker.id);
      const plan = await statuses(db, files);
      await importFolder(db, files);
      // 120.50 + 80.00 = 200.50 against 118.00 + 80.00 = 198.00: the first download's figures
      expect({ once, twice: await ledgerOf(db, broker.id) }).toEqual({ once: WHOLE_YEAR, twice: WHOLE_YEAR });
      expect(plan.filter((s) => s.endsWith(": new"))).toEqual([]);
      close();
    }, 120_000);
  }

  it("the same figures in both (the closing balance aside): the lower fingerprint is kept, in either order", async () => {
    const one = workbook("120.50", "80.00", [may, nov], "767.64");
    const other = workbook("120.50", "80.00", [may, nov], "767.65");
    const lower = [await sha256HexBytes(one), await sha256HexBytes(other)].sort()[0];
    const kept: string[] = [];
    for (const files of [{ [`zerodha/a/${NAME}`]: one, [`zerodha/b/${NAME}`]: other }, { [`zerodha/a/${NAME}`]: other, [`zerodha/b/${NAME}`]: one }]) {
      const { db, close } = await testDb();
      await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
      await importFolder(db, files);
      await importFolder(db, files);
      kept.push(...(await repo.listImportBatches(db)).map((b) => b.sha256));
      close();
    }
    expect(kept).toEqual([lower, lower]);
  }, 120_000);
});

// Two downloads of one year, each with a dated line the other lacks: shown both, the user keeps
// one, the pick replayed by the files' fingerprints.
describe("two downloads of one year, each with a line the other lacks", () => {
  const dec = ["DP Charges for Sale of THIRD on 01/12/2024", "2024-12-03", "15.93", "0"];
  const withNov = workbook("120.50", "80.00", [may, nov], "767.64");
  const withDec = workbook("120.50", "80.00", [may, dec], "767.64");
  const files = { [`zerodha/a/${NAME}`]: withNov, [`zerodha/b/${NAME}`]: withDec };
  const DEC_YEAR = ["2024-05-04 FEE 15.93", "2024-12-03 FEE 15.93", "2025-03-31 FEE 120.50", "2025-03-31 TAX 80.00"];
  const pickDec = async (db: Db) => {
    const [n, d] = [await sha256HexBytes(withNov), await sha256HexBytes(withDec)];
    await perform(db, "import.pick", { chosen: { sha256: d, filename: "b" }, others: [{ sha256: n, filename: "a" }], period: { from: FROM, to: TO } });
  };

  it("both in the folder: neither is imported, and the plan shows both, with what each has that the other lacks", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const { plan } = await importFolder(db, files);
    expect(plan.lines.map((l) => l.status)).toEqual(["choose", "choose"]);
    expect(plan.lines[0]!.choice?.downloads.map((d) => [d.filename, d.rows, d.first, d.last, d.onlyHere])).toEqual([
      [`zerodha/a/${NAME}`, 2, "2024-05-04", "2024-11-10", ["10 Nov 2024 DP Charges for Sale of OTHER on 08/11/2024 ₹15.93"]],
      [`zerodha/b/${NAME}`, 2, "2024-05-04", "2024-12-03", ["3 Dec 2024 DP Charges for Sale of THIRD on 01/12/2024 ₹15.93"]],
    ]);
    expect(await ledgerOf(db, broker.id)).toEqual([]);
    close();
  }, 120_000);

  it("the one the user keeps goes in, the other does not, and a Start over (the pick replayed) gives the same ledger", async () => {
    const ledgers: string[][] = [];
    for (const pickFirst of [false, true]) {
      const { db, close } = await testDb();
      const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
      if (pickFirst) await pickDec(db);
      else {
        await importFolder(db, files);
        await pickDec(db);
      }
      const { plan } = await importFolder(db, files);
      if (!pickFirst) expect(plan.lines.map((l) => `${l.file.relPath}: ${l.status}`)).toEqual([`zerodha/a/${NAME}: skipped`, `zerodha/b/${NAME}: new`]);
      await importFolder(db, files);
      ledgers.push(await ledgerOf(db, broker.id));
      expect((await statuses(db, files)).filter((s) => s.endsWith(": new"))).toEqual([]);
      close();
    }
    expect(ledgers).toEqual([DEC_YEAR, DEC_YEAR]);
  }, 120_000);

  it("one imported before, the other arriving: the plan asks, and the pick replaces the import", async () => {
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    await importFolder(db, { [`zerodha/a/${NAME}`]: withNov });
    expect(await ledgerOf(db, broker.id)).toEqual(WHOLE_YEAR);
    const { plan } = await importFolder(db, files);
    const asked = plan.lines.find((l) => l.file.relPath === `zerodha/b/${NAME}`)!;
    expect(asked.status).toBe("choose");
    expect(asked.choice?.downloads.map((d) => [d.rows, d.last, d.onlyHere.length])).toEqual([
      [2, "2024-12-03", 1],
      [2, "2024-11-10", 1],
    ]);
    // nothing replaced until the user picks
    expect(await ledgerOf(db, broker.id)).toEqual(WHOLE_YEAR);
    await pickDec(db);
    await importFolder(db, files);
    expect(await ledgerOf(db, broker.id)).toEqual(DEC_YEAR);
    expect((await statuses(db, files)).filter((s) => s.endsWith(": new"))).toEqual([]);
    close();
  }, 120_000);
});
