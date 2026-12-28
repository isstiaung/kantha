// Review of fund events on the engine side: the rows the fund-event planner writes, fed through the position book, realised
// P&L, flows and returns. Synthetic accounts, funds and figures only; every expected figure is worked out by hand in the
// comments.
import { describe, expect, it } from "vitest";
import type { Instrument, Transaction } from "@/core/db/schema";
import type { EngineInput } from "@/core/engine/valuation";
import { buildPositionBook, cashKey, instrumentKey } from "@/core/engine/positions";
import { buy, byId, mkAccount, mkInstrument, mkPrice, mkTxn } from "@/core/engine/testutil";
import { buildAnalytics } from "@/core/analytics/context";
import { extractFlows } from "@/core/analytics/flows";
import { realisedPnl } from "@/core/analytics/realised";
import { scopeReturns } from "@/core/analytics/returns";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import type { Price } from "@/core/db/schema";
import { asTransaction, planFundEvents, type PlannedEvent } from "./plan";
import type { FundEvent } from "./types";

const FOLIO = mkAccount({ id: "rv-fe-folio", type: "mf_folio_set", name: "Folios", institution: "Sample Registrar" });
const BANK = mkAccount({ id: "rv-fe-bank", type: "bank", name: "Savings", institution: "Sample Bank" });
const FUND = mkInstrument({ id: "rv-fe-fund", kind: "mf", name: "Acme Credit Risk Fund", assetClass: "debt" });
const SIDE = mkInstrument({ id: "rv-fe-side", kind: "mf", name: "Acme Credit Risk Fund Segregated Portfolio 1", assetClass: "debt", liquidity: "illiquid" });
const TARGET = mkInstrument({ id: "rv-fe-target", kind: "mf", name: "Acme Dynamic Bond Fund", assetClass: "debt" });
const INSTRUMENTS: Instrument[] = [FUND, SIDE, TARGET];

let evSeq = 0;
function ev<K extends FundEvent["kind"]>(kind: K, date: string, params: Extract<FundEvent, { kind: K }>["params"], instrumentId = FUND.id): FundEvent {
  evSeq++;
  return { id: `rv-ev-${evSeq}`, kind, instrumentId, accountId: FOLIO.id, date, note: null, params, createdAt: `2026-10-29T00:00:0${evSeq % 10}.000Z`, updatedAt: "2026-10-29T00:00:00.000Z" } as FundEvent;
}
const untracked = { kind: "untracked" } as const;
const extinguish = (date: string, units: string, amount: string, final = false, instrumentId = FUND.id) =>
  ev("payout_extinguish", date, { units, amount, final, paidBy: ["ACME"], paidTo: untracked }, instrumentId);
const keep = (date: string, amount: string, treatment: "income" | "return_of_capital") => ev("payout_keep", date, { amount, treatment, incomeType: "DIVIDEND", paidBy: ["ACME"], paidTo: untracked });

/** A purchase paid by money arriving in the folio that day (so the folio's cash nets to zero). */
const bought = (date: string, units: string, amount: string, extra: Partial<Transaction> = {}): Transaction[] => [
  mkTxn({ accountId: FOLIO.id, type: "DEPOSIT", tradeDate: date, amount }),
  buy(FOLIO.id, FUND.id, date, units, D(amount).div(units), { amount: D(amount), ...extra }),
];

/** The planner's rows joined to the ledger, as applyFundEvents would store them (new rows sort after the day's rows). */
function run(ledger: Transaction[], events: FundEvent[]): { all: Transaction[]; planned: PlannedEvent[] } {
  const planned = planFundEvents({ events, ledger, instruments: byId(INSTRUMENTS), accountLabel: () => "Sample Bank · Savings", links: [], creditsInUse: new Map() });
  return { all: [...ledger, ...planned.flatMap((p) => p.rows.map((w) => asTransaction(p.event.id, w)))], planned };
}
const input = (transactions: Transaction[], prices: Price[] = []): EngineInput => ({ accounts: [FOLIO, BANK], instruments: INSTRUMENTS, transactions, prices, fxRates: [], valuations: [] });
const posOf = (all: Transaction[], instrumentId: string) => buildPositionBook(all).get(instrumentKey(FOLIO.id, instrumentId));
const cashOf = (all: Transaction[]) => buildPositionBook(all).get(cashKey(FOLIO.id, "INR"))?.quantity ?? ZERO;
const lots = (all: Transaction[], instrumentId: string) => (posOf(all, instrumentId)?.lots ?? []).map((l) => [l.date, l.quantity.toFixed(), l.costNative.toFixed(2)]);
const f2 = (d: Dec | null | undefined) => d?.toFixed(2) ?? null;

