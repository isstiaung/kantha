// Adversarial pass on what a holding is worth and when it is open or closed. Synthetic data only. A test named FINDING began as a defect, since fixed.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Db } from "@/core/db/drizzle";
import type { AccountType } from "@/core/model/enums";
import type { Transaction } from "@/core/db/schema";
import { testDb } from "@/core/db/testing";
import { loadSetup, parseSetup, perform, serialiseSetup } from "@/core/decisions";
import { netWorthAt } from "@/core/engine/networth";
import { commitImport } from "@/core/importers/commit";
import { afterImport } from "@/core/importers/afterImport";
import { withLedgerLock } from "@/core/ledgerLock";
import { D, ZERO } from "@/core/model/decimal";
import { loadEngineInput } from "@/core/reconcile";
import * as repo from "@/core/repo";
import { confirmTransfer, listTransferLinks, mirrorAll, mirrorTransfer } from "@/core/transfers";
import { holdingLife, paidOutCredits, termsOf, type FixedIncomeTerms } from "./index";

const DAY = "2026-02-20";
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${DAY}T12:00:00`));
});
afterAll(() => void vi.useRealTimers());

const terms: FixedIncomeTerms = { kind: "fd", principal: D(50000), rate: D("7.5"), startDate: "2025-01-10", maturityDate: "2026-01-10", compounding: "quarterly", payout: "cumulative" };
async function setup(type: AccountType = "fd_platform") {
  const t = await testDb();
  const account = (name: string, institution: string, ty: AccountType, currency = "INR", country = "IN") => repo.createAccount(t.db, { name, institution, type: ty, currency, country });
  const bank = await account("Savings", "Sample Bank", "bank");
  const platform = await account("Deposits", "Testfin", type);
  const row = (accountId: string, ty: Transaction["type"], tradeDate: string, amount: number, narration: string, more: object = {}) =>
    repo.createTransaction(t.db, { accountId, instrumentId: null, type: ty, tradeDate, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration, ...more });
  const fd = async (accountId: string) => (await perform(t.db, "fixedIncome.create", { accountId, name: "Sample FD", terms, booking: "opening_balance", units: D(1) })).instrument;
  return { ...t, account, bank, platform, row, fd };
}
const total = async (db: Db) => netWorthAt(await loadEngineInput(db), DAY).point.totalInr.toNumber();
const life = async (db: Db, id: string) => holdingLife(termsOf((await repo.getInstrument(db, id))!), (await repo.allTransactions(db)).filter((x) => x.instrumentId === id), DAY);
const statement = (db: Db, accountId: string, file: string, lines: [string, "DEPOSIT" | "WITHDRAWAL", string, string][]) =>
  commitImport(db, { source: "generic", accountId, currency: "INR", filename: `${file}.csv`, sha256: Buffer.from(file).toString("hex").padEnd(64, "0"), storedPath: null, params: {}, fresh: lines.map(([tradeDate, type, amount, narration], i) => ({ row: { tradeDate, type, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration, rowIndex: i, raw: {} }, hash: `${file}-${i}` })), checkpoint: null } as unknown as Parameters<typeof commitImport>[1]);

describe("It was paid out", () => {
  for (const type of ["fd_platform", "bond_platform", "broker"] as const)
    it(`control, held in a ${type}: counted once`, async () => {
      const { db, close, platform, row, bank, fd } = await setup(type);
      const i = await fd(platform.id);
      const paid = await row(bank.id, "DEPOSIT", "2026-01-12", 53857, "NEFT TESTFIN MATURITY");
      await perform(db, "fixedIncome.paidOut", { instrumentId: i.id, accountId: platform.id, creditId: paid.id });
      expect(await total(db)).toBeCloseTo(53857, 0);
      close();
    });

  for (const linked of [true, false])
    it(`FINDING: the platform's own statement already shows the money leaving${linked ? ", linked by the app" : ", not linked"}: no money is lost`, async () => {
      const { db, close, platform, bank, row, fd } = await setup("broker");
      const i = await fd(platform.id);
      const out = await row(platform.id, "WITHDRAWAL", "2026-01-12", 53857, "PAYOUT TO BANK");
      const paid = await row(bank.id, "DEPOSIT", "2026-01-12", 53857, "NEFT TESTFIN MATURITY");
      if (linked) await confirmTransfer(db, { fromTxnId: out.id, toTxnId: paid.id, madeBy: "app" });
      const before = await total(db);
      const offered = await paidOutCredits(db, i.id, platform.id);
      console.log(`own withdrawal (${linked}): offered ${offered.length}, before ${before}`);
      if (offered.length > 0) await perform(db, "fixedIncome.paidOut", { instrumentId: i.id, accountId: platform.id, creditId: paid.id });
      expect(await total(db)).toBeCloseTo(53857, 0);
      close();
    });

  it("the import that holds the credit deleted: the deposit is open again and counts once", async () => {
    const { db, close, platform, bank, fd } = await setup();
    const i = await fd(platform.id);
    const open = await total(db);
    const b = await statement(db, bank.id, "bank", [["2026-01-12", "DEPOSIT", "53857", "NEFT TESTFIN MATURITY"]]);
    const credit = (await repo.allTransactions(db)).find((x) => x.narration === "NEFT TESTFIN MATURITY")!;
    await perform(db, "fixedIncome.paidOut", { instrumentId: i.id, accountId: platform.id, creditId: credit.id });
    await perform(db, "import.delete", { batchId: b.batchId });
    expect(await life(db, i.id)).toBe("matured_unpaid");
    expect((await repo.allTransactions(db)).map((x) => x.type)).toEqual(["OPENING_BALANCE"]);
    expect(Math.abs((await total(db)) - open)).toBeLessThan(5);
    close();
  });

  it("FINDING: the credit deleted by hand: the deposit it closed is not gone with it", async () => {
    const { db, close, platform, bank, row, fd } = await setup();
    const i = await fd(platform.id);
    const paid = await row(bank.id, "DEPOSIT", "2026-01-12", 53857, "NEFT TESTFIN MATURITY");
    await perform(db, "fixedIncome.paidOut", { instrumentId: i.id, accountId: platform.id, creditId: paid.id });
    await perform(db, "txn.delete", { id: paid.id });
    expect([await life(db, i.id), Math.round(await total(db))]).toEqual(["matured_unpaid", 53857]);
    close();
  });

  it("FINDING: the link undone on Transfers, then the credit chosen again: said, and still counted once", async () => {
    const { db, close, platform, bank, row, fd } = await setup();
    const i = await fd(platform.id);
    const paid = await row(bank.id, "DEPOSIT", "2026-01-12", 53857, "NEFT TESTFIN MATURITY");
    await perform(db, "fixedIncome.paidOut", { instrumentId: i.id, accountId: platform.id, creditId: paid.id });
    await perform(db, "transfer.unlink", { linkId: (await listTransferLinks(db))[0]!.link.id });
    expect(await total(db)).toBeCloseTo(53857, 0);
    await afterImport(db, { accountId: bank.id });
    expect(await total(db)).toBeCloseTo(53857, 0);
    close();
  });
});

