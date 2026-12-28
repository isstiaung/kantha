import { describe, it, expect } from "vitest";
import { D, ZERO } from "@/core/model/decimal";
import type { EngineInput } from "@/core/engine/valuation";
import { buildPositionBook } from "@/core/engine/positions";
import { buy, mkAccount, mkFx, mkInstrument, mkTxn, sell } from "@/core/engine/testutil";
import { buildAnalytics } from "./context";
import { longTermMonths, realisedPnl } from "./realised";

const zerodha = mkAccount({ id: "zerodha", type: "broker" });
const indmoney = mkAccount({ id: "indmoney", type: "broker", currency: "USD", country: "US" });
const hdfc = mkAccount({ id: "hdfc", type: "bank" });
const INFY = mkInstrument({ id: "INFY", assetClass: "equity" });
const DEBTMF = mkInstrument({ id: "DEBTMF", kind: "mf", assetClass: "debt" });
const AAPL = mkInstrument({ id: "AAPL", currency: "USD", assetClass: "equity", geography: "us" });

function input(partial: Partial<EngineInput>): EngineInput {
  return { transactions: [], instruments: [INFY, DEBTMF, AAPL], accounts: [zerodha, indmoney, hdfc], prices: [], fxRates: [], valuations: [], ...partial };
}

