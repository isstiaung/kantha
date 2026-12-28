// A lot's rupee cost is at its row's own rate, else the day's rate, for every currency, as
// realised, flows and cohort convert; each lot keeps the currency it was paid in, so a position mixing an INR lot and an SGD lot
// never adds dollars to rupees. Synthetic data.
import { describe, expect, it } from "vitest";
import { buildAnalytics } from "@/core/analytics/context";
import { realisedPnl } from "@/core/analytics/realised";
import { FxIndex } from "./market";
import { netWorthAt } from "./networth";
import { buildPositionBook, instrumentKey } from "./positions";
import { buy, mkAccount, mkFx, mkInstrument, mkPrice, mkTxn, sell } from "./testutil";

const fxRates = [mkFx("USD", "INR", "2024-11-21", 84), mkFx("USD", "INR", "2024-11-22", 85), mkFx("SGD", "INR", "2024-11-21", 62.5), mkFx("SGD", "INR", "2024-12-05", 63)];
const fx = new FxIndex(fxRates);

describe("a lot's rupee cost: the row's rate, else the day's", () => {
  it("a USD buy without a rate of its own costs its dollars at that day's USD/INR; one with a rate keeps it", () => {
    const a = mkAccount({ id: "us", type: "broker", currency: "USD" });
    const s = mkInstrument({ id: "aaa", currency: "USD", geography: "us" });
    const txns = [buy(a.id, s.id, "2024-11-21", 2, 100, { currency: "USD" }), buy(a.id, s.id, "2024-11-22", 1, 100, { currency: "USD", fxRateToInr: 83 })];
    const pos = buildPositionBook(txns, undefined, fx).get(instrumentKey(a.id, s.id))!;
    expect(pos.lots.map((l) => l.costInr?.toFixed())).toEqual(["16800", "8300"]);
    expect(pos.costInr?.toFixed()).toBe("25100");
    // without rates the book cannot know (as before)
    expect(buildPositionBook(txns).get(instrumentKey(a.id, s.id))!.costInr).toBeNull();
  });

  it("units that came at no cost in INR, then units bought in SGD: the position is kept in SGD and costs the dollars' rupees", () => {
    const w = mkAccount({ id: "w", type: "broker" });
    const share = mkInstrument({ id: "sample-share", currency: "SGD", geography: "global" });
    const txns = [
      mkTxn({ accountId: w.id, instrumentId: share.id, type: "DEPOSIT", tradeDate: "2024-11-29", quantity: 35, amount: 0, currency: "INR" }),
      buy(w.id, share.id, "2024-12-05", 80, "0.5", { currency: "SGD" }),
    ];
    const pos = buildPositionBook(txns, undefined, fx).get(instrumentKey(w.id, share.id))!;
    expect(pos.currency).toBe("SGD");
    expect(pos.costNative.toFixed()).toBe("40");
    expect(pos.costInr?.toFixed()).toBe("2520");
    expect(pos.costMixed).toBeUndefined();
  });

  it("an INR lot and an SGD lot in one position: rupees add to rupees, the SGD lot at its day's rate", () => {
    const w = mkAccount({ id: "x", type: "broker" });
    const two = mkInstrument({ id: "two", currency: "SGD", geography: "global" });
    const txns = [buy(w.id, two.id, "2024-11-20", 100, 1), buy(w.id, two.id, "2024-11-21", 100, "0.4", { currency: "SGD" })];
    const pos = buildPositionBook(txns, undefined, fx).get(instrumentKey(w.id, two.id))!;
    expect(pos.currency).toBe("INR");
    expect(pos.lots.map((l) => [l.currency, l.costNative.toFixed(), l.costInr?.toFixed()])).toEqual([["INR", "100", "100"], ["SGD", "40", "2500"]]);
    // 100 + 40 × 62.5, never 140
    expect(pos.costNative.toFixed()).toBe("2600");
    expect(pos.costInr?.toFixed()).toBe("2600");
    // with no SGD rate the SGD lot cannot be put in rupees: it is left out of costNative and said so
    const blind = buildPositionBook(txns).get(instrumentKey(w.id, two.id))!;
    expect(blind.costNative.toFixed()).toBe("100");
    expect(blind.costMixed).toBe(true);
    expect(blind.costInr).toBeNull();
  });

  it("realised and the holdings agree: what a sale's lots cost leaves the position's rupee cost", () => {
    const a = mkAccount({ id: "us2", type: "broker", currency: "USD" });
    const s = mkInstrument({ id: "bbb", currency: "USD", geography: "us" });
    const txns = [buy(a.id, s.id, "2024-11-21", 2, 100, { currency: "USD" }), buy(a.id, s.id, "2024-11-22", 2, 110, { currency: "USD" }), sell(a.id, s.id, "2024-11-22", 3, 120, { currency: "USD" })];
    const input = { accounts: [a], instruments: [s], prices: [mkPrice(s.id, "2024-11-22", 120, "USD")], fxRates, valuations: [], transactions: txns };
    const before = netWorthAt({ ...input, transactions: txns.slice(0, 2) }, "2024-11-22").valued.find((v) => v.position.instrumentId === s.id)!.position.costInr!;
    const after = netWorthAt(input, "2024-11-22").valued.find((v) => v.position.instrumentId === s.id)!.position.costInr!;
    const sale = realisedPnl(buildAnalytics(input)).sales[0]!;
    // 2 × 100 × 84 + 1 × 110 × 85 = 16,800 + 9,350
    expect(sale.costInr?.toFixed()).toBe("26150");
    expect(before.minus(after).toFixed()).toBe(sale.costInr!.toFixed());
    expect(after.toFixed()).toBe("9350");
  });
});
