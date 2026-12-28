// A listed fund's NAV before its exchange feed starts is carried at the
// premium or discount its own trades paid. Figures worked by hand (python Decimal, 6 places).
import { describe, expect, it } from "vitest";
import { D } from "@/core/model/decimal";
import { scaleNavToTrades, tradePricesBefore } from "./refresh";

const nav = (rows: [string, string][]) => rows.map(([date, p]) => ({ date, price: D(p) }));
const shown = (m: Map<string, ReturnType<typeof D>>) => [...m].sort(([a], [b]) => a.localeCompare(b)).map(([d, p]) => `${d} ${p.toFixed(6)}`);

describe("a listed fund's NAV carried at its trades' premium", () => {
  it("each NAV day takes the ratio of the nearest trade day on or before it, else the first after it", () => {
    const points = nav([["2025-08-11", "200"], ["2025-08-14", "204"], ["2025-09-04", "210"], ["2025-09-05", "208"], ["2025-09-10", "211.2"]]);
    // bought at 255 when the NAV was 204 (ratio 1.25), then at 218.4 when it was 208 (ratio 1.05)
    const trades = [{ date: "2025-08-14", price: D(255) }, { date: "2025-09-05", price: D("218.4") }];
    expect(shown(scaleNavToTrades(points, trades))).toEqual([
      "2025-08-11 250.000000", // before the first trade: the first trade's ratio, 200 × 1.25
      "2025-08-14 255.000000",
      "2025-09-04 262.500000", // 210 × 1.25
      "2025-09-05 218.400000",
      "2025-09-10 221.760000", // 211.2 × 1.05
    ]);
  });

  it("a trade on a day with no NAV is set against the last NAV before it; with no trade the NAV stands", () => {
    const points = nav([["2025-08-15", "80"], ["2025-08-19", "81"]]);
    // a Saturday trade at 100 against Friday's 80: 81 × 1.25 = 101.25
    expect(shown(scaleNavToTrades(points, [{ date: "2025-08-16", price: D(100) }]))).toEqual(["2025-08-15 100.000000", "2025-08-19 101.250000"]);
    expect(shown(scaleNavToTrades(points, []))).toEqual(["2025-08-15 80.000000", "2025-08-19 81.000000"]);
  });

  it("a day's trades are weighted by units; trades on or after the first close, and rows that are not trades, are left out", () => {
    const row = (type: "BUY" | "SELL" | "DIVIDEND", tradeDate: string, quantity: string | null, price: string | null, amount: string) => ({ type, tradeDate, quantity: quantity === null ? null : D(quantity), price: price === null ? null : D(price), amount: D(amount) });
    const got = tradePricesBefore(
      [row("BUY", "2025-08-14", "8", "50", "400"), row("BUY", "2025-08-14", "12", null, "660"), row("SELL", "2025-08-26", "-4", "61", "244"), row("DIVIDEND", "2025-08-27", null, null, "12"), row("BUY", "2025-09-26", "1", "60", "60")],
      "2025-09-26",
    );
    // (8 × 50 + 12 × 55) / 20 = 53
    expect(got.map((t) => `${t.date} ${t.price.toFixed()}`)).toEqual(["2025-08-14 53", "2025-08-26 61"]);
  });
});
