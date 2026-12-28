// Review 2 of the same-day rule: the fund tradebook prints an exchange too (BSE or NSE, segment MF). A fund's units are redeemed FIFO; a
// purchase allotted the day of a redemption is not an intraday trade. Synthetic data.
import { describe, expect, it } from "vitest";
import { buildPositionBook } from "@/core/engine/positions";
import { buy, mkAccount, mkInstrument, sell } from "@/core/engine/testutil";
import type { EngineInput } from "@/core/engine/valuation";
import { buildAnalytics } from "./context";
import { realisedPnl } from "./realised";

const MF = { raw: { exchange: "BSE", segment: "MF" } };
const input = (txns: EngineInput["transactions"]): EngineInput => ({ accounts: [mkAccount({ id: "z", type: "broker" })], instruments: [mkInstrument({ id: "F", kind: "mf" })], transactions: txns, prices: [], fxRates: [], valuations: [] });

describe("a fund redeemed the day an instalment is allotted", () => {
  it("is redeemed FIFO from the oldest units, as the fund house and the Tax P&L do", () => {
    const txns = [buy("z", "F", "2020-08-04", 100, 10, MF), buy("z", "F", "2024-03-07", 50, 20, MF), sell("z", "F", "2024-03-07", 50, 20, MF)];
    const pos = buildPositionBook(txns).positions().find((p) => p.instrumentId === "F")!;
    expect(pos.lots.map((l) => [l.date, l.quantity.toFixed()])).toEqual([["2020-08-04", "50"], ["2024-03-07", "50"]]);
    expect(pos.realizedNative.toFixed()).toBe("500");
    const sales = realisedPnl(buildAnalytics(input(txns))).sales;
    expect(sales[0]!.lots.map((l) => [l.acquiredDate, l.quantity.toFixed()])).toEqual([["2020-08-04", "50"]]);
  });
});
