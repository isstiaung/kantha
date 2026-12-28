// A deposit known only by its current term: the days before the term are valued on the path from what was paid in
// to the term's principal, not at the old cost.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { rebuildAccrualPrices, updateFixedIncomeHolding } from "./book";
import { parseTerms, serialiseTerms, type FixedIncomeTerms } from "./terms";

const terms = (over: Record<string, string>): FixedIncomeTerms =>
  parseTerms({ kind: "fd", principal: "34500", rate: "6.3", startDate: "2025-05-16", maturityDate: "2026-05-16", compounding: "quarterly", payout: "cumulative", issuer: "Sample Bank", unit: "deposit", ...over })!;

async function held(first: { date: string; amount: string }, t: FixedIncomeTerms) {
  const { db, close } = await testDb();
  const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
  const instr = await repo.createInstrument(db, { kind: "fd", name: "Sample FD", symbol: "FD-1", currency: "INR", assetClass: "debt", geography: "india", identifiers: serialiseTerms(t), priceSource: "accrual", manualValued: true });
  await repo.createTransaction(db, { accountId: bank.id, instrumentId: instr.id, type: "BUY", tradeDate: first.date, quantity: D(1), price: D(first.amount), amount: D(first.amount), fees: ZERO, taxes: ZERO, currency: "INR" });
  const priceOn = async (date: string) => (await repo.pricesFor(db, instr.id)).filter((p) => p.date <= date).sort((a, b) => a.date.localeCompare(b.date)).at(-1)?.price.toFixed(2) ?? null;
  return { db, close, instr, priceOn };
}

describe("a deposit opened before the term its terms describe", () => {
  it("is valued before the term at the one rate that carries what was paid in to the term's principal", async () => {
    // 20,000 paid in on 16 May 2017; the terms are those of a later term: 34,500 from 16 May 2025
    const { db, close, instr, priceOn } = await held({ date: "2017-05-16", amount: "20000" }, terms({}));
    await rebuildAccrualPrices(db, instr, "2025-08-16");
    expect(await priceOn("2017-05-16")).toBe("20000.00");
    // 1,266 of the 2,922 days in: 20000 x (34500/20000)^(1266/2922) = 25,329.25 (worked out apart from the code)
    expect(await priceOn("2020-11-02")).toBe("25329.25");
    // the day before the term it has all but reached the principal, and the term's own series takes over without a step
    expect(await priceOn("2025-05-15")).toBe("34493.56");
    expect(await priceOn("2025-05-16")).toBe("34500.00");
    // so a year that starts before the term does not count the years' growth before it as its own: 16 Aug 2024 is worth
    // 20000 x (34500/20000)^(2649/2922) = 32,786.58, not 20,000
    expect(await priceOn("2024-08-16")).toBe("32786.58");
    close();
  });

  it("leaves alone a deposit opened on its term's first day, one whose principal is less than was paid in, and one with other rows before the term", async () => {
    const same = await held({ date: "2025-05-16", amount: "34500" }, terms({}));
    await rebuildAccrualPrices(same.db, same.instr, "2025-08-16");
    expect(await same.priceOn("2025-05-15")).toBeNull();
    same.close();

    const less = await held({ date: "2017-05-16", amount: "40000" }, terms({}));
    await rebuildAccrualPrices(less.db, less.instr, "2025-08-16");
    expect(await less.priceOn("2020-01-01")).toBeNull();
    less.close();

    const two = await held({ date: "2017-05-16", amount: "20000" }, terms({}));
    const [row] = await repo.allTransactions(two.db);
    await repo.createTransaction(two.db, { accountId: row!.accountId, instrumentId: two.instr.id, type: "INTEREST", tradeDate: "2019-05-16", quantity: null, price: null, amount: D(500), fees: ZERO, taxes: ZERO, currency: "INR" });
    await rebuildAccrualPrices(two.db, two.instr, "2025-08-16");
    expect(await two.priceOn("2020-01-01")).toBeNull();
    two.close();
  });

  it("passes through every value the bank printed before the term, geometric between them", async () => {
    const { db, close, instr, priceOn } = await held({ date: "2017-05-16", amount: "20000" }, terms({}));
    const bank = (await repo.allTransactions(db))[0]!.accountId;
    const cp = (date: string, value: number, source: string) => repo.addCheckpoint(db, { accountId: bank, date, kind: "holding", instrumentId: instr.id, value: D(value), currency: "INR", source });
    // entered in no particular order; one day with two prints that disagree is no point of the path
    await cp("2022-01-19", 27900, "s1");
    await cp("2019-08-20", 23100, "s2");
    await cp("2020-06-11", 25000, "s3");
    await cp("2020-06-11", 25400, "s4");
    await rebuildAccrualPrices(db, instr, "2025-08-16");
    expect(await priceOn("2017-05-16")).toBe("20000.00");
    expect(await priceOn("2019-08-20")).toBe("23100.00");
    expect(await priceOn("2022-01-19")).toBe("27900.00");
    expect(await priceOn("2025-05-16")).toBe("34500.00");
    // worked out apart from the code (python, 50 digits): from × (to ÷ from)^(k/n) on each stretch
    expect(await priceOn("2018-05-16")).toBe("21314.95");
    expect(await priceOn("2021-01-01")).toBe("25706.34");
    expect(await priceOn("2024-08-16")).toBe("32890.09");
    expect(await priceOn("2025-05-15")).toBe("34493.96");
    close();
  });

  it("follows the terms when they change: an earlier start date takes the path away", async () => {
    const { db, close, instr, priceOn } = await held({ date: "2017-05-16", amount: "20000" }, terms({}));
    await rebuildAccrualPrices(db, instr, "2025-08-16");
    expect(await priceOn("2020-01-01")).not.toBeNull();
    await updateFixedIncomeHolding(db, instr.id, { terms: terms({ principal: "20000", startDate: "2017-05-16", rate: "6.85" }) });
    expect(await priceOn("2017-05-16")).toBe("20000.00");
    // the terms' own series now, compounding quarterly at 6.85% from the first day
    expect(await priceOn("2018-05-16")).toBe(D(20000).times(D(1).plus(D("0.0685").div(4)).pow(4)).toFixed(2));
    close();
  });
});
