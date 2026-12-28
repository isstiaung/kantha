// Five years of monthly statements into one account, two ways: the folder import (one run) and one file at a time in a shuffled
// order with a statement deleted and imported again (the Import page). The statements' starts and differences
// are re-derived after every import, so the work after each file must not grow with the square of the account's history: the
// ledgers both ways are written out in full (rows, narrations, raw, plugs' owners, checkpoints) and compared with what the app
// gave before the re-derivation was made to walk the account once (the golden files beside this test), and the times printed.
// Synthetic data only.
import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import { rawWithoutIds } from "@/core/engine/positions";
import * as repo from "@/core/repo";
import { deleteImport } from "./commit";
import { planFolder, runFolderPlan, RunPasswords } from "./folder";
import { parseFile } from "./generic/parseFile";
import { BUILTIN_PRESETS } from "./presets/builtin";
import { afterStatements, commitStatement, readStatement } from "./statementImport";

type Line = [day: string, narration: string, out: string, inn: string, balance: string];
const csv = (lines: readonly Line[]) => new TextEncoder().encode(["HDFC Bank Ltd.", "Account No: XXXXXXXX1111", "", "Date,Narration,Withdrawal Amt.,Deposit Amt.,Closing Balance", ...lines.map((l) => l.join(","))].join("\n"));
const pad = (n: number) => String(n).padStart(2, "0");

/** Months never downloaded: three with money moving (a start plug after each), one whose rows add up to nothing (no plug). */
const MISSING = new Set([6, 17, 30, 45]);
/** The month whose table lost a row (its printed balances jump: a difference inside the statement, imported on the Import page). */
const BROKEN = 40;
const MONTHS = 64;
/** A month's everyday payments and refunds beside its salary, bills and cash: about thirty rows a statement. */
const FILLER = 24;

/** Every month's rows as the bank printed them, the balance running on through the months nobody downloaded. */
function history(): { months: Line[][]; lost: Line } {
  let balance = 10_000;
  const months: Line[][] = [];
  let lost: Line | null = null;
  for (let m = 0; m < MONTHS; m++) {
    const y = String(2019 + Math.floor(m / 12)).slice(2);
    const mo = pad((m % 12) + 1);
    const moves: [day: number, narration: string, amount: number][] = [];
    if (m === 17) {
      // a month whose money comes back: the next statement starts where this one began
      moves.push([4, `UPI-SHOP-REF${m}A`, -250], [19, `UPI-REFUND-REF${m}B`, 250]);
    } else {
      moves.push([2, `NEFT IN-REF${m}A`, 3000 + m * 7], [7, `UPI-SHOP-REF${m}B`, -(400 + (m % 5) * 13)], [12, `UPI-BILL-REF${m}C`, -(120 + m)], [17, "ATM", -500]);
      // payments and their refunds, adding up to nothing
      for (let k = 0; k < FILLER; k++) moves.push([3 + (k % 23), `UPI-${k % 2 === 0 ? "PAY" : "BACK"}-REF${m}X${k}`, k % 2 === 0 ? -(20 + k) : 20 + k - 1]);
      // two rows on one day: their printed balances say which comes first
      moves.push([27, "ATM", -200], [27, `UPI-CAFE-REF${m}D`, -(35 + (m % 3))]);
    }
    const rows: Line[] = [];
    for (const [d, narration, amount] of moves.map((x, i) => [x, i] as const).sort((p, q) => p[0][0] - q[0][0] || p[1] - q[1]).map(([x]) => x)) {
      balance += amount;
      rows.push([`${pad(d)}/${mo}/${y}`, narration, amount < 0 ? (-amount).toFixed(2) : "", amount > 0 ? amount.toFixed(2) : "", balance.toFixed(2)]);
    }
    if (m === BROKEN) lost = rows.splice(rows.findIndex((r) => r[1].startsWith("UPI-BILL")), 1)[0]!;
    months.push(rows);
  }
  return { months, lost: lost! };
}

/** The files: one per month downloaded, and a quarter's download overlapping three of them. */
function folder(): Map<string, Line[]> {
  const { months } = history();
  const files = new Map<string, Line[]>();
  for (let m = 0; m < MONTHS; m++) {
    if (MISSING.has(m)) continue;
    files.set(`hdfc/${2019 + Math.floor(m / 12)}-${pad((m % 12) + 1)}.csv`, months[m]!);
  }
  // a download taken part-way through a day of one month to part-way through a day of the third
  files.set("hdfc/quarter.csv", [...months[50]!.slice(2), ...months[51]!, ...months[52]!.slice(0, 2)]);
  return files;
}

const BROKEN_NAME = `hdfc/${2019 + Math.floor(BROKEN / 12)}-${pad((BROKEN % 12) + 1)}.csv`;
const preset = BUILTIN_PRESETS.find((p) => p.id === "hdfc_savings")!;

