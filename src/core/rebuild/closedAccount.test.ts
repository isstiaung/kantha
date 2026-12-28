// An account that has closed, on a full rebuild: the closing is replayed before the statements are in, and everything still ends as
// it did when the user closed the account last. Money dated on or before the closing day is placed there; money after it is not.
// Synthetic data only.
import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import type { AccountType } from "@/core/model/enums";
import { testDb } from "@/core/db/testing";
import { loadSetup, parseSetup, perform, serialiseSetup } from "@/core/decisions";
import { afterImportCommitted, setupStatus } from "@/core/decisions/journal";
import { netWorthAt } from "@/core/engine/networth";
import { afterImport } from "@/core/importers/afterImport";
import { commitImport } from "@/core/importers/commit";
import { withLedgerLock } from "@/core/ledgerLock";
import { D, ZERO } from "@/core/model/decimal";
import { loadEngineInput } from "@/core/reconcile";
import * as repo from "@/core/repo";
import { listTransferLinks, mirrorAll, suggestMirrors, unplacedTransfers } from "@/core/transfers";

type Line = [date: string, type: "DEPOSIT" | "WITHDRAWAL", amount: string, narration: string];
const FILES: Record<string, { institution: string; lines: Line[]; balance?: [date: string, value: string] }> = {
  main: {
    institution: "Sample Bank",
    lines: [
      ["2025-01-02", "DEPOSIT", "90000", "SALARY SAMPLE EMPLOYER"],
      ["2025-01-10", "WITHDRAWAL", "5000", "NEFT TO OTHER BANK SELF"],
      ["2025-02-10", "WITHDRAWAL", "7000", "NEFT TO OTHER BANK SELF TWO"],
      ["2025-03-10", "DEPOSIT", "1500", "NEFT FROM OTHER BANK SELF"],
      ["2025-04-30", "WITHDRAWAL", "300", "NEFT TO OTHER BANK ON THE DAY IT CLOSED"],
    ],
  },
  later: { institution: "Sample Bank", lines: [["2025-06-10", "WITHDRAWAL", "800", "NEFT TO OTHER BANK AFTER IT CLOSED"]] },
  // the closed account's own statement: one of the transfers above, and money of its own
  own: { institution: "Other Bank", lines: [["2025-01-10", "DEPOSIT", "5000", "NEFT IN FROM SAMPLE"], ["2025-01-12", "WITHDRAWAL", "200", "POS SHOP"]] },
};
const CLOSED = "2025-04-30";
const DAYS = ["2025-01-31", "2025-02-28", "2025-04-30", "2025-05-01", "2025-05-31", "2026-01-31"];

async function importFile(db: Db, name: string) {
  const { institution, lines, balance } = FILES[name]!;
  const accountId = (await repo.listAccounts(db)).find((a) => a.institution === institution)!.id;
  const fresh = lines.map(([tradeDate, type, amount, narration], i) => ({ row: { tradeDate, type, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration, rowIndex: i, raw: {} }, hash: `${name}-${i}` }));
  const r = await commitImport(db, { source: "generic", accountId, currency: "INR", filename: `${name}.csv`, sha256: Buffer.from(name).toString("hex").padEnd(64, "0"), storedPath: null, params: {}, fresh, checkpoint: balance ? { date: balance[0], balance: D(balance[1]) } : null } as unknown as Parameters<typeof commitImport>[1]);
  await afterImport(db, { accountId });
  await afterImportCommitted(db);
  return r;
}
const account = (db: Db, institution: string, name: string, type: AccountType = "bank") => perform(db, "account.create", { institution, name, type, currency: "INR", country: "IN" });
async function says(db: Db) {
  const names = new Map((await repo.listAccounts(db)).map((a) => [a.id, a.institution]));
  const input = await loadEngineInput(db);
  return {
    rows: (await repo.allTransactions(db)).map((t) => `${names.get(t.accountId)} ${t.tradeDate} ${t.type} ${t.amount.toFixed()} ${t.narration} [${t.flowClass ?? ""}]`).sort(),
    links: (await listTransferLinks(db)).map((l) => `${l.out.tradeDate} ${l.out.amount.toFixed()} ${names.get(l.out.accountId)} -> ${names.get(l.in.accountId)}`).sort(),
    worth: DAYS.map((d) => `${d} ${netWorthAt(input, d).point.totalInr.toFixed(2)}`),
  };
}
async function rebuild(db: Db, order: readonly string[]): Promise<Db> {
  const text = await serialiseSetup(db);
  const again = (await testDb()).db;
  await withLedgerLock(again, () => loadSetup(again, parseSetup(text)));
  for (const f of order) await importFile(again, f);
  const status = await setupStatus(again);
  expect({ waiting: status.waiting, failed: status.failed }).toEqual({ waiting: 0, failed: [] });
  return again;
}
const orders = (files: readonly string[]) => [files, [...files].reverse()];

