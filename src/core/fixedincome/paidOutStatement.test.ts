// "It was paid out" and the platform's own statement: it shows the money leaving, or the maturity as a plain deposit; it comes
// before the user's word, after it, or is deleted later. The money counts once at every step. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Db } from "@/core/db/drizzle";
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
import { listTransferLinks } from "@/core/transfers";
import { holdingLife, termsOf, type FixedIncomeTerms } from "./index";

const DAY = "2026-02-20";
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${DAY}T12:00:00`));
});
afterAll(() => void vi.useRealTimers());

const terms: FixedIncomeTerms = { kind: "fd", principal: D(50000), rate: D("7.5"), startDate: "2025-01-10", maturityDate: "2026-01-10", compounding: "quarterly", payout: "cumulative" };
type Line = [date: string, type: "DEPOSIT" | "WITHDRAWAL", amount: string, narration: string];
const BANK: Line[] = [["2026-01-12", "DEPOSIT", "53857", "NEFT SAMPLE"]];
const LEAVING: Line = ["2026-01-11", "WITHDRAWAL", "53857", "PAYOUT"];

async function importFile(db: Db, institution: string, name: string, lines: readonly Line[]) {
  const accountId = (await repo.listAccounts(db)).find((a) => a.institution === institution)!.id;
  const fresh = lines.map(([tradeDate, type, amount, narration], i) => ({ row: { tradeDate, type, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration, rowIndex: i, raw: {} }, hash: `${name}-${i}` }));
  const r = await commitImport(db, { source: "generic", accountId, currency: "INR", filename: `${name}.csv`, sha256: Buffer.from(name).toString("hex").padEnd(64, "0"), storedPath: null, params: {}, fresh, checkpoint: null } as unknown as Parameters<typeof commitImport>[1]);
  await afterImport(db, { accountId });
  await afterImportCommitted(db);
  return r.batchId;
}
async function start() {
  const { db } = await testDb();
  for (const [institution, type] of [["Sample Bank", "bank"], ["Testfin", "fd_platform"]] as const) await perform(db, "account.create", { institution, name: "One", type, currency: "INR", country: "IN" });
  const platform = (await repo.listAccounts(db)).find((a) => a.institution === "Testfin")!;
  const fd = (await perform(db, "fixedIncome.create", { accountId: platform.id, name: "Lakecorp FD", terms, booking: "opening_balance", units: D(1) })).instrument;
  const say = async () => {
    const credit = (await repo.allTransactions(db)).find((t) => t.narration === "NEFT SAMPLE")!;
    await perform(db, "fixedIncome.paidOut", { instrumentId: fd.id, accountId: platform.id, creditId: credit.id });
  };
  return { db, platform, fd, say };
}
const total = async (db: Db) => Math.round(netWorthAt(await loadEngineInput(db), DAY).point.totalInr.toNumber());
const life = async (db: Db) => {
  const fd = (await repo.listInstruments(db)).find((i) => i.name === "Lakecorp FD")!;
  return holdingLife(termsOf(fd), (await repo.allTransactions(db)).filter((x) => x.instrumentId === fd.id), DAY);
};
const there = async (db: Db) => {
  const id = (await repo.listAccounts(db)).find((a) => a.institution === "Testfin")!.id;
  return (await repo.allTransactions(db)).filter((t) => t.accountId === id && t.type !== "OPENING_BALANCE").map((t) => `${t.tradeDate} ${t.type} ${t.amount.toFixed()} ${t.importBatchId ? "statement" : "app"}`).sort();
};
const links = async (db: Db) => (await listTransferLinks(db)).map((l) => `${l.out.narration} -> ${l.in.narration}`);

describe("the platform's statement with the kept withdrawal", () => {
  it("deleted: the app's own row stands in for it, and gives way when the statement is back", async () => {
    const { db, say } = await start();
    await importFile(db, "Sample Bank", "bank", BANK);
    const batch = await importFile(db, "Testfin", "platform", [LEAVING]);
    await say();
    const whole = { rows: await there(db), links: await links(db), total: await total(db) };
    expect(whole).toEqual({ rows: ["2026-01-11 MATURITY 53857 app", "2026-01-11 WITHDRAWAL 53857 statement"], links: ["PAYOUT -> NEFT SAMPLE"], total: 53857 });
    await perform(db, "import.delete", { batchId: batch });
    expect([await life(db), await total(db)]).toEqual(["closed", 53857]);
    expect(await links(db)).toHaveLength(1);
    await importFile(db, "Testfin", "platform again", [LEAVING]);
    expect({ rows: await there(db), links: await links(db), total: await total(db) }).toEqual(whole);
  });

  it("first imported after the user's word: its row takes the place of the app's", async () => {
    const { db, say } = await start();
    await importFile(db, "Sample Bank", "bank", BANK);
    await say();
    await importFile(db, "Testfin", "platform", [LEAVING]);
    expect((await there(db)).filter((r) => r.includes("WITHDRAWAL"))).toEqual(["2026-01-11 WITHDRAWAL 53857 statement"]);
    expect(await links(db)).toEqual(["PAYOUT -> NEFT SAMPLE"]);
    expect(await total(db)).toBe(53857);
  });

  it("its row deleted by hand: the app's stands in; the closing row deleted by hand: the deposit stays open", async () => {
    const { db, say } = await start();
    await importFile(db, "Sample Bank", "bank", BANK);
    await importFile(db, "Testfin", "platform", [LEAVING]);
    await say();
    const row = async (type: string) => (await repo.allTransactions(db)).find((t) => t.type === type)!.id;
    await perform(db, "txn.delete", { id: await row("WITHDRAWAL") });
    expect(await total(db)).toBe(53857);
    await perform(db, "txn.delete", { id: await row("MATURITY") });
    expect(await life(db)).toBe("matured_unpaid");
    await afterImport(db, { accountId: (await repo.listAccounts(db))[0]!.id });
    expect([await life(db), await total(db)]).toEqual(["matured_unpaid", 53857]);
  });

  it("the link undone by hand is not made again", async () => {
    const { db, say } = await start();
    await importFile(db, "Sample Bank", "bank", BANK);
    await importFile(db, "Testfin", "platform", [LEAVING]);
    await say();
    await perform(db, "transfer.unlink", { linkId: (await listTransferLinks(db))[0]!.link.id });
    await afterImport(db, { accountId: (await repo.listAccounts(db))[0]!.id });
    expect(await links(db)).toEqual([]);
    expect(await there(db)).toEqual(["2026-01-11 MATURITY 53857 app", "2026-01-11 WITHDRAWAL 53857 statement"]);
    expect(await total(db)).toBe(53857);
  });
});

describe("the platform's statement shows the maturity as a plain deposit", () => {
  const cases: [string, Line, boolean][] = [
    ["the very sum that left, not a round one", ["2026-01-10", "DEPOSIT", "53857", "CREDIT"], true],
    ["its narration says so, principal alone", ["2026-01-10", "DEPOSIT", "50000", "FD MATURITY PRINCIPAL"], true],
    ["its narration names the deposit", ["2026-01-10", "DEPOSIT", "53900", "LAKECORP FD CREDIT"], true],
    ["it says matured, and the bank whose deposit it is, where the user has an account too", ["2026-01-10", "DEPOSIT", "53000", "SAMPLE BANK FD MATURED"], true],
    ["a near sum that says nothing", ["2026-01-10", "DEPOSIT", "53000", "CREDIT"], false],
    ["long before it matured", ["2025-11-10", "DEPOSIT", "53857", "CREDIT"], false],
    ["after its money had left", ["2026-01-20", "DEPOSIT", "53857", "FD MATURITY"], false],
    ["money put in from the bank", ["2026-01-10", "DEPOSIT", "53857", "NEFT FROM SAMPLE BANK"], false],
  ];
  it.each(cases)("%s", async (_, line, sure) => {
    for (const first of [true, false]) {
      const { db, say } = await start();
      await importFile(db, "Sample Bank", "bank", BANK);
      if (first) await importFile(db, "Testfin", "platform", [line, LEAVING]);
      await say();
      if (!first) await importFile(db, "Testfin", "platform", [line, LEAVING]);
      const rows = await there(db);
      expect(rows.filter((r) => r.includes("MATURITY"))).toEqual([sure ? `${line[0]} MATURITY ${line[2]} statement` : "2026-01-11 MATURITY 53857 app"]);
      expect(rows.filter((r) => r.includes("DEPOSIT"))).toHaveLength(sure ? 0 : 1);
      if (sure) expect(await total(db)).toBe(Number(line[2]));
      expect(await life(db)).toBe("closed");
      // the credit gone: the statement's row is what it printed again
      const credit = (await repo.allTransactions(db)).find((t) => t.narration === "NEFT SAMPLE")!;
      await perform(db, "txn.delete", { id: credit.id });
      expect(await life(db)).toBe("matured_unpaid");
      expect(await there(db)).toEqual([`${line[0]} DEPOSIT ${line[2]} statement`, "2026-01-11 WITHDRAWAL 53857 statement"].sort());
    }
  });

  it("the statement deleted: still closed and counted once; back again, and on a rebuild: the same rows", async () => {
    const { db, say } = await start();
    const lines: Line[] = [["2026-01-10", "DEPOSIT", "53857", "FD MATURED"], LEAVING];
    await importFile(db, "Sample Bank", "bank", BANK);
    const batch = await importFile(db, "Testfin", "platform", lines);
    await say();
    const whole = { rows: await there(db), links: await links(db), total: await total(db) };
    expect(whole.rows).toEqual(["2026-01-10 MATURITY 53857 statement", "2026-01-11 WITHDRAWAL 53857 statement"]);
    const text = await serialiseSetup(db);
    for (const order of [["bank", "platform"], ["platform", "bank"]]) {
      const again = (await testDb()).db;
      await withLedgerLock(again, () => loadSetup(again, parseSetup(text)));
      for (const f of order) await importFile(again, f === "bank" ? "Sample Bank" : "Testfin", f, f === "bank" ? BANK : lines);
      expect(await setupStatus(again)).toMatchObject({ waiting: 0, failed: [] });
      expect({ rows: await there(again), links: await links(again), total: await total(again) }).toEqual(whole);
    }
    await perform(db, "import.delete", { batchId: batch });
    expect([await life(db), await total(db)]).toEqual(["closed", 53857]);
    await importFile(db, "Testfin", "platform again", lines);
    expect({ rows: await there(db), links: await links(db), total: await total(db) }).toEqual(whole);
  });

  it("two deposits of one size, both printed: each takes its own row; a line that names one is not taken for the other", async () => {
    const { db, platform, fd } = await start();
    const second = (await perform(db, "fixedIncome.create", { accountId: platform.id, name: "Hillcorp FD", terms, booking: "opening_balance", units: D(1) })).instrument;
    await importFile(db, "Sample Bank", "bank", [["2026-01-12", "DEPOSIT", "53857", "NEFT ONE"], ["2026-01-12", "DEPOSIT", "53857", "NEFT TWO"]]);
    await importFile(db, "Testfin", "platform", [["2026-01-10", "DEPOSIT", "53857", "HILLCORP FD MATURED"], ["2026-01-10", "DEPOSIT", "53857", "FD MATURED"], ["2026-01-11", "WITHDRAWAL", "53857", "OUT"], ["2026-01-11", "WITHDRAWAL", "53857", "OUT"]]);
    const credit = async (narration: string) => (await repo.allTransactions(db)).find((t) => t.narration === narration)!.id;
    await perform(db, "fixedIncome.paidOut", { instrumentId: fd.id, accountId: platform.id, creditId: await credit("NEFT ONE") });
    await perform(db, "fixedIncome.paidOut", { instrumentId: second.id, accountId: platform.id, creditId: await credit("NEFT TWO") });
    const closed = (await repo.allTransactions(db)).filter((t) => t.type === "MATURITY").map((t) => [t.instrumentId === fd.id ? "Lakecorp" : "Hillcorp", t.narration]).sort();
    expect(closed).toEqual([["Hillcorp", "HILLCORP FD MATURED"], ["Lakecorp", "FD MATURED"]]);
    expect(await there(db)).toHaveLength(4);
    expect(await links(db)).toHaveLength(2);
    expect(await total(db)).toBe(107714);
  });

  it("the withdrawal entered by hand after the user's word takes the place of the app's", async () => {
    const { db, platform, say } = await start();
    await importFile(db, "Sample Bank", "bank", BANK);
    await say();
    await perform(db, "txn.create", { accountId: platform.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: "2026-01-11", quantity: null, price: null, amount: D(53857), fees: ZERO, taxes: ZERO, currency: "INR", narration: "PAYOUT" });
    expect(await links(db)).toEqual(["PAYOUT -> NEFT SAMPLE"]);
    expect(await there(db)).toHaveLength(2);
    expect(await total(db)).toBe(53857);
  });
});
