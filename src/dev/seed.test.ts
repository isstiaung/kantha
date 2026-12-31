// The sample data ends on the day it is asked to: the online demo opens on it today, next month and years from now.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDb } from "@/core/db/testing";
import { netWorthAt } from "@/core/engine/networth";
import { addDays, daysBetween } from "@/core/model/dates";
import { loadEngineInput } from "@/core/reconcile/load";
import * as repo from "@/core/repo";
import { listTransferLinks } from "@/core/transfers";
import { seedDemo } from "./seed";

beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(() => vi.useRealTimers());

describe("the sample data", () => {
  // an ordinary day, the first and the last of a month, a new year, a leap day, a day a card payment is on its way, years on
  it.each(["2026-12-29", "2027-01-01", "2027-01-31", "2027-04-01", "2028-02-29", "2027-12-15", "2031-06-20"])("is whole and up to date on %s", async (end) => {
    vi.setSystemTime(new Date(`${end}T12:00:00`));
    const { db } = await testDb();
    await seedDemo(db, end);
    const input = await loadEngineInput(db);

    expect(input.transactions.filter((t) => t.tradeDate > end)).toEqual([]);
    expect(input.transactions.at(-1)!.tradeDate.slice(0, 7)).toBe(end.slice(0, 7));

    const worth = netWorthAt({ ...input, staleDays: 7 }, end);
    expect(worth.point.totalInr.gt(5_000_000)).toBe(true);
    expect(worth.warnings).toEqual([]);
    expect(worth.valued.filter((v) => v.stale)).toEqual([]);
    // nor on the day the last year starts, which Returns opens on
    expect(netWorthAt({ ...input, staleDays: 7 }, `${Number(end.slice(0, 4)) - 1}${end.slice(4)}`).valued.filter((v) => v.stale)).toEqual([]);

    // a price at least every 5 days from before the first transaction to the end, so no day in between counts as old
    const all = await repo.listInstruments(db);
    const aapl = all.find((i) => i.symbol === "AAPL")!;
    const days = input.prices.filter((p) => p.instrumentId === aapl.id).map((p) => p.date).sort();
    expect(days.at(-1)).toBe(end);
    expect(days.every((d, i) => i === 0 || daysBetween(days[i - 1]!, d) <= 5)).toBe(true);

    // both sides of every transfer are there: none is left as money that went nowhere
    const linked = new Set((await listTransferLinks(db)).flatMap((l) => [l.out.id, l.in.id]));
    // (a credit on a card that is no payment of its bill, such as a refund, cashback or a fee waived, is no transfer)
    const moves = input.transactions.filter((t) => /^(PAYMENT RECEIVED|CREDIT CARD PAYMENT|ZERODHA|OUTWARD)/.test(t.narration ?? ""));
    expect(moves.filter((t) => !linked.has(t.id))).toEqual([]);

    const goal = (await repo.listGoals(db))[0]!;
    expect(goal.targetDate! > addDays(end, 365)).toBe(true);
  });
});