/** One file as the Import page commits a pick of one. */
async function importOne(db: Db, name: string, lines: readonly Line[]) {
  const account = (await repo.listAccounts(db))[0]!;
  const bytes = csv(lines);
  const read = await readStatement({ filename: name.split("/")[1]!, bytes, sha256: name, grid: parseFile(bytes, name) }, { kind: "preset", id: preset.id, label: preset.label, preset }, account);
  const committed = (await commitStatement(db, account, read)).commit !== null;
  await afterStatements(db, account, { committed, pick: { files: [{ name, rows: [] }], committed } });
}

/** A fixed shuffle (the same every run). */
function shuffled<T>(xs: readonly T[], seed: number): T[] {
  const out = [...xs];
  let s = seed;
  for (let i = out.length - 1; i > 0; i--) {
    s = (s * 1103515245 + 12345) % 2147483648;
    const j = s % (i + 1);
    [out[i], out[j]] = [out[j]!, out[i]!];
  }
  return out;
}

/** The account's ledger in full, without ids or times: every row with its narration and raw, the file it is under, the checkpoints. */
async function written(db: Db, accountId: string) {
  const batches = new Map((await repo.listImportBatches(db)).map((b) => [b.id, b.filename]));
  const rows = (await repo.allTransactions(db))
    .filter((t) => t.accountId === accountId)
    .map((t) => JSON.stringify([t.tradeDate, t.type, t.amount.toFixed(), t.currency, t.narration, t.importBatchId ? (batches.get(t.importBatchId) ?? "?") : null, rawWithoutIds(t.raw ?? null)]))
    .sort();
  const checkpoints = (await repo.allCheckpoints(db))
    .filter((c) => c.accountId === accountId)
    .map((c) => JSON.stringify([c.date, c.kind, c.value?.toFixed() ?? null, c.importBatchId ? (batches.get(c.importBatchId) ?? "?") : null]))
    .sort();
  const imports = [...batches.values()].sort();
  return { rows, checkpoints, imports };
}

const brief = (rows: readonly string[]) => rows.map((r) => JSON.parse(r) as unknown[]).map((r) => `${r[0]} ${r[1]} ${r[2]}`).sort();

async function account(db: Db) {
  return repo.createAccount(db, { institution: "HDFC Bank", name: "Savings", type: "bank", currency: "INR", country: "IN", identifiers: { last4: "1111" } });
}

describe("five years of monthly statements into one account", () => {
  it("the folder import and one file at a time (shuffled, one deleted and imported again) give the ledgers they gave before, in bounded time", async () => {
    const files = folder();
    const names = [...files.keys()];
    expect(names).toHaveLength(61);

    // the folder import: the broken month on the Import page first (the folder import leaves it there), then one run of the rest
    const one = await testDb();
    const a1 = await account(one.db);
    let started = performance.now();
    await importOne(one.db, BROKEN_NAME, files.get(BROKEN_NAME)!);
    const rest = names.filter((n) => n !== BROKEN_NAME);
    const io = { read: async (p: string) => csv(files.get(p)!), passwords: new RunPasswords(async () => null) };
    const plan = await planFolder(one.db, rest.map((p) => ({ path: p, relPath: p })), io);
    const result = await runFolderPlan(one.db, plan.lines, { read: io.read });
    const folderMs = performance.now() - started;
    expect(result.failed).toEqual([]);
    expect(result.done).toBe(60);
    const viaFolder = await written(one.db, a1.id);
    one.close();

    // one at a time in a shuffled order; then a statement in the middle deleted and imported again
    const two = await testDb();
    const a2 = await account(two.db);
    started = performance.now();
    for (const n of shuffled(names, 7)) await importOne(two.db, n, files.get(n)!);
    const again = "hdfc/2021-03.csv";
    await deleteImport(two.db, (await repo.listImportBatches(two.db)).find((b) => b.filename === "2021-03.csv")!.id);
    await afterStatements(two.db, a2, { committed: true });
    await importOne(two.db, again, files.get(again)!);
    const singleMs = performance.now() - started;
    const viaSingles = await written(two.db, a2.id);
    two.close();

    console.log(`plugPerf: folder import of 61 statements ${Math.round(folderMs)} ms; one at a time ${Math.round(singleMs)} ms`);

    // one rule, any order and grouping: the same rows and amounts
    expect(brief(viaSingles.rows)).toEqual(brief(viaFolder.rows));
    // three start plugs after the missing months that moved money, none after the one that did not, the first statement's start,
    // and one adjustment for the lost row
    expect(brief(viaFolder.rows).filter((r) => r.includes("OPENING_BALANCE"))).toEqual([
      "2019-01-01 OPENING_BALANCE 10000",
      "2019-08-01 OPENING_BALANCE 1768",
      "2021-08-01 OPENING_BALANCE 1925",
      "2022-05-27 OPENING_BALANCE -160",
      "2022-11-01 OPENING_BALANCE 2015",
    ]);
    // and everything else exactly as before (narrations, raw, which import each plug is under, checkpoints)
    await expect(JSON.stringify(viaFolder, null, 1)).toMatchFileSnapshot("./__golden__/plugPerf.folder.json");
    await expect(JSON.stringify(viaSingles, null, 1)).toMatchFileSnapshot("./__golden__/plugPerf.singles.json");
  }, 600_000);
});
