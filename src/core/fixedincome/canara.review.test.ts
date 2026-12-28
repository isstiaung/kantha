// A term deposit that renews by itself; the Fixed income page's value vs the engine's.
import { afterEach, describe, expect, it, vi } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Transaction } from "@/core/db/schema";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { buildPositionBook } from "@/core/engine/positions";
import { netWorthAt } from "@/core/engine/networth";
import { dataHealth } from "@/core/reconcile";
import { loadEngineInput } from "@/core/reconcile/load";
import { addMonths, maturityValue } from "./accrual";
import { createFixedIncomeHolding, holdingValueOn, rebuildAccrualPrices } from "./book";
import { adoptDeposit, scanDepositsDetailed } from "./scan";
import { termsOf, type FixedIncomeTerms } from "./terms";

type NewRow = Omit<Transaction, "id" | "createdAt">;
function row(accountId: string, tradeDate: string, type: Transaction["type"], amount: string, narration: string): NewRow {
  return { accountId, instrumentId: null, type, tradeDate, tradeAt: null, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", fxRateToInr: null, narration, notes: null, groupId: null, flowClass: null, importBatchId: null, sourceRowHash: null, raw: null };
}

describe("a term deposit that renews by itself and has no closing row", () => {
  afterEach(() => void vi.useRealTimers());
  it("added with a six-month term, it keeps earning after that term instead of freezing at the term's maturity value", async () => {
    // the deposit rolls to the renewal after today: pinned, so the term it reaches is the same whenever the test runs
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2024-09-17T06:00:00Z"));
    const { db, close } = await testDb();
    const account = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN", status: "active", openedAt: null, closedAt: null, identifiers: {}, notes: null });
    await repo.createTransaction(db, row(account.id, "2022-11-15", "DEPOSIT", "20000", "BY CASH"));
    await repo.createTransaction(db, row(account.id, "2022-12-08", "WITHDRAWAL", "14000", "TD1234567890 TD. Payin Casa Xfer.:"));
    const [c] = scanDepositsDetailed(await repo.allTransactions(db), await repo.listInstruments(db)).candidates;
    expect(c).toMatchObject({ reference: "1234567890-1", closedDate: null });

    // an open deposit without printed terms, added at 7% with a term of six months
    // as of a fixed day, so the renewal it rolls to is the same whenever the test runs
    const asOf = "2024-09-17";
    const { instrument } = await adoptDeposit(db, c!, { ratePct: D(7), maturityDate: addMonths(c!.startDate, 6), asOf });
    const cash = buildPositionBook(await repo.allTransactions(db)).positions().find((p) => p.instrumentId === null)!;
    expect(cash.quantity.toFixed()).toBe("6000"); // adoption leaves cash alone

    // the deposit is taken as auto-renewing, so its accrual runs on and nothing is stale (the fix for this finding)
    const issues = await dataHealth(db, asOf);
    expect(issues.some((i) => i.kind === "stale_price" && i.instrumentId === instrument.id)).toBe(false);
    expect(termsOf((await repo.getInstrument(db, instrument.id))!)).toMatchObject({ autoRenew: true, maturityDate: "2024-12-08" });

    const v = netWorthAt(await loadEngineInput(db), asOf).valued.find((x) => x.position.instrumentId === instrument.id)!;
    // what it would have frozen at: the maturity value of the six-month term it was added with
    const frozenAt = maturityValue({ ...termsOf(instrument)!, maturityDate: "2023-06-08", autoRenew: false });
    // without the rule: priced at its first maturity value ever after, and "Matured" on the Fixed income page
    // still accruing at the rate it was added with (≈ ₹15,840 on that day at 7% quarterly), not stuck at ₹14,494.29
    expect(v.valueInr!.minus(frozenAt).gt(100)).toBe(true);
    close();
  });
});

describe("the Fixed income page's value today vs the engine's", () => {
  it("a deposit anchored to a printed month-end shows the same value on the Fixed income page as in net worth and on the Accounts page", async () => {
    const { db, close } = await testDb();
    const account = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN", status: "active", openedAt: null, closedAt: null, identifiers: {}, notes: null });
    const terms: FixedIncomeTerms = { kind: "fd", principal: D(100000), rate: D(7), startDate: "2024-01-15", maturityDate: "2026-01-15", compounding: "quarterly", payout: "cumulative", unit: "deposit", reference: "9XXXXXXXXX0003" };
    const { instrument } = await createFixedIncomeHolding(db, { accountId: account.id, name: "Sample FD", terms, booking: "opening_balance" });
    // the bank's own month-end figure differs from textbook quarterly compounding by a few hundred rupees
    await repo.addCheckpoint(db, { accountId: account.id, date: "2024-06-30", kind: "holding", instrumentId: instrument.id, value: D("103900"), currency: "INR", source: "sample_relationship" });
    await rebuildAccrualPrices(db, instrument);

    const asOf = "2024-09-30";
    const engine = netWorthAt(await loadEngineInput(db), asOf).valued.find((x) => x.position.instrumentId === instrument.id)!.valueInr!;
    // src/features/fixedincome/hooks.ts now shows holdingValueOn, the engine's figure
    const page = (await holdingValueOn(db, (await repo.getInstrument(db, instrument.id))!, D(1), asOf))!;
    expect(page.toFixed(2)).toBe(engine.toFixed(2));
    close();
  });
});

describe("rolledMaturity", () => {
  it("rolls whole-month terms from the original date and other terms by their length in days", async () => {
    const { rolledMaturity } = await import("./terms");
    expect(rolledMaturity({ startDate: "2018-12-05", maturityDate: "2019-06-05" }, "2022-02-14")).toBe("2022-06-05");
    expect(rolledMaturity({ startDate: "2024-01-31", maturityDate: "2024-07-31" }, "2025-03-15")).toBe("2025-07-31"); // not clamped for good
    expect(rolledMaturity({ startDate: "2024-01-01", maturityDate: "2025-02-05" }, "2025-03-01")).toBe("2026-03-13"); // 401 days (2024 is a leap year)
    expect(rolledMaturity({ startDate: "2024-06-01", maturityDate: "2024-06-08" }, "2024-06-20")).toBe("2024-06-22"); // 7 days
    expect(rolledMaturity({ startDate: "2024-06-01", maturityDate: "2026-06-01" }, "2025-01-01")).toBe("2026-06-01"); // not yet due
  });
});
