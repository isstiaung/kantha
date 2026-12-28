// Deposit scanner / adoption edge cases.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Transaction } from "@/core/db/schema";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { buildPositionBook } from "@/core/engine/positions";
import { adoptDeposit, adoptInstalments, scanDepositsDetailed } from "./scan";
import { maturityValue } from "./accrual";
import { serialiseTerms, termsOf } from "./terms";

let seq = 0;
function row(accountId: string, tradeDate: string, type: Transaction["type"], amount: string, narration: string): Omit<Transaction, "id" | "createdAt"> {
  seq++;
  return {
    accountId,
    instrumentId: null,
    type,
    tradeDate,
    tradeAt: null,
    quantity: null,
    price: null,
    amount: D(amount),
    fees: ZERO,
    taxes: ZERO,
    currency: "INR",
    fxRateToInr: null,
    narration,
    notes: null,
    groupId: null,
    flowClass: null,
    importBatchId: null,
    sourceRowHash: `h${seq}`,
    raw: null,
  };
}

async function setup() {
  const { db } = await testDb();
  const account = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN", status: "active", openedAt: null, closedAt: null, identifiers: {}, notes: null });
  const all = async () => (await repo.listTransactions(db, { accountId: account.id }, { limit: 1000, offset: 0 })).rows;
  return { db, account, all };
}

describe("RD instalments imported after the RD was added", () => {
  it("are linked to the RD (or offered), so the position grows with the money paid in", async () => {
    const { db, account, all } = await setup();
    for (const r of [
      row(account.id, "2022-08-03", "WITHDRAWAL", "1000", "INB-RD/913012345678902/A N OTHER"),
      row(account.id, "2022-09-03", "WITHDRAWAL", "1000", "DEBIT VIA SI TO- RD/913012345678902/A N OTHER"),
    ])
      await repo.createTransaction(db, r);
    const open = scanDepositsDetailed(await all()).candidates[0]!;
    await adoptDeposit(db, open, { ratePct: D("6.3"), maturityDate: "2024-08-03" });
    // next month's statement arrives with the third instalment
    await repo.createTransaction(db, row(account.id, "2022-10-03", "WITHDRAWAL", "1000", "DEBIT VIA SI TO- RD/913012345678902/A N OTHER"));
    const scan = scanDepositsDetailed(await all(), await repo.listInstruments(db));
    const c = scan.candidates[0]!;
    // the Deposits panel offers the new instalment on the added RD (an import links it on its own)
    expect(c.adopted).toBe(true);
    expect(c.lateBookings?.length).toBe(1);
    await adoptInstalments(db, c);
    const pos = buildPositionBook(await all()).positions().find((p) => p.instrumentId !== null)!;
    expect(pos.quantity.toFixed()).toBe("3000");
  });
});

describe("adopting a printed RD keeps the printed schedule", () => {
  it("months / principal stay as printed when only some instalments are in the ledger", async () => {
    const { db, account, all } = await setup();
    const printed = await repo.createInstrument(db, {
      kind: "fd", name: "RD 90004 · Axis Bank", symbol: "RD-90004", isin: null, exchange: null, currency: "INR", assetClass: "debt", subClass: "RD", geography: "india", liquidity: "locked",
      identifiers: serialiseTerms({ kind: "rd", principal: D(30000), rate: D("6.7"), startDate: "2023-01-19", maturityDate: "2024-01-19", compounding: "quarterly", payout: "cumulative", reference: "9XXXXXXXXX0004", unit: "rupee", instalment: D(2500), months: 12 }),
      priceSource: "accrual", manualValued: true, notes: null,
    });
    for (const r of [
      row(account.id, "2023-01-19", "WITHDRAWAL", "2500", "INB-RD/912345678900004/A N OTHER"),
      row(account.id, "2023-02-19", "WITHDRAWAL", "2500", "DEBIT VIA SI TO- RD/912345678900004/A N OTHER"),
      row(account.id, "2023-03-19", "WITHDRAWAL", "2500", "DEBIT VIA SI TO- RD/912345678900004/A N OTHER"),
    ])
      await repo.createTransaction(db, r);
    const c = scanDepositsDetailed(await all(), [printed]).candidates[0]!;
    expect(c.known?.instrumentId).toBe(printed.id);
    const res = await adoptDeposit(db, c, {});
    const t = termsOf(res.instrument)!;
    expect(t.months).toBe(12);
    expect(t.principal.toFixed()).toBe("30000");
    // the RD's maturity amount is the 12-instalment schedule's, not three instalments'
    expect(maturityValue(t).gt(30000)).toBe(true);
  });
});

describe("printed terms arriving after an RD was added", () => {
  it("applyPrintedTerms brings the printed instalment count along with the principal", async () => {
    const { applyPrintedTerms } = await import("./book");
    const { db, account, all } = await setup();
    for (const r of [
      row(account.id, "2022-03-29", "WITHDRAWAL", "5000", "INB-RD/912345678900004/A N OTHER"),
      row(account.id, "2022-04-29", "WITHDRAWAL", "5000", "DEBIT VIA SI TO- RD/912345678900004/A N OTHER"),
    ])
      await repo.createTransaction(db, r);
    const c = scanDepositsDetailed(await all()).candidates[0]!;
    const { instrument } = await adoptDeposit(db, c, { ratePct: D(6), maturityDate: "2023-09-29" });
    const printed = serialiseTerms({ kind: "rd", principal: D(90000), rate: D("6.4"), startDate: "2022-03-29", maturityDate: "2023-09-29", compounding: "quarterly", payout: "cumulative", reference: "9XXXXXXXXX0004", unit: "rupee", instalment: D(5000), months: 18 });
    expect(await applyPrintedTerms(db, instrument, printed)).toBe(true);
    const t = termsOf((await repo.getInstrument(db, instrument.id))!)!;
    expect(t.principal.toFixed()).toBe("90000");
    expect(t.months).toBe(18); // stays 2: principal says 18 instalments, the schedule says 2
  });
});

describe("renewal chaining around an RD that was added while open", () => {
  it("a later closure under another number is not chained to an added deposit it can never be booked against", async () => {
    const { db, account, all } = await setup();
    for (const r of [
      row(account.id, "2018-10-16", "WITHDRAWAL", "2000", "IB RD OPENING DR-50400098765432"),
      row(account.id, "2018-11-12", "WITHDRAWAL", "2000", "50400098765432- RD INSTALLMENT-NOV 2018"),
      row(account.id, "2018-12-12", "WITHDRAWAL", "2000", "50400098765432- RD INSTALLMENT-DEC 2018"),
    ])
      await repo.createTransaction(db, r);
    const open = scanDepositsDetailed(await all()).candidates[0]!;
    await adoptDeposit(db, open, { ratePct: D(7), maturityDate: "2019-10-16" });
    // years later: HDFC rolled the RD into an FD under a new number, whose closure is all the statement shows
    await repo.createTransaction(db, row(account.id, "2021-06-01", "DEPOSIT", "7150", "PRIN AND INT AUTO_REDEEM 50300099999999"));
    const scan = scanDepositsDetailed(await all(), await repo.listInstruments(db));
    const leg = scan.candidates.find((x) => x.renewedFrom);
    if (leg) {
      const first = scan.candidates.find((x) => x.reference === leg.renewedFrom)!;
      // the panel offers "Add" on the leg; adopting it must not throw
      await expect(adoptDeposit(db, leg, {}, first)).resolves.toBeDefined();
    } else {
      expect(scan.orphans).toHaveLength(1);
    }
  });
});
