// Units moved in kind between two own accounts on one day keep their lots; values at an old exchange rate are stale.
// Synthetic data only.
import { describe, expect, it } from "vitest";
import type { EngineInput } from "./valuation";
import { buy, deposit, mkAccount, mkFx, mkInstrument, mkPrice, mkTxn, sell } from "./testutil";
import { buildPositionBook, instrumentKey } from "./positions";
import { netWorthAt } from "./networth";
import { buildAnalytics } from "@/core/analytics/context";
import { realisedPnl } from "@/core/analytics/realised";
import { extractFlows } from "@/core/analytics/flows";
import { cohortReport } from "@/core/analytics/cohort";
import { ZERO } from "@/core/model/decimal";
import { REFERENCE_KEY } from "@/core/model/reference";

const ledger = (o: Partial<EngineInput>): EngineInput => ({ accounts: [], instruments: [], transactions: [], prices: [], fxRates: [], valuations: [], ...o });
const first = mkAccount({ id: "ik-first", type: "broker" });
const second = mkAccount({ id: "ik-second", type: "broker" });
const HELD = mkInstrument({ id: "ik-held" });
const out = (date: string, qty: number | string, amount: number, accountId = first.id) => mkTxn({ accountId, instrumentId: HELD.id, type: "WITHDRAWAL", tradeDate: date, quantity: qty, amount });
const into = (date: string, qty: number | string, amount: number, accountId = second.id) => mkTxn({ accountId, instrumentId: HELD.id, type: "DEPOSIT", tradeDate: date, quantity: qty, amount });

/** Realised gain per position agrees with the position book's (realised.ts replays the same rules). */
function agrees(txns: Parameters<typeof buildPositionBook>[0]): void {
  const book = buildPositionBook(txns);
  const r = realisedPnl(buildAnalytics(ledger({ accounts: [first, second], instruments: [HELD], transactions: [...txns] })));
  for (const pos of book.positions()) {
    if (pos.instrumentId === null) continue;
    const mine = r.sales.filter((s) => s.accountId === pos.accountId && s.instrumentId === pos.instrumentId).reduce((acc, s) => acc.plus(s.gainNative), ZERO);
    expect(mine.toFixed()).toBe(pos.realizedNative.toFixed());
  }
}

describe("in-kind moves between own accounts keep their lots", () => {
  it("bought in one account and sent to the other the same day: the second account's lot is the purchase, whatever the rows' order", () => {
    const txns = [deposit(first.id, "2024-01-01", 500), buy(first.id, HELD.id, "2024-03-01", 2, 100), out("2024-03-01", 2, 260), into("2024-03-01", 2, 260)];
    for (const order of [txns, [...txns].reverse()]) {
      const lots = buildPositionBook(order).get(instrumentKey(second.id, HELD.id))!.lots;
      expect(lots.map((l) => `${l.date} ${l.quantity.toFixed()} ${l.costNative.toFixed()}`)).toEqual(["2024-03-01 2 200"]);
      expect(buildPositionBook(order).get(instrumentKey(first.id, HELD.id))!.quantity.toFixed()).toBe("0");
    }
    agrees(txns);
  });

  it("two lots move as two lots, in date order among the second account's own", () => {
    const txns = [
      buy(first.id, HELD.id, "2020-01-01", 1, 100),
      buy(first.id, HELD.id, "2021-01-01", 1, 300),
      buy(second.id, HELD.id, "2020-06-01", 1, 150),
      out("2022-01-01", "1.5", 900),
      into("2022-01-01", "1.5", 900),
    ];
    const lots = buildPositionBook(txns).get(instrumentKey(second.id, HELD.id))!.lots;
    // by hand: the 2020-01-01 lot whole (100) and half the 2021 lot (150), placed among the second account's 2020-06-01 lot
    expect(lots.map((l) => `${l.date} ${l.quantity.toFixed()} ${l.costNative.toFixed()}`)).toEqual(["2020-01-01 1 100", "2020-06-01 1 150", "2021-01-01 0.5 150"]);
    agrees([...txns, sell(second.id, HELD.id, "2023-01-01", 2, 1000)]);
  });

  it("a different quantity or a different day is not paired: the arrival keeps its own amount", () => {
    for (const arrival of [into("2024-03-01", "1.999", 260), into("2024-03-02", 2, 260)]) {
      const txns = [buy(first.id, HELD.id, "2024-01-01", 2, 100), out("2024-03-01", 2, 260), arrival];
      const lot = buildPositionBook(txns).get(instrumentKey(second.id, HELD.id))!.lots[0]!;
      expect(lot.costNative.toFixed()).toBe("260");
      expect(lot.date).toBe(arrival.tradeDate);
    }
  });

  it("an arrival already sold from the same day keeps its own amount, with a warning, in the book and in the realised report alike", () => {
    const txns = [buy(first.id, HELD.id, "2024-01-01", 2, 100), out("2024-03-01", 2, 260), into("2024-03-01", 2, 260), sell(second.id, HELD.id, "2024-03-01", 2, 140)];
    const book = buildPositionBook(txns);
    expect(book.get(instrumentKey(second.id, HELD.id))!.realizedNative.toFixed()).toBe("20");
    expect(book.warnings.some((w) => w.code === "lotsNotCarriedHere" || w.code === "lotsNotCarriedThere")).toBe(true);
    agrees(txns);
  });

  it("a carved row (a demerger's units) is not a move between accounts", () => {
    const txns = [buy(first.id, HELD.id, "2024-01-01", 2, 100), out("2024-03-01", 2, 260), mkTxn({ accountId: second.id, instrumentId: HELD.id, type: "DEPOSIT", tradeDate: "2024-03-01", quantity: 2, amount: 50, raw: { inKind: "demerger", acquiredDate: "2023-01-01" } })];
    expect(buildPositionBook(txns).get(instrumentKey(second.id, HELD.id))!.lots[0]!.costNative.toFixed()).toBe("50");
  });
});