describe("a wind-up in tranches over two years: FIFO across lots, holding period from the purchase", () => {
  // Debt fund: long-term after 36 months.
  //   L1 2015-04-01 100 u for 1,000   L2 2016-07-01 100 u for 1,500   L3 2017-03-01 50 u for 900
  // T1 2018-05-15 120 u for 1,800: L1 (LT, 36 m ended 2018-04-01) 100 u cost 1,000 + L2 20 u cost 300 (ST)
  //    gain 500; LT part = 1,800 × 100/120 − 1,000 = 500; ST = 0
  // T2 2019-01-15 80 u for 1,300: L2 80 u cost 1,200 (ST, 36 m end 2019-07-01) → gain 100 ST
  // T3 2020-04-10 final for 1,000: L3 50 u cost 900 (LT, 36 m ended 2020-03-01) → gain 100 LT
  const ledger = [...bought("2015-04-01", "100", "1000"), ...bought("2016-07-01", "100", "1500"), ...bought("2017-03-01", "50", "900")];
  const events = [extinguish("2018-05-15", "120", "1800"), extinguish("2019-01-15", "80", "1300"), extinguish("2020-04-10", "50", "1000", true)];

  it("realises each tranche against the right lots with the right bucket; book and report agree; no cash is left", () => {
    const { all } = run(ledger, events);
    const a = buildAnalytics(input(all));
    const sales = realisedPnl(a).sales;
    expect(sales.map((s) => [s.date, s.quantity.toFixed(), f2(s.costNative), f2(s.gainInr), f2(s.longTermInr), f2(s.shortTermInr)])).toEqual([
      ["2018-05-15", "120", "1300.00", "500.00", "500.00", "0.00"],
      ["2019-01-15", "80", "1200.00", "100.00", "0.00", "100.00"],
      ["2020-04-10", "50", "900.00", "100.00", "100.00", "0.00"],
    ]);
    expect(f2(posOf(all, FUND.id)!.realizedNative)).toBe("700.00");
    expect(posOf(all, FUND.id)!.quantity.toFixed()).toBe("0");
    expect(f2(cashOf(all))).toBe("0.00");
  });
});

