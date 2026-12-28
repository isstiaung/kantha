// The line under the Dashboard's Net worth tile: Net worth − Portfolio, broken down by where it sits. The
// parts always add up to the difference of the two tiles, valued by the same engine on the same day. Synthetic data.
import { describe, expect, it } from "vitest";
import { netWorthAt, type NetWorthInput } from "@/core/engine/networth";
import { buy, deposit, mkAccount, mkInstrument, mkPrice, mkTxn, mkValuation } from "@/core/engine/testutil";
import { outsidePortfolio } from "./networthSplit";

const broker = mkAccount({ id: "broker", type: "broker" });
const savings = mkAccount({ id: "savings", type: "bank" });
const salary = mkAccount({ id: "salary", type: "bank" });
const card = mkAccount({ id: "card", type: "credit_card" });
const house = mkAccount({ id: "house", type: "property" });
const grants = mkAccount({ id: "grants", type: "esop_plan" });
const stock = mkInstrument({ id: "stock" });
const fd = mkInstrument({ id: "fd", kind: "fd", assetClass: "debt" });
const home = mkInstrument({ id: "home", kind: "real_estate", assetClass: "real_estate" });
const option = mkInstrument({ id: "option", kind: "option_grant", assetClass: "projected" });

const input: NetWorthInput = {
  accounts: [broker, savings, salary, card, house, grants],
  instruments: [stock, fd, home, option],
  transactions: [
    deposit("broker", "2026-01-02", 50000),
    buy("broker", "stock", "2026-01-03", 10, 1000),
    deposit("savings", "2026-01-02", 300000),
    // a deposit booked from the savings account, held inside it
    buy("savings", "fd", "2026-01-05", 1, 100000),
    mkTxn({ accountId: "card", type: "CARD_SPEND", tradeDate: "2026-01-10", amount: 12000 }),
    mkTxn({ accountId: "house", instrumentId: "home", type: "DEPOSIT", tradeDate: "2026-01-01", quantity: "0.25", amount: 0 }),
    mkTxn({ accountId: "grants", instrumentId: "option", type: "OPENING_BALANCE", tradeDate: "2026-01-01", quantity: 100, amount: 0 }),
  ],
  prices: [mkPrice("stock", "2026-01-03", 1100), mkPrice("fd", "2026-01-05", 101000), mkPrice("home", "2026-01-01", 5200000), mkPrice("option", "2026-01-01", 50)],
  fxRates: [],
  // a bank account valued as a whole from its statement
  valuations: [mkValuation({ accountId: "salary", date: "2026-01-15", value: 45000 })],
};

describe("outsidePortfolio", () => {
  it("adds up to Net worth − Portfolio, by where the money sits", () => {
    const { point, valued } = netWorthAt(input, "2026-01-31");
    const out = outsidePortfolio(valued);
    // the parts and the two tiles agree to the paisa
    expect(out.totalInr.toFixed()).toBe(point.totalInr.minus(point.portfolioInr).toFixed());
    expect(out.parts.reduce((s, p) => s.plus(p.valueInr), out.totalInr.times(0)).toFixed()).toBe(out.totalInr.toFixed());
    // bank cash (₹3,00,000 − ₹1,00,000 for the deposit, plus ₹45,000 valued as a whole) and the card owed; the deposit, the
    // property share and the stock are holdings, in the portfolio; the options are projected, in neither
    expect(out.parts.map((p) => [p.part, p.valueInr.toFixed()])).toEqual([
      ["banks", "245000"],
      ["cards", "-12000"],
    ]);
    expect(point.totalInr.toFixed()).toBe("1685000");
  });

  it("nothing outside: no parts, nothing to say", () => {
    const only: NetWorthInput = { ...input, transactions: input.transactions.filter((t) => t.accountId === "broker"), valuations: [] };
    const { valued } = netWorthAt(only, "2026-01-31");
    expect(outsidePortfolio(valued)).toEqual({ totalInr: expect.anything(), parts: [] });
    expect(outsidePortfolio(valued).totalInr.isZero()).toBe(true);
  });
});
