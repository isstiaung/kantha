// The sign the Transactions page prints is the row's cash effect as the position book applies it: a
// holding moved in or out in kind shows its cost with no sign. Checked against the engine's own cash, row by row. Synthetic data.
import { describe, expect, it } from "vitest";
import type { Transaction } from "@/core/db/schema";
import { ZERO } from "@/core/model/decimal";
import { cashDirection } from "./cashDirection";
import { buildPositions } from "./positions";
import { mkTxn } from "./testutil";

/** The engine's cash change in the account for one row, alone. */
function engineCash(t: Transaction) {
  return buildPositions([t]).filter((p) => p.instrumentId === null).reduce((s, p) => s.plus(p.quantity), ZERO);
}

const rows: [string, Transaction][] = [
  ["buy", mkTxn({ type: "BUY", instrumentId: "i1", quantity: 2, amount: 200 })],
  ["sell", mkTxn({ type: "SELL", instrumentId: "i1", quantity: 1, amount: 120 })],
  ["dividend", mkTxn({ type: "DIVIDEND", amount: 30 })],
  ["cash deposit", mkTxn({ type: "DEPOSIT", amount: 1000 })],
  ["cash withdrawal", mkTxn({ type: "WITHDRAWAL", amount: 400 })],
  ["units moved in", mkTxn({ type: "DEPOSIT", instrumentId: "i1", quantity: 5, amount: 5000 })],
  ["units moved out", mkTxn({ type: "WITHDRAWAL", instrumentId: "i1", quantity: 5, amount: 5000 })],
  ["holding's opening balance", mkTxn({ type: "OPENING_BALANCE", instrumentId: "i1", quantity: 3, amount: 900 })],
  ["cash opening balance", mkTxn({ type: "OPENING_BALANCE", amount: 700 })],
  ["card's opening balance owed", mkTxn({ type: "OPENING_BALANCE", amount: -2500 })],
  ["fee", mkTxn({ type: "FEE", amount: 20 })],
  ["fee refunded", mkTxn({ type: "FEE", amount: -20 })],
  ["tax refunded", mkTxn({ type: "TAX", amount: -15 })],
  ["fee in units", mkTxn({ type: "FEE", instrumentId: "i1", quantity: "0.2", amount: 3 })],
  ["reward", mkTxn({ type: "REWARD", instrumentId: "i1", quantity: 1, amount: 50 })],
  ["bonus", mkTxn({ type: "BONUS", instrumentId: "i1", quantity: 1, amount: 0 })],
  ["card spend", mkTxn({ type: "CARD_SPEND", amount: 999 })],
  ["card payment", mkTxn({ type: "CARD_PAYMENT", amount: 999 })],
  ["maturity", mkTxn({ type: "MATURITY", instrumentId: "i1", quantity: null, amount: 10500 })],
];

describe("cashDirection agrees with the engine's cash, and moves in kind carry no sign", () => {
  it.each(rows)("%s", (_label, t) => {
    const cash = engineCash(t);
    const want = cash.isZero() ? "none" : cash.gt(0) ? "in" : "out";
    expect(cashDirection(t)).toBe(want);
  });

  it("in-kind moves and an in-kind opening balance are 'none'", () => {
    expect(rows.filter(([, t]) => cashDirection(t) === "none").map(([l]) => l)).toEqual(["units moved in", "units moved out", "holding's opening balance", "fee in units", "reward", "bonus"]);
  });
});
