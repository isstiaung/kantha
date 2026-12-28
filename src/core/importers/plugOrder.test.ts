// One rule for gaps between bank statements: the same statements give the same ledger whatever order and
// grouping they arrive in, every printed running balance is reached to the paisa, and deleting a statement leaves what never
// importing it leaves. Synthetic data only.
import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import { buildPositions } from "@/core/engine/positions";
import * as repo from "@/core/repo";
import { deleteImport } from "./commit";
import { planFolder, runFolderPlan, RunPasswords } from "./folder";
import { parseFile } from "./generic/parseFile";
import { BUILTIN_PRESETS } from "./presets/builtin";
import { afterStatements, commitStatement, readStatement } from "./statementImport";

type Line = [day: string, narration: string, out: string, inn: string, balance: string];
const csv = (lines: Line[]) => new TextEncoder().encode(["HDFC Bank Ltd.", "Account No: XXXXXXXX1111", "", "Date,Narration,Withdrawal Amt.,Deposit Amt.,Closing Balance", ...lines.map((l) => l.join(","))].join("\n"));

// January opens at 1000; February joins it; March is printed only in the long download; April opens where March closed
const JAN: Line[] = [["05/01/24", "SALARY", "", "500.00", "1500.00"], ["20/01/24", "RENT", "200.00", "", "1300.00"]];
const FEB: Line[] = [["03/02/24", "UPI-SHOP-REF0001", "100.00", "", "1200.00"], ["18/02/24", "NEFT IN-REF0002", "", "300.00", "1500.00"], ["25/02/24", "ATM", "50.00", "", "1450.00"], ["25/02/24", "ATM", "50.00", "", "1400.00"]];
const APR: Line[] = [["02/04/24", "UPI-BILL-REF0004", "150.00", "", "1800.00"], ["15/04/24", "BONUS", "", "1000.00", "2800.00"]];
// a download from 18 Feb to 2 Apr: the rows it shares with February and April printed with their narrations broken elsewhere
const LONG: Line[] = [["18/02/24", "NEFT IN- REF0002", "", "300.00", "1500.00"], ["25/02/24", "ATM ", "50.00", "", "1450.00"], ["25/02/24", "ATM ", "50.00", "", "1400.00"], ["10/03/24", "REFUND", "", "550.00", "1950.00"], ["02/04/24", "UPI-BILL- REF0004", "150.00", "", "1800.00"]];
// a February whose table lost a credit of 100 between its first two rows: its printed balances jump by 100 (a difference inside
// the statement); a short download of 10 Feb prints the lost row
const FEB_BROKEN: Line[] = [["03/02/24", "UPI-SHOP-REF0001", "100.00", "", "1200.00"], ["18/02/24", "NEFT IN-REF0002", "", "300.00", "1600.00"], ["25/02/24", "ATM", "50.00", "", "1550.00"]];
const MID_FEB: Line[] = [["10/02/24", "CASHBACK", "", "100.00", "1300.00"]];
const APR_AFTER_BROKEN: Line[] = [["02/04/24", "UPI-BILL-REF0004", "150.00", "", "1800.00"]];
const FOUR = ["hdfc/jan.csv", "hdfc/feb.csv", "hdfc/apr.csv", "hdfc/long.csv"];
const FILES: Record<string, Line[]> = { "hdfc/jan.csv": JAN, "hdfc/feb.csv": FEB, "hdfc/apr.csv": APR, "hdfc/long.csv": LONG, "hdfc/feb-broken.csv": FEB_BROKEN, "hdfc/mid-feb.csv": MID_FEB, "hdfc/apr-b.csv": APR_AFTER_BROKEN };

/** Files the folder import leaves for the Import page (a running balance that does not add up): committed as the page commits a pick. */
const BY_HAND = new Set(["hdfc/feb-broken.csv"]);

async function importByHand(db: Db, names: readonly string[]) {
  const account = (await repo.listAccounts(db))[0]!;
  const preset = BUILTIN_PRESETS.find((p) => p.id === "hdfc_savings")!;
  let committed = false;
  for (const n of names) {
    const bytes = csv(FILES[n]!);
    const read = await readStatement({ filename: n.split("/")[1]!, bytes, sha256: n, grid: parseFile(bytes, n) }, { kind: "preset", id: preset.id, label: preset.label, preset }, account);
    if ((await commitStatement(db, account, read)).commit) committed = true;
  }
  await afterStatements(db, account, { committed, pick: { files: names.map((n) => ({ name: n, rows: [] })), committed } });
}

