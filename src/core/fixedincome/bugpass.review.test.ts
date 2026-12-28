// Adversarial review: deposits. Synthetic data only.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { buildPositionBook } from "@/core/engine/positions";
import { adoptClosure, adoptDeposit, scanDepositsDetailed } from "./scan";
import { createFixedIncomeHolding } from "./book";

describe("a deposit entered by hand, then found in the bank statement (found plus entered)", () => {
  it("the bank's booking of the same deposit is not offered (or added) as a second holding", async () => {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    // the user typed the FD in from its advice: opening balance, no cash leg (the bank statement shows the money leaving)
    await createFixedIncomeHolding(db, {
      accountId: bank.id,
      name: "HDFC FD",
      booking: "opening_balance",
      terms: { kind: "fd", principal: D(100000), rate: D("7.10"), startDate: "2024-02-01", maturityDate: "2025-02-01", compounding: "quarterly", payout: "cumulative", issuer: "HDFC Bank" },
    });
    // the statement arrives with the booking debit for that FD
    await repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: "2024-02-01", quantity: null, price: null, amount: D(100000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "FD BOOKED THROUGH NET-50300011112222" });
    const txns = await repo.allTransactions(db);
    const scan = scanDepositsDetailed(txns, await repo.listInstruments(db));
    const c = scan.candidates.find((x) => x.reference === "50300011112222")!;
    // nothing ties the candidate to the holding already there (same account, start, principal)
    if (!c.known) await adoptDeposit(db, c, { asOf: "2024-06-30" });
    const fds = buildPositionBook(await repo.allTransactions(db), "2024-06-30").positions().filter((p) => p.instrumentId !== null && p.accountId === bank.id && p.quantity.gt(0));
    expect(fds).toHaveLength(1);
    close();
  });
});

describe("renewal chaining of an open deposit to a later closure under another number", () => {
  it("an older deposit's maturity six weeks after a new booking is not that new deposit 'renewed' (it would need ~60% a year)", () => {
    const row = (id: string, tradeDate: string, type: "WITHDRAWAL" | "DEPOSIT", amount: string, narration: string) => ({ id, accountId: "a", instrumentId: null, type, tradeDate, tradeAt: null, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", fxRateToInr: null, narration, notes: null, groupId: null, flowClass: null, importBatchId: null, sourceRowHash: null, raw: null, createdAt: "2026-01-01T00:00:00Z" });
    const scan = scanDepositsDetailed([
      // a new one-year FD, still open when the statements end
      row("r1", "2020-02-01", "WITHDRAWAL", "100000", "FD BOOKED THROUGH NET-50300011113333"),
      // an FD booked in 2019, before the first statement, maturing
      row("r2", "2020-03-15", "DEPOSIT", "105000", "FD MATURED - 50300099990000"),
      row("r3", "2020-12-31", "WITHDRAWAL", "10", "POS 400000XXXXXX0001 SHOP"),
    ] as never);
    const open = scan.candidates.find((c) => c.reference === "50300011113333")!;
    expect(open.renewedInto).toBeUndefined();
    expect(open.closedDate).toBeNull();
  });
});

describe("a closure found later, paid in two parts, on a deposit added as one unit (adoptClosure with a part withdrawn)", () => {
  it("the part withdrawn first leaves the rest on deposit: the holding is not emptied until the last credit", async () => {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const mk = (d: string, type: "WITHDRAWAL" | "DEPOSIT", amount: string, narration: string) => repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type, tradeDate: d, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration });
    await mk("2024-01-10", "WITHDRAWAL", "100000", "FD BOOKED THROUGH NET-50300044445555");
    const [c] = scanDepositsDetailed(await repo.allTransactions(db), await repo.listInstruments(db)).candidates;
    const { instrument } = await adoptDeposit(db, c!, { asOf: "2024-03-01", ratePct: D(7), maturityDate: "2025-01-10" });
    // the next statement: 40,000 taken out early, the rest (with interest) three months later
    await mk("2024-06-01", "DEPOSIT", "40000", "IB FD PREMAT PRINCIPAL-50300044445555");
    await mk("2024-09-01", "DEPOSIT", "61500", "IB FD PREMAT PRINCIPAL-50300044445555");
    const scan = scanDepositsDetailed(await repo.allTransactions(db), await repo.listInstruments(db));
    const o = scan.orphans.find((x) => x.closes?.instrumentId === instrument.id)!;
    await adoptClosure(db, o, instrument.id);
    const held = buildPositionBook(await repo.allTransactions(db), "2024-07-15").positions().find((p) => p.instrumentId === instrument.id);
    // 60,000 of principal is still with the bank in July
    expect(held?.quantity.gt(0) ?? false).toBe(true);
    close();
  });
});

describe("a bank's masked deposit number (X, x or *)", () => {
  it("matches the full number digit for digit, whatever the mask character", async () => {
    const { referenceMatches } = await import("./terms");
    expect(referenceMatches("50300011112222", "50300XXXXX2222")).toBe(true);
    expect(referenceMatches("50300011112222", "50300xxxxx2222")).toBe(true);
    expect(referenceMatches("50300011112222", "50300*****2222")).toBe(true);
    expect(referenceMatches("50300011112222", "50300*****2223")).toBe(false);
  });
});

describe("a deposit entered by hand, then added from the bank's booking", () => {
  it("is held once, and the bank's cash is what the statement says", async () => {
    const { db, close } = await testDb();
    const bank = await repo.createAccount(db, { name: "Savings", institution: "HDFC Bank", type: "bank", currency: "INR", country: "IN" });
    const { instrument } = await createFixedIncomeHolding(db, {
      accountId: bank.id, name: "HDFC FD", booking: "opening_balance",
      terms: { kind: "fd", principal: D(100000), rate: D("7.10"), startDate: "2024-02-01", maturityDate: "2025-02-01", compounding: "quarterly", payout: "cumulative", issuer: "HDFC Bank" },
    });
    await repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "DEPOSIT", tradeDate: "2024-01-01", quantity: null, price: null, amount: D(150000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "SALARY" });
    await repo.createTransaction(db, { accountId: bank.id, instrumentId: null, type: "WITHDRAWAL", tradeDate: "2024-02-02", quantity: null, price: null, amount: D(100000), fees: ZERO, taxes: ZERO, currency: "INR", narration: "FD BOOKED THROUGH NET-50300011112222" });
    const c = scanDepositsDetailed(await repo.allTransactions(db), await repo.listInstruments(db)).candidates.find((x) => x.reference === "50300011112222")!;
    expect(c.known?.instrumentId).toBe(instrument.id);
    await adoptDeposit(db, c, { asOf: "2024-06-30" });
    const book = buildPositionBook(await repo.allTransactions(db), "2024-06-30").positions().filter((p) => p.accountId === bank.id);
    expect(book.filter((p) => p.instrumentId !== null && p.quantity.gt(0)).map((p) => p.instrumentId)).toEqual([instrument.id]);
    expect(book.find((p) => p.instrumentId === null)!.quantity.toFixed()).toBe("50000");
    close();
  });
});