describe("realisedPnl", () => {
  it("FIFO split across lots, long/short by 12 months for equity, grouped by Indian FY", () => {
    const a = buildAnalytics(
      input({
        transactions: [
          buy("zerodha", "INFY", "2022-01-10", 10, 100),
          buy("zerodha", "INFY", "2023-06-15", 10, 120),
          sell("zerodha", "INFY", "2024-02-20", 15, 150, { fees: 10 }),
        ],
      }),
    );
    const r = realisedPnl(a);
    expect(r.sales).toHaveLength(1);
    const s = r.sales[0]!;
    expect(s.fy).toBe(2023);
    expect(s.proceedsNative.toFixed()).toBe("2240");
    expect(s.costNative.toFixed()).toBe("1600");
    expect(s.gainNative.toFixed()).toBe("640");
    expect(s.gainInr!.toFixed()).toBe("640");
    expect(s.lots.map((l) => [l.acquiredDate, l.quantity.toFixed(), l.longTerm])).toEqual([
      ["2022-01-10", "10", true],
      ["2023-06-15", "5", false],
    ]);
    // proceeds pro-rata: 10/15 × 2240 − 1000 long; 5/15 × 2240 − 600 short
    expect(s.longTermInr!.toNumber()).toBeCloseTo(2240 * (10 / 15) - 1000, 9);
    expect(s.shortTermInr!.toNumber()).toBeCloseTo(2240 * (5 / 15) - 600, 9);
    expect(s.longTermInr!.plus(s.shortTermInr!).toFixed()).toBe("640");

    expect(r.byFy).toHaveLength(1);
    expect(r.byFy[0]).toMatchObject({ fy: 2023, label: "FY 2023-24" });
    expect(r.byFy[0]!.totalInr.toFixed()).toBe("640");
    expect(r.byFy[0]!.byAssetClass.equity!.totalInr.toFixed()).toBe("640");
    expect(r.totalInr.toFixed()).toBe("640");
  });

  it("debt and other classes turn long-term after 36 months; the boundary month is still short", () => {
    expect(longTermMonths("equity")).toBe(12);
    expect(longTermMonths("debt")).toBe(36);
    expect(longTermMonths("gold")).toBe(36);
    // a gold or debt fund: 36 months until 22 Jul 2024, then 12 when listed and 24 when not
    expect([longTermMonths("gold", { kind: "etf", sold: "2024-07-22" }), longTermMonths("gold", { kind: "etf", sold: "2024-07-23" }), longTermMonths("debt", { kind: "mf", sold: "2024-07-23" })]).toEqual([36, 12, 24]);
    const a = buildAnalytics(
      input({
        transactions: [
          buy("zerodha", "DEBTMF", "2021-05-10", 100, 10),
          sell("zerodha", "DEBTMF", "2024-05-10", 50, 12), // exactly 36 months: not yet long-term
          sell("zerodha", "DEBTMF", "2024-05-11", 50, 12), // one day past: long-term
        ],
      }),
    );
    const [s1, s2] = realisedPnl(a).sales;
    expect(s1!.lots[0]!.longTerm).toBe(false);
    expect(s2!.lots[0]!.longTerm).toBe(true);
    // both in FY 2024-25
    const fy = realisedPnl(a).byFy[0]!;
    expect(fy.fy).toBe(2024);
    expect(fy.shortTermInr.toFixed()).toBe("100");
    expect(fy.longTermInr.toFixed()).toBe("100");
  });

  it("USD sale: ledger FX on the sale, lot FX from the buy; FX table fills a missing lot rate", () => {
    const a = buildAnalytics(
      input({
        transactions: [
          buy("indmoney", "AAPL", "2023-01-10", 2, 150, { currency: "USD", fxRateToInr: 82 }),
          buy("indmoney", "AAPL", "2023-02-10", 2, 160, { currency: "USD" }), // no ledger FX → table (83)
          sell("indmoney", "AAPL", "2024-06-10", 4, 200, { currency: "USD", fxRateToInr: 84 }),
        ],
        fxRates: [mkFx("USD", "INR", "2023-02-01", 83)],
      }),
    );
    const s = realisedPnl(a).sales[0]!;
    expect(s.proceedsInr!.toFixed()).toBe("67200"); // 800 × 84
    expect(s.costInr!.toFixed()).toBe("51160"); // 300×82 + 320×83
    expect(s.gainInr!.toFixed()).toBe("16040");
    expect(s.gainNative.toFixed()).toBe("180");
    // 2 lots long-term (>12m) → everything long
    expect(s.shortTermInr!.toFixed()).toBe("0");
    expect(s.longTermInr!.toFixed()).toBe("16040");
  });

  it("no FX anywhere: native gain is kept, INR totals exclude the sale and count it", () => {
    const a = buildAnalytics(
      input({
        transactions: [buy("indmoney", "AAPL", "2023-01-10", 2, 150, { currency: "USD" }), sell("indmoney", "AAPL", "2024-06-10", 2, 200, { currency: "USD" })],
      }),
    );
    const r = realisedPnl(a);
    expect(r.sales[0]!.gainNative.toFixed()).toBe("100");
    expect(r.sales[0]!.gainInr).toBeNull();
    expect(r.byFy[0]!.unconverted).toBe(1);
    expect(r.totalInr.toFixed()).toBe("0");
  });

  it("filters: holdings count wherever they are held, then account/instrument/date window", () => {
    const a = buildAnalytics(
      input({
        transactions: [
          buy("hdfc", "INFY", "2023-01-10", 1, 100),
          sell("hdfc", "INFY", "2023-02-10", 1, 110),
          buy("zerodha", "INFY", "2023-01-10", 1, 100),
          sell("zerodha", "INFY", "2023-03-10", 1, 120),
          buy("zerodha", "DEBTMF", "2023-01-10", 1, 100),
          sell("zerodha", "DEBTMF", "2024-03-10", 1, 130),
        ],
      }),
    );
    // the INFY sale inside the bank account is an investment sale too (an FD reconstructed in a bank account works the same way)
    expect(realisedPnl(a).sales).toHaveLength(3);
    expect(realisedPnl(a, { portfolioOnly: false }).sales).toHaveLength(3);
    expect(realisedPnl(a, { instrumentId: "DEBTMF" }).sales).toHaveLength(1);
    expect(realisedPnl(a, { from: "2024-01-01" }).sales).toHaveLength(1);
    expect(realisedPnl(a, { accountId: "hdfc", portfolioOnly: false }).sales).toHaveLength(1);
  });

  it("oversell carries zero cost for the uncovered part and warns", () => {
    const a = buildAnalytics(input({ transactions: [buy("zerodha", "INFY", "2023-01-10", 5, 100), sell("zerodha", "INFY", "2023-02-10", 8, 100)] }));
    const r = realisedPnl(a);
    expect(r.sales[0]!.oversold).toBe(true);
    expect(r.sales[0]!.gainInr!.toFixed()).toBe("300");
    expect(r.sales[0]!.shortTermInr!.toFixed()).toBe("300");
    expect(r.warnings[0]).toMatch(/was sold than was held/);
  });

  it("per-position realised totals agree with PositionBook across corporate actions, in-kind moves and whole-position sells", () => {
    const txns = [
      buy("zerodha", "INFY", "2022-01-10", 10, 100),
      mkTxn({ accountId: "zerodha", instrumentId: "INFY", type: "BONUS", tradeDate: "2022-06-01", quantity: 10 }), // 20 held, cost 1000
      sell("zerodha", "INFY", "2022-08-01", 5, 60), // consumes 5 of the first lot: cost 500
      mkTxn({ accountId: "zerodha", instrumentId: "INFY", type: "CORP_ACTION", tradeDate: "2022-09-01", quantity: -5 }), // reverse: 15 → 10, cost unchanged
      buy("zerodha", "INFY", "2023-01-10", 10, 80, { fees: 20, taxes: 5 }),
      mkTxn({ accountId: "zerodha", instrumentId: "INFY", type: "WITHDRAWAL", tradeDate: "2023-03-01", quantity: 4, amount: 400 }), // transfer out: no P&L
      mkTxn({ accountId: "zerodha", instrumentId: "INFY", type: "REWARD", tradeDate: "2023-04-01", quantity: 1, amount: 70 }),
      mkTxn({ accountId: "zerodha", instrumentId: "INFY", type: "SELL", tradeDate: "2024-01-15", quantity: null, price: 90, amount: 90 * 17, fees: 15 }), // whole position (17 units)
      buy("zerodha", "DEBTMF", "2023-01-10", 100, 10),
      mkTxn({ accountId: "zerodha", instrumentId: "DEBTMF", type: "MATURITY", tradeDate: "2024-01-10", quantity: 100, amount: 1150, taxes: 15 }),
      mkTxn({ accountId: "zerodha", instrumentId: "DEBTMF", type: "OPENING_BALANCE", tradeDate: "2021-01-01", quantity: 10, amount: 90 }),
      sell("zerodha", "DEBTMF", "2021-06-01", 10, 9.5),
    ];
    const a = buildAnalytics(input({ transactions: txns }));
    const report = realisedPnl(a);
    const book = buildPositionBook(txns);
    for (const pos of book.positions()) {
      if (pos.instrumentId === null) continue;
      const mine = report.sales.filter((s) => s.accountId === pos.accountId && s.instrumentId === pos.instrumentId).reduce((acc, s) => acc.plus(s.gainNative), ZERO);
      expect(mine.toFixed()).toBe(pos.realizedNative.toFixed());
    }
    expect(book.warnings).toEqual([]);
    const infy = report.sales.filter((s) => s.instrumentId === "INFY");
    expect(infy).toHaveLength(2);
    expect(infy[1]!.quantity.toFixed()).toBe("17");
    expect(infy[1]!.lots.reduce((acc, l) => acc.plus(l.quantity), ZERO).toFixed()).toBe("17");
    expect(report.byFy.map((f) => f.fy)).toEqual([2021, 2022, 2023]);
    expect(report.totalInr.toFixed()).toBe(report.sales.reduce((acc, s) => acc.plus(s.gainInr ?? D(0)), ZERO).toFixed());
  });
});
