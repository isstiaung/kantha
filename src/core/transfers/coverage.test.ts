import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { commitImport } from "@/core/importers/commit";
import type { CanonicalRow } from "@/core/importers/types";
import { runMaintenance, MAINTENANCE_TASKS } from "@/core/maintenance";
import { dropMirrorsDisprovedByStatements, isCovered, loadStatementCoverage, mirrorAll, suggestMirrors } from "./index";

const row = (type: CanonicalRow["type"], date: string, amount: string, narration: string, i: number): CanonicalRow => ({ tradeDate: date, type, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration, rowIndex: i, raw: {} });

async function setup() {
  const { db, close } = await testDb();
  const axis = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
  const baroda = await repo.createAccount(db, { name: "Savings", institution: "Bank of Baroda", type: "bank", currency: "INR", country: "IN" });
  // a third party pays in from their own account: Axis's narration names their bank, Bank of Baroda
  const legs = ([["2022-03-09", "8200"], ["2022-05-25", "6400"], ["2023-02-14", "11900"]] as const).map(([d, a], i) => row("DEPOSIT", d, a, "NEFT/N123/SAMPLE TRADERS/BANK OF BARODA/", i));
  await commitImport(db, { source: "generic", accountId: axis.id, currency: "INR", filename: "axis.csv", sha256: "a", storedPath: null, params: {}, checkpoint: null, fresh: legs.map((r, i) => ({ row: r, hash: `ax-${i}` })) });
  return { db, close, axis, baroda };
}