describe("shares sent one day and booked the next, one reference on both rows", () => {
  // a demat transfer: one statement prints its reference in capitals
  const printed = (reference: string | null) => (reference === null ? null : { [REFERENCE_KEY]: reference });
  const sent = (reference: string | null, date = "2024-01-01") =>
    mkTxn({ accountId: first.id, instrumentId: HELD.id, type: "WITHDRAWAL", tradeDate: date, quantity: 2, amount: 260, raw: printed(reference) });
  const came = (reference: string | null, date = "2024-01-02") =>
    mkTxn({ accountId: second.id, instrumentId: HELD.id, type: "DEPOSIT", tradeDate: date, quantity: 2, amount: 250, raw: printed(reference) });
  const MOVE = "DP-0001234567";
  const bought = buy(first.id, HELD.id, "2023-06-01", 2, 100);
  const secondLots = (txns: Parameters<typeof buildPositionBook>[0]) =>
    buildPositionBook(txns).get(instrumentKey(second.id, HELD.id))!.lots.map((l) => `${l.date} ${l.quantity.toFixed()} ${l.costNative.toFixed()}`);

  it("the arrival a day later carries the withdrawal's lots: the 2023 purchase at 200, whatever the rows' order", () => {
    const txns = [bought, sent(MOVE), came("dp-0001234567")];
    for (const order of [txns, [...txns].reverse()]) {
      expect(secondLots(order)).toEqual(["2023-06-01 2 200"]);
      expect(buildPositionBook(order).get(instrumentKey(first.id, HELD.id))!.quantity.toFixed()).toBe("0");
      expect(buildPositionBook(order).warnings).toEqual([]);
    }
    agrees([...txns, sell(second.id, HELD.id, "2024-06-01", 2, 150)]);
  });

  it("an arrival dated the day before its withdrawal (a depository dating by completion) carries the lots too", () => {
    const txns = [bought, came(MOVE, "2024-01-01"), sent(MOVE, "2024-01-02")];
    expect(secondLots(txns)).toEqual(["2023-06-01 2 200"]);
    agrees([...txns, sell(second.id, HELD.id, "2024-06-01", 2, 150)]);
  });

  it("without a shared reference, rows on different days stay apart: the arrival keeps its own amount", () => {
    for (const [a, b] of [[null, null], [MOVE, null], [null, MOVE], [MOVE, "DP-9999999999"], ["DP-1", "dp-1"]] as const) {
      const txns = [bought, sent(a), came(b)];
      expect(secondLots(txns)).toEqual(["2024-01-02 2 250"]);
      agrees(txns);
    }
  });

  it("the returns see one move: the whole portfolio's flows net to nothing, and the cohort counts the lots once", () => {
    const input = ledger({
      accounts: [first, second],
      instruments: [HELD],
      prices: [mkPrice(HELD.id, "2024-12-31", 300)],
      transactions: [deposit(first.id, "2023-12-01", 200), buy(first.id, HELD.id, "2023-12-01", 2, 100), sent(MOVE), came(MOVE)],
    });
    const an = buildAnalytics(input);
    const moved = extractFlows(an, { kind: "portfolio" }, "2023-12-31", "2024-12-31").flows.filter((f) => f.instrumentId === HELD.id);
    expect(moved).toHaveLength(2);
    expect(moved.reduce((s, f) => s.plus(f.amountInr), ZERO).toFixed()).toBe("0");
    // bought 2 for 200 in December, carried to the second account, worth 2 x 300 at the end; nothing received
    const c = cohortReport(an, "2023-12-01", "2023-12-31", "2024-12-31");
    expect(c.total.investedInr.toFixed()).toBe("200");
    expect(c.total.receivedInr.toFixed()).toBe("0");
    expect(c.total.valueInr.toFixed()).toBe("600");
    // the same rows without the reference: the units leave the cohort at the withdrawal's 260 and the arrival is not part of it
    const apart = cohortReport(buildAnalytics({ ...input, transactions: [...input.transactions.slice(0, 2), sent(null), came(null)] }), "2023-12-01", "2023-12-31", "2024-12-31");
    expect(apart.total.receivedInr.toFixed()).toBe("260");
    expect(apart.total.valueInr.toFixed()).toBe("0");
  });
});