async function importRun(db: Db, all: readonly string[]) {
  const hand = all.filter((n) => BY_HAND.has(n));
  const names = all.filter((n) => !BY_HAND.has(n));
  if (hand.length > 0) await importByHand(db, hand);
  if (names.length === 0) return;
  const files = Object.fromEntries(names.map((n) => [n, csv(FILES[n]!)]));
  const io = { read: async (p: string) => files[p]!, passwords: new RunPasswords(async () => null) };
  const plan = await planFolder(db, names.map((p) => ({ path: p, relPath: p })), io);
  const result = await runFolderPlan(db, plan.lines, { read: io.read });
  expect(result.failed).toEqual([]);
}

const iso = (d: string) => `20${d.slice(6, 8)}-${d.slice(3, 5)}-${d.slice(0, 2)}`;

/** The ledger as rows (date, type, amount), and whether every balance the given statements print is reached at the end of its day. */
async function outcome(db: Db, accountId: string, printed: readonly string[], closingOnly: ReadonlySet<string> = new Set()) {
  const txns = (await repo.allTransactions(db)).filter((t) => t.accountId === accountId);
  const rows = txns.map((t) => `${t.tradeDate} ${t.type} ${t.amount.toFixed(2)}`).sort();
  const cashOn = (day: string) => buildPositions(txns.filter((t) => t.tradeDate <= day)).find((p) => p.instrumentId === null)?.quantity.toFixed(2) ?? "0.00";
  const misses: string[] = [];
  for (const name of printed) {
    const lines = FILES[name]!;
    // the balance after the last row of each day the statement prints
    const endOfDay = new Map<string, string>();
    for (const l of closingOnly.has(name) ? lines.slice(-1) : lines) endOfDay.set(iso(l[0]), l[4]);
    for (const [day, bal] of endOfDay) if (cashOn(day) !== bal) misses.push(`${name} ${day}: printed ${bal}, ledger ${cashOn(day)}`);
  }
  return { rows, misses };
}

async function scenario(runs: readonly (readonly string[])[], after?: (db: Db) => Promise<void>, closingOnly: ReadonlySet<string> = new Set(), settle?: (db: Db) => Promise<unknown>) {
  const { db, close } = await testDb();
  const a = await repo.createAccount(db, { institution: "HDFC Bank", name: "Savings", type: "bank", currency: "INR", country: "IN", identifiers: { last4: "1111" } });
  for (const r of runs) await importRun(db, r);
  if (after) await after(db);
  const printed = [...new Set(runs.flat())];
  const out = { ...(await outcome(db, a.id, printed, closingOnly)), ...(settle ? { settle: await settle(db) } : {}) };
  close();
  return out;
}

function permutations<T>(xs: readonly T[]): T[][] {
  if (xs.length <= 1) return [[...xs]];
  return xs.flatMap((x, i) => permutations([...xs.slice(0, i), ...xs.slice(i + 1)]).map((p) => [x, ...p]));
}