describe("a return of capital", () => {
  it("lowers every lot's cost pro rata; a later payout realises against the lowered cost; book and report agree", () => {
    // L1 2014 100 u 1,000; L2 2016 100 u 2,000; RoC 300 on 2017-03-06: f = 300/3,000 = 0.1 → 900 and 1,800
    // final 2018-03-05 for 3,500: gain 3,500 − 2,700 = 800; no sale line for the RoC
    const ledger = [...bought("2014-02-12", "100", "1000"), ...bought("2016-02-12", "100", "2000")];
    const { all } = run(ledger, [keep("2017-03-06", "300", "return_of_capital"), extinguish("2018-03-05", "0", "3500", true)]);
    const r = realisedPnl(buildAnalytics(input(all)));
    expect(r.sales.map((s) => [s.date, f2(s.costNative), f2(s.gainInr)])).toEqual([["2018-03-05", "2700.00", "800.00"]]);
    expect(f2(posOf(all, FUND.id)!.realizedNative)).toBe("800.00");
    expect(f2(cashOf(all))).toBe("0.00");
  });

  it("at or above the remaining cost: the cost goes to nil and only the excess is income", () => {
    // 100 u bought for 1,000; a return of capital of 1,200 marked as such. The capital returned is 1,000 (cost floored at
    // 0); 200 is beyond it. Later the last units go for 50: gain 50 on a nil cost.
    // Expected: income 200 (or a 200 gain), cost 0, the final payout a 50 gain. Lifetime total 250 either way, but the
    // year of the RoC books 200 and the final year 50.
    const ledger = bought("2016-10-18", "100", "1000");
    const { all, planned } = run(ledger, [keep("2018-06-19", "1200", "return_of_capital"), extinguish("2020-08-04", "0", "50", true)]);
    const income = all.filter((t) => t.type === "DIVIDEND" || t.type === "INTEREST").reduce((s, t) => s.plus(t.amount), ZERO);
    const r = realisedPnl(buildAnalytics(input(all)));
    expect(planned[0]!.facts.bookedAs).toBe("income");
    expect({ income: f2(income), finalGain: f2(r.sales.at(-1)!.gainInr) }).toEqual({ income: "200.00", finalGain: "50.00" });
  });

  it("exactly the remaining cost: the cost goes to nil and no income is booked", () => {
    const ledger = bought("2016-10-18", "100", "1000");
    const { all } = run(ledger, [keep("2018-06-19", "1000", "return_of_capital")]);
    const income = all.filter((t) => t.type === "DIVIDEND" || t.type === "INTEREST").reduce((s, t) => s.plus(t.amount), ZERO);
    expect({ income: f2(income), cost: f2(posOf(all, FUND.id)!.costNative) }).toEqual({ income: "0.00", cost: "0.00" });
  });

  it("a purchase on the day, imported after the event was recorded, still has the whole return of capital taken off the cost", () => {
    // L1 2016 100 u 1,000; BUY 100 u 1,000 on the RoC day; RoC 500: f = 500/2,000 = 0.25 → cost 2,000 − 500 = 1,500.
    // The stored CORP_ACTION was written before the BUY was imported (createdAt earlier), so it sorts before the BUY in the
    // same type rank and trims only L1: 1,000 × 0.25 = 250 leaves, 250 of returned capital is never taken off the cost.
    const roc = keep("2018-06-19", "500", "return_of_capital");
    const before = bought("2016-10-18", "100", "1000");
    const sameDay = bought("2018-06-19", "100", "1000", { createdAt: "2026-10-30T00:00:00.000Z" });
    // first run: the event is recorded with only L1 in the ledger; its rows are stored at that time
    const first = planFundEvents({ events: [roc], ledger: before, instruments: byId(INSTRUMENTS), accountLabel: () => "", links: [], creditsInUse: new Map() });
    const stored = first[0]!.rows.map((w) => ({ ...asTransaction(roc.id, w), id: `stored-${w.role}`, createdAt: "2026-10-29T12:00:00.000Z" }));
    // the same-day purchase is imported; the next run rewrites the rows in place (same ids and createdAt)
    const again = planFundEvents({ events: [roc], ledger: [...before, ...sameDay, ...stored], instruments: byId(INSTRUMENTS), accountLabel: () => "", links: [], creditsInUse: new Map() });
    const storedBy = new Map(stored.map((t) => [(t.raw as { fundEventRole: string }).fundEventRole, t]));
    const all = [...before, ...sameDay, ...again[0]!.rows.map((w) => asTransaction(roc.id, w, storedBy.get(w.role)))];
    expect(again[0]!.facts.costFraction!.toFixed()).toBe("0.25");
    expect(f2(posOf(all, FUND.id)!.costNative)).toBe("1500.00");
  });
});