describe("It was paid out, on a full re-import", () => {
  for (const order of [["bank", "other"], ["other", "bank"]] as const)
    it(`statements in the order ${order.join(", ")}: the same rows and the same total`, async () => {
      const LINES = { bank: [["2026-01-12", "DEPOSIT", "53857", "NEFT TESTFIN MATURITY"], ["2026-01-15", "WITHDRAWAL", "3857", "NEFT TO OTHER BANK SELF"]], other: [["2026-01-15", "DEPOSIT", "3857", "NEFT FROM SAMPLE BANK SELF"]] } as Record<string, [string, "DEPOSIT" | "WITHDRAWAL", string, string][]>;
      const { db, close, bank, platform, account, fd } = await setup();
      const second = await account("Second", "Other Bank", "bank");
      const { afterImportCommitted } = await import("@/core/decisions/journal");
      const go = async (d: Db, ids: Record<string, string>, names: readonly string[]) => {
        for (const n of names) {
          await statement(d, ids[n]!, n, LINES[n]!);
          await afterImport(d, { accountId: ids[n]! });
          await afterImportCommitted(d);
        }
      };
      await go(db, { bank: bank.id, other: second.id }, ["bank", "other"]);
      const i = await fd(platform.id);
      const credit = (await repo.allTransactions(db)).find((x) => x.narration === "NEFT TESTFIN MATURITY")!;
      await perform(db, "fixedIncome.paidOut", { instrumentId: i.id, accountId: platform.id, creditId: credit.id });
      const says = async (d: Db) => ({ rows: (await repo.allTransactions(d)).map((x) => `${x.tradeDate} ${x.type} ${x.amount.toFixed(2)} ${x.flowClass}`).sort(), links: (await listTransferLinks(d)).length, total: (await total(d)).toFixed(2) });
      const text = await serialiseSetup(db);
      const t2 = await testDb();
      const a2 = async (name: string, institution: string, ty: AccountType) => (await repo.createAccount(t2.db, { name, institution, type: ty, currency: "INR", country: "IN" })).id;
      const ids = { bank: await a2("Savings", "Sample Bank", "bank"), other: await a2("Second", "Other Bank", "bank") };
      await a2("Deposits", "Testfin", "fd_platform");
      await withLedgerLock(t2.db, () => loadSetup(t2.db, parseSetup(text)));
      await go(t2.db, ids, order);
      expect(await says(t2.db)).toEqual(await says(db));
      expect((await says(db)).total).toBe("53857.00");
      close();
    });
});