describe("a rebuild with an account that has closed", () => {
  for (const files of [["main"], ["main", "own"], ["main", "later"], ["own", "main", "later"]])
    it(`${files.join(", ")}: the same rows, links and net worth on every day, in either order`, async () => {
      const { db } = await testDb();
      await account(db, "Sample Bank", "Savings");
      const other = await account(db, "Other Bank", "Second");
      // the user closed it once these were in; the later statement came after
      for (const f of files.filter((x) => x !== "later")) await importFile(db, f);
      await perform(db, "account.update", { id: other.id, patch: { status: "closed", closedAt: CLOSED } });
      if (files.includes("later")) await importFile(db, "later");
      const before = await says(db);
      expect(before.links.length).toBeGreaterThanOrEqual(4);
      expect(before.rows.filter((r) => r.includes("written off"))).toHaveLength(1);
      for (const order of orders(files)) expect(await says(await rebuild(db, order))).toEqual(before);
    }, 60_000);

  it("closed first, then the statement: the write-off is worked out from what arrives under it, and reopening takes it back", async () => {
    const { db } = await testDb();
    await account(db, "Sample Bank", "Savings");
    const other = await account(db, "Other Bank", "Second");
    await perform(db, "account.update", { id: other.id, patch: { status: "closed", closedAt: CLOSED } });
    await importFile(db, "own");
    const left = async () => (await repo.allTransactions(db)).filter((t) => t.narration?.includes("written off")).map((t) => [t.tradeDate, t.amount.toFixed()]);
    expect(await left()).toEqual([["2025-05-01", "-4800"]]);
    await importFile(db, "main");
    expect(await left()).toEqual([["2025-05-01", "-10600"]]);
    // a file taken away again takes its part of it back
    const batch = (await repo.listImportBatches(db)).find((b) => b.filename === "main.csv")!;
    await perform(db, "import.delete", { batchId: batch.id });
    expect(await left()).toEqual([["2025-05-01", "-4800"]]);
    await perform(db, "account.update", { id: other.id, patch: { status: "active" } });
    expect(await left()).toEqual([]);
    // the file is taken away again by the replay
    for (const order of orders(["own", "main"])) expect(await says(await rebuild(db, order))).toEqual(await says(db));
  }, 60_000);

  it("a balance its statement prints is reached whether the account closed before or after the statement came in", async () => {
    FILES.printed = { institution: "Other Bank", lines: [["2025-01-12", "WITHDRAWAL", "200", "POS SHOP"], ["2025-05-20", "WITHDRAWAL", "100", "LAST OF IT"]], balance: ["2025-05-20", "0"] };
    const run = async (closeFirst: boolean) => {
      const { db } = await testDb();
      const other = await account(db, "Other Bank", "Second");
      await account(db, "Sample Bank", "Savings");
      const close = () => perform(db, "account.update", { id: other.id, patch: { status: "closed", closedAt: CLOSED } });
      if (closeFirst) await close();
      await importFile(db, "printed");
      await perform(db, "reconcile.adjustToStatement", { accountId: other.id });
      if (!closeFirst) await close();
      return says(db);
    };
    expect(await run(true)).toEqual(await run(false));
  }, 60_000);
});

describe("what a closed account takes", () => {
  it("money the app had placed there after the closing day goes with the closing; what the user placed stays", async () => {
    const { db } = await testDb();
    const main = await account(db, "Sample Bank", "Savings");
    const other = await account(db, "Other Bank", "Second");
    await importFile(db, "main");
    await importFile(db, "later");
    const leg = await repo.createTransaction(db, { accountId: main.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: "2025-07-01", quantity: null, price: null, amount: D(90), fees: ZERO, taxes: ZERO, currency: "INR", narration: "CHQ" });
    await perform(db, "transfer.mirror", { legId: leg.id, toAccountId: other.id });
    await perform(db, "account.update", { id: other.id, patch: { status: "closed", closedAt: CLOSED } });
    const there = (await repo.allTransactions(db)).filter((t) => t.accountId === other.id && t.tradeDate > "2025-05-01").map((t) => [t.tradeDate, t.type, t.amount.toFixed()]);
    expect(there).toEqual([["2025-07-01", "DEPOSIT", "90"], ["2025-07-02", "OPENING_BALANCE", "-10890"]]);
    expect((await repo.allTransactions(db)).find((t) => t.amount.eq(800))!.flowClass).toBeNull();
  });

  it("money dated up to its closing day, no later; none when it has no closing day", async () => {
    const { db } = await testDb();
    const main = await account(db, "Sample Bank", "Savings");
    const other = await account(db, "Other Bank", "Second");
    await repo.updateAccount(db, other.id, { status: "closed", closedAt: CLOSED });
    for (const [tradeDate, type, amount, narration] of [...FILES.main!.lines, ...FILES.later!.lines]) await repo.createTransaction(db, { accountId: main.id, instrumentId: null, type, tradeDate, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration });
    expect((await suggestMirrors(db)).map((m) => m.leg.tradeDate).sort()).toEqual(["2025-01-10", "2025-02-10", "2025-03-10", "2025-04-30"]);
    await repo.updateAccount(db, other.id, { closedAt: null });
    expect(await mirrorAll(db)).toBe(0);
  });

  it("two accounts a payment names, one closed: asked while both were open, placed in the open one after", async () => {
    const { db } = await testDb();
    const main = await account(db, "Sample Bank", "Savings");
    const one = await account(db, "Other Bank", "One");
    const two = await account(db, "Other Bank", "Two");
    await repo.updateAccount(db, one.id, { status: "closed", closedAt: CLOSED });
    for (const [tradeDate, amount] of [["2025-02-10", 700], ["2025-06-10", 800]] as const) await repo.createTransaction(db, { accountId: main.id, instrumentId: null, type: "WITHDRAWAL", tradeDate, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration: "NEFT TO OTHER BANK SELF" });
    expect((await unplacedTransfers(db)).map((u) => [u.leg.tradeDate, u.candidates.length])).toEqual([["2025-02-10", 2]]);
    expect((await suggestMirrors(db)).map((m) => [m.leg.tradeDate, m.toAccount.id])).toEqual([["2025-06-10", two.id]]);
  });
});