describe("a side-pocket allotment", () => {
  const sp = (date: string, navSide: string, navTotal: string, units: string | null = null) => ev("side_pocket", date, { sideInstrumentId: SIDE.id, units, navSide, navTotal });

  it("conserves each lot's cost between the main fund and the side pocket and keeps the purchase dates; a later side payout is long-term", () => {
    // L1 2019-08-13 100 u 1,000; L2 2020-01-14 50 u 650; f = 2/16 = 0.125
    // side: L1 100 u 125.00, L2 50 u 81.25; main: 875.00, 568.75 → 875 + 125 = 1,000; 568.75 + 81.25 = 650
    // side paid 2023-03-07 (> 36 m from both): final 150 u for 400 → gain 400 − 206.25 = 193.75, all LT
    const ledger = [...bought("2019-08-13", "100", "1000"), ...bought("2020-01-14", "50", "650")];
    const { all } = run(ledger, [sp("2020-09-15", "2", "16"), extinguish("2023-03-07", "0", "400", true, SIDE.id)]);
    expect(lots(all, FUND.id)).toEqual([["2019-08-13", "100", "875.00"], ["2020-01-14", "50", "568.75"]]);
    const r = realisedPnl(buildAnalytics(input(all)));
    const side = r.sales.find((s) => s.instrumentId === SIDE.id)!;
    expect([f2(side.costNative), f2(side.gainInr), f2(side.longTermInr), side.lots.map((l) => l.acquiredDate).join(",")]).toEqual(["206.25", "193.75", "193.75", "2019-08-13,2020-01-14"]);
    expect(f2(buildPositionBook(all).get(instrumentKey(FOLIO.id, SIDE.id))!.realizedNative)).toBe("193.75");
    expect(f2(cashOf(all))).toBe("0.00");
  });

  it("a purchase on the split day gets no side-pocket units and keeps its whole cost: the holding's cost is conserved", () => {
    // L1 2019-11-05 100 u 1,000; BUY on 2020-09-15 10 u 120 (no side units: bought at the post-segregation NAV).
    // f = 3/12 = 0.25 → side 100 u at 250; main L1 750 and the day's lot should keep 120: 750 + 120 + 250 = 1,120.
    // The CORP_ACTION sorts after the day's BUY and trims it to 90: 30 of cost (120 × 0.25) vanishes.
    const ledger = [...bought("2019-11-05", "100", "1000"), ...bought("2020-09-15", "10", "120")];
    const { all } = run(ledger, [sp("2020-09-15", "3", "12")]);
    const total = posOf(all, FUND.id)!.costNative.plus(posOf(all, SIDE.id)!.costNative);
    expect({ total: f2(total), dayLot: lots(all, FUND.id)[1] }).toEqual({ total: "1120.00", dayLot: ["2020-09-15", "10", "120.00"] });
  });

  it("valued at nothing: no cost moves, side units at nil, no cash, no flow", () => {
    const ledger = bought("2019-11-05", "100", "1000");
    const { all } = run(ledger, [sp("2020-09-15", "0", "10.5")]);
    expect(all.filter((t) => t.type === "CORP_ACTION")).toHaveLength(0);
    expect([f2(posOf(all, FUND.id)!.costNative), f2(posOf(all, SIDE.id)!.costNative), posOf(all, SIDE.id)!.quantity.toFixed()]).toEqual(["1000.00", "0.00", "100"]);
    expect(f2(cashOf(all))).toBe("0.00");
    expect(extractFlows(buildAnalytics(input(all)), { kind: "portfolio" }, "2019-12-31", "2020-12-31").flows).toHaveLength(0);
  });

  it("a count of units other than one per unit: every allotment row carries units, so no cost turns into cash", () => {
    // 1,000 u and a 0.001 u reinvestment the month after; 500.000 side units allotted in all. Lot 1's share is
    // 500 × 1,000/1,000.001 = 499.9995000005 → 500.000; the last lot takes 500 − 500 = 0 units with a cost of
    // 0.01 × f. A DEPOSIT with no units is a cash deposit: the folio's cash goes up and it is an external flow.
    const ledger = [...bought("2019-11-05", "1000", "10000"), ...bought("2019-12-10", "0.001", "0.01")];
    const { all } = run(ledger, [sp("2020-09-15", "5", "10", "500")]);
    // actual: the last row is DEPOSIT 0 units for 0.005 → folio cash +0.005 and a portfolio DEPOSIT flow of 0.005
    const zeroUnitRows = all.filter((t) => t.type === "DEPOSIT" && t.instrumentId === SIDE.id && (t.quantity === null || !t.quantity.gt(0))).length;
    const flows = extractFlows(buildAnalytics(input(all)), { kind: "portfolio" }, "2019-12-31", "2020-12-31").flows;
    expect({ zeroUnitRows, cash: cashOf(all).toFixed(), flows: flows.length }).toEqual({ zeroUnitRows: 0, cash: "0", flows: 0 });
  });
});