describe("a row changed, and its created other side", () => {
  it("FINDING: the type the user gave the created side stays", async () => {
    const { db, close, bank, account, row } = await setup();
    const leg = await row(bank.id, "WITHDRAWAL", "2026-01-12", 85000, "NEFT SAMPLE");
    const second = await account("Second", "Other Bank", "bank");
    await mirrorTransfer(db, leg.id, second.id, { madeBy: "you" });
    const side = (await listTransferLinks(db))[0]!.in;
    await perform(db, "txn.update", { id: side.id, patch: { type: "INTEREST" } });
    await perform(db, "txn.update", { id: leg.id, patch: { amount: D(86000) } });
    const now = (await repo.allTransactions(db)).filter((x) => x.accountId === second.id);
    expect(now.map((x) => x.type)).toEqual(["INTEREST"]);
    close();
  });

  it("FINDING: the leg's amount corrected after the account it reached was closed: still a transfer", async () => {
    const { db, close, bank, account, row } = await setup();
    const second = await account("Second", "Other Bank", "bank");
    const leg = await row(bank.id, "WITHDRAWAL", "2025-03-03", 5000, "NEFT TO OTHER BANK SELF");
    expect(await mirrorAll(db)).toBe(1);
    await perform(db, "account.update", { id: second.id, patch: { status: "closed", closedAt: "2025-06-30" } });
    await perform(db, "txn.update", { id: leg.id, patch: { amount: D(5100) } });
    expect((await listTransferLinks(db)).map((l) => l.in.accountId)).toEqual([second.id]);
    close();
  });

  it("an amount the user corrected on the created side, then the leg corrected to match it: the two agree", async () => {
    const { db, close, bank, account, row } = await setup();
    const second = await account("Second", "Other Bank", "bank");
    const leg = await row(bank.id, "WITHDRAWAL", "2026-01-12", 5000, "NEFT OTHER BANK");
    await mirrorTransfer(db, leg.id, second.id, { madeBy: "you" });
    await perform(db, "txn.update", { id: (await listTransferLinks(db))[0]!.in.id, patch: { amount: D(5500) } });
    await perform(db, "txn.update", { id: leg.id, patch: { amount: D(5500) } });
    expect((await repo.allTransactions(db)).map((x) => x.amount.toFixed())).toEqual(["5500", "5500"]);
    close();
  });
});

describe("an account made with a closing date that has passed", () => {
  it("FINDING: an old decision that made it replays as it was made: money sent there while it was open is still a transfer", async () => {
    const { db } = await testDb();
    // as the build before wrote it: Active, with a date that has passed
    await perform(db, "account.create", { name: "Wallet", institution: "Closed Bank", type: "bank", currency: "INR", country: "IN", status: "active", closedAt: "2025-06-30" } as Parameters<typeof repo.createAccount>[1]);
    // (`perform` writes today's decision, which says Closed: put back what that build's own said)
    const today = await serialiseSetup(db);
    const text = today.replace('"status": "closed"', '"status": "active"');
    expect(text).not.toBe(today);
    const again = await testDb();
    await withLedgerLock(again.db, () => loadSetup(again.db, parseSetup(text)));
    const bank = await repo.createAccount(again.db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
    await repo.createTransaction(again.db, { accountId: bank.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: "2025-03-03", quantity: null, price: null, amount: D(5000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "NEFT TO CLOSED BANK SELF" });
    expect(await mirrorAll(again.db)).toBe(1);
  });

  it("reopened: the write-off goes and the balance is back, also when the app opens again", async () => {
    const { db } = await testDb();
    const a = await repo.createAccount(db, { name: "Wallet", institution: "Closed Bank", type: "bank", currency: "INR", country: "IN" });
    await repo.createTransaction(db, { accountId: a.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2025-03-03", quantity: null, price: null, amount: D(5000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "X" });
    await perform(db, "account.update", { id: a.id, patch: { status: "closed", closedAt: "2025-06-30" } });
    expect(await total(db)).toBe(0);
    await perform(db, "account.update", { id: a.id, patch: { status: "active" } });
    const { runMaintenance } = await import("@/core/maintenance");
    await runMaintenance(db);
    expect([await total(db), (await repo.getAccount(db, a.id))!.closedAt]).toEqual([5000, null]);
  });
});
