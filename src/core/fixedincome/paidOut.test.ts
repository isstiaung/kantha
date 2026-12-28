// "It was paid out": a matured holding closed with the bank credit that paid it. Synthetic data only.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import { perform } from "@/core/decisions";
import { accountDelete } from "@/core/decisions/actions/accounts";
import { accountRefOf } from "@/core/decisions/refs";
import { netWorthAt } from "@/core/engine/networth";
import { D, ZERO } from "@/core/model/decimal";
import { dataHealth, loadEngineInput } from "@/core/reconcile";
import * as repo from "@/core/repo";
import { listTransferLinks, mirrorTransfer } from "@/core/transfers";
import { holdingLife, paidOutCredits, termsOf, type FixedIncomeTerms } from "./index";

const DAY = "2026-02-20";
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date(`${DAY}T12:00:00`));
});
afterAll(() => {
  vi.useRealTimers();
});

const terms: FixedIncomeTerms = { kind: "fd", principal: D(50000), rate: D("7.5"), startDate: "2025-01-10", maturityDate: "2026-01-10", compounding: "quarterly", payout: "cumulative" };

async function setup() {
  const t = await testDb();
  const bank = await repo.createAccount(t.db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
  const platform = await repo.createAccount(t.db, { name: "Deposits", institution: "Testfin", type: "fd_platform", currency: "INR", country: "IN" });
  const credit = (tradeDate: string, amount: number, narration: string) =>
    repo.createTransaction(t.db, { accountId: bank.id, instrumentId: null, type: "DEPOSIT", tradeDate, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration });
  const fd = async (accountId: string) => (await perform(t.db, "fixedIncome.create", { accountId, name: "Sample FD", terms, booking: "opening_balance", units: D(1) })).instrument;
  return { ...t, bank, platform, credit, fd };
}
const total = async (db: Db) => netWorthAt(await loadEngineInput(db), DAY).point.totalInr.toNumber();
const life = async (db: Db, id: string) => holdingLife(termsOf((await repo.getInstrument(db, id))!), (await repo.allTransactions(db)).filter((x) => x.instrumentId === id), DAY);
const matured = async (db: Db) => (await dataHealth(db, DAY)).filter((i) => i.subtype === "matured_unpaid");

describe("a matured deposit held on a platform", () => {
  it("is offered the credits near its maturity, and closed with the one chosen: counted once, no cash left on the platform", async () => {
    const { db, close, bank, platform, credit, fd } = await setup();
    const instrument = await fd(platform.id);
    const paid = await credit("2026-01-12", 53857, "NEFT TESTFIN MATURITY");
    await credit("2026-01-14", 50500, "SALARY SAMPLE");
    await credit("2026-01-14", 5000, "UPI SAMPLE");
    await credit("2026-07-14", 53857, "NEFT LATE");
    expect(await life(db, instrument.id)).toBe("matured_unpaid");
    const [issue] = await matured(db);
    expect([issue?.id, issue?.accountId, issue?.route]).toEqual([`stale_price:${instrument.id}`, platform.id, "/fixed-income"]);
    const offered = await paidOutCredits(db, instrument.id, platform.id);
    expect(offered.map((o) => o.credit.narration)).toEqual(["NEFT TESTFIN MATURITY", "SALARY SAMPLE"]);
    const twice = await total(db);

    await perform(db, "fixedIncome.paidOut", { instrumentId: instrument.id, accountId: platform.id, creditId: paid.id });
    expect(await life(db, instrument.id)).toBe("closed");
    expect(await matured(db)).toEqual([]);
    const after = await total(db);
    expect(Math.abs(twice - after - 53857)).toBeLessThan(5);
    const bankCash = 53857 + 50500 + 5000;
    expect(after).toBeCloseTo(bankCash, 2);
    // the bank's row stays as printed, linked to the money leaving the platform
    const row = (await repo.getTransaction(db, paid.id))!;
    expect([row.type, row.amount.toFixed(), row.accountId]).toEqual(["DEPOSIT", "53857", bank.id]);
    expect((await listTransferLinks(db)).map((l) => [l.out.accountId, l.in.id])).toEqual([[platform.id, paid.id]]);
    // closed once: the same decision again does nothing
    await perform(db, "fixedIncome.paidOut", { instrumentId: instrument.id, accountId: platform.id, creditId: paid.id });
    expect((await repo.allTransactions(db)).filter((x) => x.type === "MATURITY")).toHaveLength(1);
    close();
  });
});

describe("a credit the app had already read as a transfer from the platform", () => {
  it("is still offered, and its created other side gives way", async () => {
    const { db, close, platform, credit, fd } = await setup();
    const instrument = await fd(platform.id);
    const paid = await credit("2026-01-12", 53857, "NEFT TESTFIN MATURITY");
    await mirrorTransfer(db, paid.id, platform.id, { madeBy: "app" });
    expect((await paidOutCredits(db, instrument.id, platform.id)).map((o) => o.credit.id)).toEqual([paid.id]);
    await perform(db, "fixedIncome.paidOut", { instrumentId: instrument.id, accountId: platform.id, creditId: paid.id });
    expect((await repo.allTransactions(db)).filter((x) => x.accountId === platform.id).map((x) => x.type).sort()).toEqual(["MATURITY", "OPENING_BALANCE", "WITHDRAWAL"]);
    expect(await total(db)).toBeCloseTo(53857, 2);
    close();
  });

  it("one the user linked to a row of another account is not offered, and is refused", async () => {
    const { db, close, platform, credit, fd } = await setup();
    const instrument = await fd(platform.id);
    const paid = await credit("2026-01-12", 53857, "NEFT SAMPLE");
    const second = await repo.createAccount(db, { name: "Second", institution: "Other Bank", type: "bank", currency: "INR", country: "IN" });
    const out = await repo.createTransaction(db, { accountId: second.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: "2026-01-12", quantity: null, price: null, amount: D(53857), fees: ZERO, taxes: ZERO, currency: "INR", narration: "NEFT OUT" });
    await perform(db, "transfer.confirm", { fromTxnId: out.id, toTxnId: paid.id });
    expect(await paidOutCredits(db, instrument.id, platform.id)).toEqual([]);
    await expect(perform(db, "fixedIncome.paidOut", { instrumentId: instrument.id, accountId: platform.id, creditId: paid.id })).rejects.toThrow(/already linked/);
    expect(await listTransferLinks(db)).toHaveLength(1);
    close();
  });
});

describe("the account already shows its money leaving", () => {
  const twin = async (madeBy: "app" | "you" | null, outDate = "2026-01-11", outAmount = 53857) => {
    const s = await setup();
    const instrument = await s.fd(s.platform.id);
    const paid = await s.credit("2026-01-12", 53857, "NEFT SAMPLE");
    const out = await repo.createTransaction(s.db, { accountId: s.platform.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: outDate, quantity: null, price: null, amount: D(outAmount), fees: ZERO, taxes: ZERO, currency: "INR", narration: "PAYOUT" });
    if (madeBy) await perform(s.db, "transfer.confirm", { fromTxnId: out.id, toTxnId: paid.id });
    return { ...s, instrument, paid, out };
  };
  it.each([["linked by the user", "you"], ["not linked", null]] as const)("%s: that row stays, only the closing row is written", async (_, madeBy) => {
    const { db, close, platform, instrument, paid, out } = await twin(madeBy);
    expect((await paidOutCredits(db, instrument.id, platform.id)).map((o) => o.credit.id)).toEqual([paid.id]);
    await perform(db, "fixedIncome.paidOut", { instrumentId: instrument.id, accountId: platform.id, creditId: paid.id });
    const there = (await repo.allTransactions(db)).filter((x) => x.accountId === platform.id);
    expect(there.filter((x) => x.type === "WITHDRAWAL").map((x) => x.id)).toEqual([out.id]);
    // the deposit ended the day its money left, not a day after
    expect(there.filter((x) => x.type === "MATURITY").map((x) => x.tradeDate)).toEqual(["2026-01-11"]);
    expect((await listTransferLinks(db)).map((l) => [l.out.id, l.in.id])).toEqual([[out.id, paid.id]]);
    expect(await total(db)).toBeCloseTo(53857, 2);
    // the credit deleted by hand: the closing row goes, the account's own row stays
    await perform(db, "txn.delete", { id: paid.id });
    expect((await repo.allTransactions(db)).map((x) => x.type).sort()).toEqual(["OPENING_BALANCE", "WITHDRAWAL"]);
    expect(await life(db, instrument.id)).toBe("matured_unpaid");
    close();
  });

  it("a withdrawal of another day or sum is not it: the payout gets its own", async () => {
    for (const [day, sum] of [["2026-01-30", 53857], ["2026-01-12", 50000]] as const) {
      const { db, close, platform, instrument, paid } = await twin(null, day, sum);
      await perform(db, "fixedIncome.paidOut", { instrumentId: instrument.id, accountId: platform.id, creditId: paid.id });
      expect((await repo.allTransactions(db)).filter((x) => x.accountId === platform.id && x.type === "WITHDRAWAL")).toHaveLength(2);
      close();
    }
  });

  it("one credit closes one deposit: it is not offered for a second, and is refused", async () => {
    const { db, close, platform, instrument, paid } = await twin("you");
    await perform(db, "fixedIncome.paidOut", { instrumentId: instrument.id, accountId: platform.id, creditId: paid.id });
    const second = (await perform(db, "fixedIncome.create", { accountId: platform.id, name: "Second FD", terms, booking: "opening_balance", units: D(1) })).instrument;
    expect(await paidOutCredits(db, second.id, platform.id)).toEqual([]);
    await expect(perform(db, "fixedIncome.paidOut", { instrumentId: second.id, accountId: platform.id, creditId: paid.id })).rejects.toThrow(/already closed something else/);
    close();
  });
});

describe("a matured deposit held in the bank account that was credited", () => {
  it("the credit becomes its closing row: no row is added", async () => {
    const { db, close, bank, credit, fd } = await setup();
    const instrument = await fd(bank.id);
    const paid = await credit("2026-01-10", 53857, "FD PROCEEDS");
    const rows = (await repo.allTransactions(db)).length;
    await perform(db, "fixedIncome.paidOut", { instrumentId: instrument.id, accountId: bank.id, creditId: paid.id });
    expect((await repo.allTransactions(db)).length).toBe(rows);
    expect((await repo.getTransaction(db, paid.id))!).toMatchObject({ type: "MATURITY", instrumentId: instrument.id });
    expect(await life(db, instrument.id)).toBe("closed");
    expect(await total(db)).toBeCloseTo(53857, 2);
    close();
  });

  it("a credit already used, or a holding already closed, is refused in words", async () => {
    const { db, close, bank, platform, credit, fd } = await setup();
    const instrument = await fd(platform.id);
    const paid = await credit("2026-01-10", 53857, "FD PROCEEDS");
    const other = await credit("2026-01-11", 53857, "ANOTHER");
    await perform(db, "fixedIncome.paidOut", { instrumentId: instrument.id, accountId: platform.id, creditId: paid.id });
    await expect(perform(db, "fixedIncome.paidOut", { instrumentId: instrument.id, accountId: platform.id, creditId: other.id })).rejects.toThrow(/nothing of it is held/);
    const second = await perform(db, "fixedIncome.create", { accountId: bank.id, name: "Second FD", terms, booking: "opening_balance", units: D(1) });
    await expect(perform(db, "fixedIncome.paidOut", { instrumentId: second.instrument.id, accountId: bank.id, creditId: paid.id })).rejects.toThrow(/already closed something else/);
    close();
  });
});

describe("deleting the account of the credit", () => {
  it("what was booked from its rows elsewhere goes with it: the deposit is open again, as when the row or its import goes", async () => {
    const { db, close, bank, platform, credit, fd } = await setup();
    const instrument = await fd(platform.id);
    const paid = await credit("2026-01-12", 53857, "NEFT SAMPLE");
    const sent = await repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: "2026-01-20", quantity: null, price: null, amount: D(700), fees: ZERO, taxes: ZERO, currency: "INR", narration: "CHQ" });
    await perform(db, "transfer.mirror", { legId: sent.id, toAccountId: platform.id });
    await perform(db, "fixedIncome.paidOut", { instrumentId: instrument.id, accountId: platform.id, creditId: paid.id });
    await perform(db, "account.delete", { id: bank.id });
    expect((await repo.allTransactions(db)).map((x) => x.type)).toEqual(["OPENING_BALANCE"]);
    expect(await life(db, instrument.id)).toBe("matured_unpaid");
    expect(Math.abs((await total(db)) - 53857)).toBeLessThan(5);
    close();
  });

  it("a decision from before it did replays as it was made: the other side stays", async () => {
    const { db, close, bank, platform } = await setup();
    const sent = await repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: "2026-01-20", quantity: null, price: null, amount: D(700), fees: ZERO, taxes: ZERO, currency: "INR", narration: "CHQ" });
    await mirrorTransfer(db, sent.id, platform.id, { madeBy: "you" });
    await accountDelete.apply(db, { account: await accountRefOf(db, bank.id) }, { recordedAt: `${DAY}T00:00:00.000Z`, today: DAY, replay: true });
    expect((await repo.allTransactions(db)).map((x) => [x.accountId, x.type])).toEqual([[platform.id, "DEPOSIT"]]);
    close();
  });
});