describe("a scheme merger", () => {
  const merge = (date: string, ratio: string) => ev("merger", date, { toInstrumentId: TARGET.id, ratio });

  it("carries each lot's cost and date at the ratio; the old fund goes to zero; nothing realised; a later sale realises on the old cost", () => {
    // L1 2016-06-14 100.001 u 1,000; L2 2017-02-21 33.333 u 500; ratio 0.7531
    // new: 75.3107531 u (cost 1,000, 2016-06-14), 25.1030823 u (cost 500, 2017-02-21)
    // sale of all 100.4138354 u on 2020-03-03 for 2,000: gain 500, all LT (> 36 m from both)
    const ledger = [...bought("2016-06-14", "100.001", "1000"), ...bought("2017-02-21", "33.333", "500")];
    const { all } = run(ledger, [merge("2018-10-09", "0.7531")]);
    expect(posOf(all, FUND.id)!.quantity.toFixed()).toBe("0");
    expect(lots(all, TARGET.id)).toEqual([["2016-06-14", "75.3107531", "1000.00"], ["2017-02-21", "25.1030823", "500.00"]]);
    expect(f2(posOf(all, FUND.id)!.realizedNative)).toBe("0.00");
    const withSale = [...all, mkTxn({ accountId: FOLIO.id, instrumentId: TARGET.id, type: "SELL", tradeDate: "2020-03-03", quantity: "100.4138354", amount: 2000 })];
    const r = realisedPnl(buildAnalytics(input(withSale)));
    expect(r.sales.map((s) => [f2(s.gainInr), f2(s.longTermInr), s.lots.map((l) => l.acquiredDate).join(",")])).toEqual([["500.00", "500.00", "2016-06-14,2017-02-21"]]);
    expect(f2(posOf(withSale, TARGET.id)!.realizedNative)).toBe("500.00");
  });
});

