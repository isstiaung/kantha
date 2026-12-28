// A sale on an Indian exchange takes the units bought on that exchange the same day first (an intraday trade, as the
// broker's Tax P&L treats it); only the rest comes FIFO from the oldest holding. The engine and the realised replay agree.
import { describe, expect, it } from "vitest";
import { buildPositionBook } from "@/core/engine/positions";
import { buy, mkAccount, mkInstrument, sell } from "@/core/engine/testutil";
import type { EngineInput } from "@/core/engine/valuation";
import { ZERO } from "@/core/model/decimal";
import { buildAnalytics } from "./context";
import { realisedPnl } from "./realised";

const NSE = { raw: { exchange: "NSE", segment: "EQ" } };
const input = (txns: EngineInput["transactions"]): EngineInput => ({ accounts: [mkAccount({ id: "z", type: "broker" })], instruments: [mkInstrument({ id: "NB", kind: "etf" })], transactions: txns, prices: [], fxRates: [], valuations: [] });

describe("an intraday trade on an Indian exchange", () => {
  it("the same day's purchase is sold first; the rest from the oldest lot", () => {
    const txns = [
      buy("z", "NB", "2021-11-15", 8, 184.3, NSE),
      buy("z", "NB", "2024-02-13", 6, 229.65, NSE),
      sell("z", "NB", "2024-02-13", 11, 229.4, NSE),
    ];
    const book = buildPositionBook(txns);
    const pos = book.positions().find((p) => p.instrumentId === "NB")!;
    // 6 bought that day and 5 of the 2021 lot sold: 3 of the 2021 lot left
    expect(pos.lots.map((l) => [l.date, l.quantity.toFixed()])).toEqual([["2021-11-15", "3"]]);
    const sales = realisedPnl(buildAnalytics(input(txns))).sales;
    expect(sales[0]!.lots.map((l) => [l.acquiredDate, l.quantity.toFixed()])).toEqual([["2024-02-13", "6"], ["2021-11-15", "5"]]);
    expect(sales.reduce((s, x) => s.plus(x.gainNative), ZERO).toFixed()).toBe(pos.realizedNative.toFixed());
  });

  it("a fund redeemed through the exchange's fund segment stays FIFO", () => {
    const MF = { raw: { exchange: "BSE", segment: "MF" } };
    const txns = [buy("z", "NB", "2021-11-15", 8, 50, MF), buy("z", "NB", "2024-02-13", 6, 60, MF), sell("z", "NB", "2024-02-13", 11, 61, MF)];
    const pos = buildPositionBook(txns).positions().find((p) => p.instrumentId === "NB")!;
    expect(pos.lots.map((l) => [l.date, l.quantity.toFixed()])).toEqual([["2024-02-13", "3"]]);
  });

  it("a sale off the exchange (a fund redemption, a bank's deposit) stays FIFO", () => {
    const txns = [buy("z", "NB", "2021-11-15", 8, 184.3), buy("z", "NB", "2024-02-13", 6, 229.65), sell("z", "NB", "2024-02-13", 11, 229.4)];
    const pos = buildPositionBook(txns).positions().find((p) => p.instrumentId === "NB")!;
    expect(pos.lots.map((l) => [l.date, l.quantity.toFixed()])).toEqual([["2024-02-13", "3"]]);
  });
});