/** A Baroda statement with few rows: the nearest ones are 12 to 20 days from each Axis credit, and it closes with a balance. */
async function secondStatement(db: Awaited<ReturnType<typeof testDb>>["db"], accountId: string, sha: string, rows: [string, string][], closing: [string, string], openingBalance?: string) {
  // the balance the statement implies before its first row, as the Import page derives it: it plugs the ledger to it
  const first = rows[0]![0];
  const dayBefore = new Date(Date.parse(`${first}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
  const opening = openingBalance === undefined ? null : { date: dayBefore, balance: D(openingBalance), firstRowDate: first };
  return commitImport(db, { source: "generic", accountId, currency: "INR", filename: `${sha}.csv`, sha256: sha, storedPath: null, params: {}, checkpoint: { date: closing[0], balance: D(closing[1]) }, opening, fresh: rows.map(([d, a], i) => ({ row: row("DEPOSIT", d, a, "INTEREST", i), hash: `${sha}-${i}` })) });
}

describe("statement coverage", () => {
  it("a statement covers its whole period, not just ±10 days of its rows: a mirror on a quiet day inside it is disproved", async () => {
    const { db, close, axis, baroda } = await setup();
    // the mirrors were created before Baroda's statement arrived (the import-time drop then removes them)…
    expect(await mirrorAll(db)).toBe(3);
    await secondStatement(db, baroda.id, "cn-1", [["2022-02-17", "10"], ["2022-03-29", "10"], ["2022-05-13", "10"], ["2022-06-14", "10"]], ["2022-06-30", "40"]);
    // …the two inside the statement's period went, though no Baroda row is within 10 days of 2022-05-25 (12 and 20 days away)
    const left = (await repo.allTransactions(db)).filter((t) => (t.raw as Record<string, unknown> | null)?.mirrorOf);
    expect(left.map((t) => t.tradeDate)).toEqual(["2023-02-14"]);
    // a later statement that reaches its own closing without the mirror in between disproves the third one too
    await secondStatement(db, baroda.id, "cn-2", [["2023-01-23", "10"], ["2023-03-17", "10"]], ["2023-03-28", "60"]);
    expect((await repo.allTransactions(db)).filter((t) => (t.raw as Record<string, unknown> | null)?.mirrorOf)).toEqual([]);
    // and nothing re-proposes them
    expect((await suggestMirrors(db)).map((m) => m.leg.tradeDate)).toEqual([]);
    void axis;
    close();
  });

  it("mirrors created AFTER the statement that disproves them are dropped on the next open (the maintenance task)", async () => {
    const { db, close, baroda } = await setup();
    await secondStatement(db, baroda.id, "cn-1", [["2022-02-17", "10"], ["2022-06-14", "10"]], ["2022-06-30", "20"]);
    await secondStatement(db, baroda.id, "cn-2", [["2022-07-05", "10"], ["2023-03-17", "10"]], ["2023-03-28", "30"]);
    // force the old state: mirrors inserted by hand as was allowed before a statement covered its whole period
    for (const leg of (await repo.allTransactions(db)).filter((t) => t.narration?.includes("SAMPLE TRADERS"))) {
      await repo.createTransaction(db, { accountId: baroda.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: leg.tradeDate, quantity: null, price: null, amount: leg.amount, fees: ZERO, taxes: ZERO, currency: "INR", narration: `Other side of: ${leg.narration}`, raw: { mirrorOf: leg.id } });
    }
    await runMaintenance(db, MAINTENANCE_TASKS.filter((t) => t.key === "drop-disproved-mirrors"));
    expect((await repo.allTransactions(db)).filter((t) => (t.raw as Record<string, unknown> | null)?.mirrorOf)).toEqual([]);
    expect(await dropMirrorsDisprovedByStatements(db)).toBe(0);
    close();
  });

  it("two statements that join exactly cover the days between them; a gap the balances do not bridge stays open", async () => {
    const { db, close, baroda } = await setup();
    const coverage = async () => loadStatementCoverage(db);
    await secondStatement(db, baroda.id, "cn-1", [["2024-01-05", "100"]], ["2024-01-31", "100"], "0");
    // the March statement lands on a ledger that already has rows, so (as on the Import page) it records no opening plug; its
    // closing 150 is what the ledger reaches (100 + 50): nothing moved in February, so February is covered
    await secondStatement(db, baroda.id, "cn-2", [["2024-03-10", "50"]], ["2024-03-31", "150"]);
    expect(isCovered(await coverage(), baroda.id, "2024-02-15")).toBe(true);
    // the June statement closes at 700 against a ledger of 200: something moved in April or May that no statement shows
    await secondStatement(db, baroda.id, "cn-3", [["2024-06-10", "50"]], ["2024-06-30", "700"]);
    const cov = await coverage();
    expect(isCovered(cov, baroda.id, "2024-05-01")).toBe(false);
    // the closing balance ends a statement exactly; the first row is allowed ten days of unprinted period before it
    expect(isCovered(cov, baroda.id, "2023-12-27")).toBe(true);
    expect(isCovered(cov, baroda.id, "2023-12-20")).toBe(false);
    expect(isCovered(cov, baroda.id, "2024-07-02")).toBe(false);
    close();
  });

  it("an account whose closing date has passed is closed on the next open and its leftover balance written off", async () => {
    const { db, close } = await testDb();
    const forex = await repo.createAccount(db, { name: "Forex", institution: "Axis Bank", type: "bank", currency: "EUR", country: "IN", closedAt: "2019-09-30" });
    await repo.createTransaction(db, { accountId: forex.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2018-11-26", quantity: null, price: null, amount: D("210.50"), fees: ZERO, taxes: ZERO, currency: "EUR" });
    await runMaintenance(db, MAINTENANCE_TASKS.filter((t) => t.key === "close-dated-accounts"));
    const a = (await repo.listAccounts(db)).find((x) => x.id === forex.id)!;
    expect(a.status).toBe("closed");
    const plug = (await repo.allTransactions(db)).find((t) => t.type === "OPENING_BALANCE")!;
    expect([plug.tradeDate, plug.amount.toFixed()]).toEqual(["2019-10-01", "-210.5"]);
    // idempotent
    await runMaintenance(db, MAINTENANCE_TASKS.filter((t) => t.key === "close-dated-accounts"));
    expect((await repo.allTransactions(db)).filter((t) => t.type === "OPENING_BALANCE")).toHaveLength(1);
    close();
  });
});