describe("a value converted at an exchange rate older than the staleness window", () => {
  const us = mkAccount({ id: "ik-us", type: "broker", currency: "USD", country: "US" });
  const S = mkInstrument({ id: "ik-share", currency: "USD", geography: "us" });
  const input = (fxDate: string) =>
    ledger({
      accounts: [us],
      instruments: [S],
      prices: [mkPrice(S.id, "2024-12-31", 100, "USD")],
      fxRates: [mkFx("USD", "INR", fxDate, 80)],
      transactions: [deposit(us.id, "2024-01-02", 1500, { currency: "USD", fxRateToInr: 80 }), buy(us.id, S.id, "2024-01-02", 10, 100, { currency: "USD", fxRateToInr: 80 })],
    });

  it("flags the holding and the foreign cash stale; a rate inside the window flags neither", () => {
    const old = netWorthAt(input("2024-01-02"), "2024-12-31").valued;
    expect(old.filter((v) => v.stale).map((v) => v.position.instrumentId)).toEqual(expect.arrayContaining([S.id, null]));
    const fresh = netWorthAt(input("2024-12-30"), "2024-12-31").valued;
    expect(fresh.some((v) => v.stale)).toBe(false);
    expect(fresh.find((v) => v.position.instrumentId === S.id)!.valueInr!.toFixed()).toBe("80000");
  });
});

describe("an account valued as a whole, before its first valuation", () => {
  it("is one class on every day: its contributions and its value both sit in debt", async () => {
    const { mkValuation } = await import("./testutil");
    const { scopeReturns } = await import("@/core/analytics/returns");
    const epf = mkAccount({ id: "ik-epf", type: "epf" });
    const a = buildAnalytics(
      ledger({
        accounts: [epf],
        transactions: [deposit(epf.id, "2024-01-15", 10000), deposit(epf.id, "2024-02-15", 10000), deposit(epf.id, "2024-03-15", 10000)],
        valuations: [mkValuation({ accountId: epf.id, date: "2024-03-31", value: 30200 })],
      }),
    );
    // by hand: 10,000 held on 31 Jan, 20,000 paid in after, 30,200 at the end: gain 200, in debt as in the portfolio. As built
    // before: the cash before the passbook was "cash" while its contributions were "debt": debt gained 10,200 and cash lost 10,000
    const debt = scopeReturns(a, { kind: "assetClass", assetClass: "debt" }, "2024-01-31", "2024-03-31");
    const portfolio = scopeReturns(a, { kind: "portfolio" }, "2024-01-31", "2024-03-31");
    expect([debt.startValueInr.toFixed(), debt.gainInr.toFixed()]).toEqual(["10000", "200"]);
    expect(debt.twr.cumulative!.toFixed(6)).toBe(portfolio.twr.cumulative!.toFixed(6));
    expect(scopeReturns(a, { kind: "assetClass", assetClass: "cash" }, "2024-01-31", "2024-03-31").gainInr.toFixed()).toBe("0");
  });
});