describe("statements arriving in any order", () => {
  it("with March missing: one plug of the 550 March brought, on the day before April's first row, in every order, every printed balance reached", async () => {
    const names = ["hdfc/jan.csv", "hdfc/feb.csv", "hdfc/apr.csv"];
    const together = await scenario([names]);
    expect(together.misses).toEqual([]);
    expect(together.rows.filter((r) => r.includes("OPENING_BALANCE"))).toEqual(["2024-01-04 OPENING_BALANCE 1000.00", "2024-04-01 OPENING_BALANCE 550.00"]);
    for (const order of permutations(names)) {
      const one = await scenario(order.map((n) => [n]));
      expect({ order, ...one }).toEqual({ order, ...together });
    }
  }, 120_000);

  it("with the long download that prints March: no plug but the first, in every order of the four, and the same ledger as all four in one run", async () => {
    const names = FOUR;
    const together = await scenario([names]);
    expect(together.misses).toEqual([]);
    expect(together.rows.filter((r) => r.includes("OPENING_BALANCE"))).toEqual(["2024-01-04 OPENING_BALANCE 1000.00"]);
    // each overlapping row once, whatever its narration's spacing
    expect(together.rows.filter((r) => r.startsWith("2024-02-25"))).toEqual(["2024-02-25 WITHDRAWAL 50.00", "2024-02-25 WITHDRAWAL 50.00"]);
    for (const order of permutations(names)) {
      const one = await scenario(order.map((n) => [n]));
      expect({ order, ...one }).toEqual({ order, ...together });
    }
    // two at a time
    const paired = await scenario([["hdfc/apr.csv", "hdfc/long.csv"], ["hdfc/feb.csv", "hdfc/jan.csv"]]);
    expect(paired).toEqual(together);
  }, 240_000);

  it("deleting a statement leaves what never importing it leaves: a plug it made unnecessary comes back", async () => {
    const without = await scenario([["hdfc/jan.csv", "hdfc/feb.csv", "hdfc/apr.csv"]]);
    expect(without.misses).toEqual([]);
    // the long download read after the others (its shared rows are theirs): deleting it brings April's plug back
    const deleted = await scenario([["hdfc/jan.csv", "hdfc/feb.csv", "hdfc/apr.csv"], ["hdfc/long.csv"]], async (db) => {
      await deleteImport(db, (await repo.listImportBatches(db)).find((b) => b.filename === "long.csv")!.id);
    });
    // its own balances are not on the ledger's files any more: only the other three are checked
    expect({ ...deleted, misses: deleted.misses.filter((m) => !m.startsWith("hdfc/long.csv")) }).toEqual(without);
    // January deleted: February's start is plugged, as when January never came
    const noJan = await scenario([["hdfc/feb.csv", "hdfc/apr.csv", "hdfc/long.csv"]]);
    expect(noJan.misses).toEqual([]);
    expect(noJan.rows.filter((r) => r.includes("OPENING_BALANCE"))).toEqual(["2024-02-02 OPENING_BALANCE 1300.00"]);
    const janDeleted = await scenario([FOUR], async (db) => {
      await deleteImport(db, (await repo.listImportBatches(db)).find((b) => b.filename === "jan.csv")!.id);
    });
    expect({ ...janDeleted, misses: janDeleted.misses.filter((m) => !m.startsWith("hdfc/jan.csv")) }).toEqual(noJan);
  }, 60_000);

  it("a statement whose own rows do not add up gets one balance adjustment on its closing day, in every order and grouping, listed on To settle; the lost row arriving takes it away", async () => {
    const { openItems } = await import("@/core/settle/items");
    const adjusted = async (db: Db) => (await openItems(db, "2024-06-30")).filter((i) => i.id.startsWith("doubt:adjusted:")).map((i) => i.title);
    const broken = new Set(["hdfc/feb-broken.csv"]);
    const names = ["hdfc/jan.csv", "hdfc/feb-broken.csv", "hdfc/apr-b.csv"];
    const together = await scenario([names], undefined, broken, adjusted);
    expect(together.misses).toEqual([]);
    // 1300 − 100 + 300 − 50 = 1450 against the 1550 printed: +100 on 25 Feb; April opens at 1950 with March missing: 400 on 1 Apr
    expect(together.rows.filter((r) => r.includes("OPENING_BALANCE"))).toEqual(["2024-01-04 OPENING_BALANCE 1000.00", "2024-02-25 OPENING_BALANCE 100.00", "2024-04-01 OPENING_BALANCE 400.00"]);
    expect(together.settle).toEqual(["HDFC Bank · Savings: the statement's rows do not add up to the balance it prints on 25 Feb 2024"]);
    for (const order of permutations(names)) {
      expect({ order, ...(await scenario(order.map((n) => [n]), undefined, broken, adjusted)) }).toEqual({ order, ...together });
    }
    expect(await scenario([["hdfc/apr-b.csv", "hdfc/feb-broken.csv"], ["hdfc/jan.csv"]], undefined, broken, adjusted)).toEqual(together);
    expect(await scenario([["hdfc/jan.csv"], ["hdfc/apr-b.csv", "hdfc/feb-broken.csv"]], undefined, broken, adjusted)).toEqual(together);

    // the short download printing the lost row: no adjustment left, whatever came first, every printed balance reached
    const all = [...names, "hdfc/mid-feb.csv"];
    const whole = await scenario([all], undefined, new Set(), adjusted);
    expect(whole.misses).toEqual([]);
    expect(whole.rows.filter((r) => r.includes("OPENING_BALANCE"))).toEqual(["2024-01-04 OPENING_BALANCE 1000.00", "2024-04-01 OPENING_BALANCE 400.00"]);
    expect(whole.settle).toEqual([]);
    for (const order of permutations(all)) {
      expect({ order, ...(await scenario(order.map((n) => [n]), undefined, new Set(), adjusted)) }).toEqual({ order, ...whole });
    }
  }, 300_000);
});
