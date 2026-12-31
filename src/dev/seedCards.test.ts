// The sample data shows Cards every state a card can be in, and the worst-case data reads without a fault.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cashFlow } from "@/core/cashflow";
import { cardOver, moneyLines, readCards, type CardRead } from "@/core/cards";
import { allTransferLinks } from "@/core/credits";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import { D } from "@/core/model/decimal";
import { loadEngineInput } from "@/core/reconcile/load";
import * as repo from "@/core/repo";
import { spending, spendTotal, type Spending } from "@/core/spending";
import { seedDemo } from "./seed";
import { seedWorst } from "./worst";

beforeEach(() => vi.useFakeTimers({ toFake: ["Date"] }));
afterEach(() => vi.useRealTimers());

const ALL = ["2000-01-01", "2099-12-31"] as const;

async function cardsOf(db: Db) {
  const input = await loadEngineInput(db);
  const links = await allTransferLinks(db);
  const flow = cashFlow({ accounts: input.accounts, transactions: input.transactions, links, marks: {}, rate: () => null });
  const spent = spending({ accounts: input.accounts, transactions: input.transactions, links, entries: flow.entries, marks: {} });
  const cards = readCards({ accounts: input.accounts, batches: await repo.listImportBatches(db), transactions: input.transactions, spent });
  return { cards, spent };
}

/** Every card's lines add up to what Spending counts on its account. */
function tiesToSpending(cards: readonly CardRead[], spent: Spending) {
  for (const card of cards) {
    const ofCard = spent.items.filter((i) => i.accountId === card.account.id);
    const view = cardOver(card, ...ALL);
    expect([card.account.name, moneyLines(view.money).reduce((s, l) => s.plus(l.line.inr), D(0)).toFixed()]).toEqual([card.account.name, spendTotal(ofCard, ...ALL).toFixed()]);
  }
}

describe("the sample data's cards", () => {
  it("show every thing a statement may print, with fees, a waiver, cashback and refunds, each card's lines adding up to Spending's", async () => {
    vi.setSystemTime(new Date("2026-10-25T12:00:00"));
    const { db } = await testDb();
    await seedDemo(db);
    const { cards, spent } = await cardsOf(db);
    const by = (last4: string) => cards.find((c) => c.account.name.endsWith(last4))!;
    expect(Object.fromEntries(cards.map((c) => [c.account.name.slice(-4), c.prints]))).toEqual({ "0002": "rows", "0003": "rows", "0004": "summary", "0005": "balance", "0006": "nothing" });
    tiesToSpending(cards, spent);

    // what it earned in rupees, printed beside each purchase, and every statement adding up
    const shopping = cardOver(by("0002"), ...ALL);
    expect(shopping.points.map((p) => [p.name, p.unit, p.checked === p.agree, p.checked > 30])).toEqual([["Amazon Pay balance", "money", true, true]]);
    expect(shopping.ret.printed.gt(0) && shopping.ret.back.eq(shopping.ret.printed)).toBe(true);
    expect(shopping.earning!.programme).toEqual({ name: "Amazon Pay balance", unit: "money" });

    // points beside purchases and a bonus table: one statement differs, one prints a correction unsigned, one prints nothing
    const rewards = cardOver(by("0003"), ...ALL);
    const [points] = rewards.points;
    expect([points!.name, points!.balanceOnly, points!.statements.length - points!.printedOn, points!.checked - points!.agree, points!.bonusLinesDiffer]).toEqual(["Reward Points", false, 1, 1, 1]);
    expect(points!.bonusByLabel.map((b) => b.label)).toEqual(["Travel_5X_Bonus", "Travel_5X_Bonus Reversal", "Milestone_Marker"]);
    expect([rewards.earning!.none.count > 0, rewards.money.refunds.inr.lt(0), rewards.money.charges.membership.inr.gt(0), rewards.money.waived.inr.lt(0)]).toEqual([true, true, true, true]);

    // a summary, cashback as a credit and as a printed figure, and the fuel surcharge waived under both its wordings
    // (up to its last statement: a credit after it is on no statement yet)
    const cashback = cardOver(by("0004"), "2000-01-01", by("0004").statements.at(-1)!.date);
    expect([cashback.points[0]!.name, cashback.points[0]!.beside, cashback.earning]).toEqual(["Shop & Smile", null, null]);
    expect(cashback.given.map((g) => g.kind)).toEqual(["cashback", "fuelWaiver"]);
    expect(cashback.ret.credits.toFixed(2)).toBe(cashback.given[0]!.amount.toFixed(2));
    expect(cashback.money.waived.inr.neg().toFixed(2)).toBe(cashback.given[1]!.amount.toFixed(2));
    expect(cashback.money.waived.inr.neg().toFixed(2)).toBe(cashback.money.charges.other.inr.toFixed(2));

    // a balance only, some statements with none, a markup on a purchase abroad
    const travel = cardOver(by("0005"), ...ALL);
    expect([travel.points[0]!.balanceOnly, travel.points[0]!.earned, travel.points[0]!.printedOn < travel.points[0]!.statements.length, travel.money.charges.forex.inr.gt(0)]).toEqual([true, null, true, true]);
    expect(travel.points[0]!.statements.find((s) => s.printed)!.balanceDayPrinted).toBe(true);

    // nothing about rewards: a name that changed, and what it charged
    const charge = cardOver(by("0006"), ...ALL);
    expect([charge.points, by("0006").products.length, charge.ret.back.toFixed(), charge.money.charges.interest.inr.gt(0)]).toEqual([[], 2, "0", true]);
    // its issuer's rule is one the app ships, under both names: what it earned is worked out, over every purchase Spending counts
    expect(charge.worked.map((w) => [w.programme, w.rules.map((r) => r.names[0]), w.total.spent.toFixed(), w.total.points.gt(0)])).toEqual([["Membership Rewards", ["Gold Card", "Platinum Card"], charge.money.spent.toFixed(), true]]);
    // no other sample card is: their statements print what they earned, or their issuer has no rule here
    expect(cards.filter((c) => cardOver(c, ...ALL).worked.length > 0).map((c) => c.account.name.slice(-4))).toEqual(["0006"]);
  });

  it("the worst-case data reads too: long names, huge and tiny figures, a card that was not read and one with no statement", async () => {
    vi.setSystemTime(new Date("2026-12-28T12:00:00"));
    const { db } = await testDb();
    await seedWorst(db);
    const { cards, spent } = await cardsOf(db);
    expect(cards.map((c) => c.prints).sort()).toEqual(["notRead", "nothing", "rows", "rows"]);
    tiesToSpending(cards, spent);
    const big = cardOver(cards.find((c) => c.account.name.endsWith("0002"))!, ...ALL);
    // a one-letter programme on two statements of three; where the long one stands alone, its transactions are set against it
    expect(big.points.map((p) => [p.name!.length > 1, p.printedOn, p.statements.length, p.checked, p.agree])).toEqual([[false, 2, 3, 0, 0], [true, 3, 3, 1, 0]]);
    expect(big.points[1]!.bonusLinesDiffer).toBe(3);
    expect(big.money.waived.inr.toFixed()).toBe("-0.03");
    const refund = cardOver(cards.find((c) => c.account.name === "K")!, ...ALL);
    expect([refund.ret.printed.toFixed(), refund.ret.per100]).toEqual(["-0.01", null]);
  });
});