describe("returns around the events: portfolio and the fund's own scope", () => {
  const merge = (date: string, ratio: string) => ev("merger", date, { toInstrumentId: TARGET.id, ratio });
  // the old fund at NAV 10 then 11 on the merger day; the target, already held, at NAV 22 throughout; ratio 0.5 = 11/22
  const ledger = [
    ...bought("2018-01-02", "100", "1000"),
    mkTxn({ accountId: FOLIO.id, type: "DEPOSIT", tradeDate: "2018-01-02", amount: 2200 }),
    buy(FOLIO.id, TARGET.id, "2018-01-02", "100", "22"),
  ];
  const prices = [mkPrice(FUND.id, "2018-01-02", 10), mkPrice(FUND.id, "2018-10-09", 11), mkPrice(TARGET.id, "2018-01-02", 22), mkPrice(TARGET.id, "2018-12-31", 22)];

  it("portfolio: a merger is no flow and no return beyond the NAV move", () => {
    // 1,000 + 2,200 = 3,200 → 1,100 + 2,200 = 3,300 at the merger; flat after: TWR 3,300/3,200 − 1
    const { all } = run(ledger, [merge("2018-10-09", "0.5")]);
    const r = scopeReturns(buildAnalytics(input(all, prices)), { kind: "portfolio" }, "2018-01-02", "2018-12-31");
    expect(r.flows.flows).toHaveLength(0);
    expect(r.twr.cumulative!.toFixed(10)).toBe(D(3300).div(3200).minus(1).toFixed(10));
  });

  it("the old fund's own TWR is its NAV move to the merger (10 → 11: +10%), not −100%", () => {
    const { all } = run(ledger, [merge("2018-10-09", "0.5")]);
    const r = scopeReturns(buildAnalytics(input(all, prices)), { kind: "instrument", instrumentId: FUND.id }, "2018-01-02", "2018-12-31");
    expect(r.twr.cumulative?.toFixed(4) ?? null).toBe("0.1000");
  });

  it("the target fund's own TWR is its NAV move (flat: 0%), not the merged-in value as a gain", () => {
    // held 100 u × 22 = 2,200; 50 u arrive worth 1,100 with no flow → the chain reads 3,300/2,200 − 1 = +50%
    const { all } = run(ledger, [merge("2018-10-09", "0.5")]);
    const r = scopeReturns(buildAnalytics(input(all, prices)), { kind: "instrument", instrumentId: TARGET.id }, "2018-01-02", "2018-12-31");
    expect(r.twr.cumulative?.toFixed(4) ?? null).toBe("0.0000");
  });

  it("a payout extinguishing units on a day with a SIP: the fund's TWR is the NAV move; the portfolio sees the money leave", () => {
    // 100 u at 10 (2018-01-02); 2019-05-16 NAV 12: 40 u extinguished for 480, 10 u bought for 120 the same day; 2019-12-31 NAV 12
    // fund: 1,000 → 1,200 before, close 70 × 12 = 840, out 480, in 120: (840 + 480)/(1,200 + 120) = 1 → TWR 20%
    const l = [...bought("2018-01-02", "100", "1000"), ...bought("2019-05-16", "10", "120")];
    const p = [mkPrice(FUND.id, "2018-01-02", 10), mkPrice(FUND.id, "2019-05-16", 12), mkPrice(FUND.id, "2019-12-31", 12)];
    const { all } = run(l, [extinguish("2019-05-16", "40", "480")]);
    const a = buildAnalytics(input(all, p));
    expect(scopeReturns(a, { kind: "instrument", instrumentId: FUND.id }, "2018-01-01", "2019-12-31").twr.cumulative!.toFixed(10)).toBe("0.2000000000");
    expect(scopeReturns(a, { kind: "portfolio" }, "2018-01-01", "2019-12-31").twr.cumulative!.toFixed(10)).toBe("0.2000000000");
    expect(extractFlows(a, { kind: "portfolio" }, "2019-01-01", "2019-12-31").flows.map((f) => [f.type, f2(f.amountInr)]).sort()).toEqual([["DEPOSIT", "-120.00"], ["WITHDRAWAL", "480.00"]]);
  });

  it("a side pocket: the portfolio's TWR is the whole NAV's move; the main fund's own TWR should be too, not the drop to its post-split NAV", () => {
    // 100 u at 10 (2019-11-05); NAV 12 just before the split, 9 after it, the side pocket at 3 (f = 0.25), flat to year end.
    // portfolio: 1,000 → 900 + 300 = 1,200: +20%. Main fund on its own: 1,000 → 900 with no flow for the 300 carved out: −10%.
    const l = bought("2019-11-05", "100", "1000");
    const p = [mkPrice(FUND.id, "2019-11-05", 10), mkPrice(FUND.id, "2020-09-14", 12), mkPrice(FUND.id, "2020-09-15", 9), mkPrice(SIDE.id, "2020-09-15", 3), mkPrice(FUND.id, "2020-12-31", 9), mkPrice(SIDE.id, "2020-12-31", 3)];
    const { all } = run(l, [ev("side_pocket", "2020-09-15", { sideInstrumentId: SIDE.id, units: null, navSide: "3", navTotal: "12" })]);
    const a = buildAnalytics(input(all, p));
    expect(scopeReturns(a, { kind: "portfolio" }, "2019-11-05", "2020-12-31").twr.cumulative!.toFixed(10)).toBe("0.2000000000");
    expect(scopeReturns(a, { kind: "instrument", instrumentId: FUND.id }, "2019-11-05", "2020-12-31").twr.cumulative?.toFixed(4) ?? null).toBe("0.2000");
  });
});
