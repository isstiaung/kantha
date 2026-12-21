// Which way a ledger row moves the account's cash, by the sign conventions of enums.ts (TRANSACTION_TYPES) and as the position
// book applies them (positions.ts). The Transactions page prints its "+" or "−" from this; a row that moves no cash (a holding
// moved in or out in kind, an in-kind opening balance, a reward, a split) shows its figure, the holding's cost, with no sign.

import type { Transaction } from "@/core/db/schema";

export type CashDirection = "in" | "out" | "none";

type Row = Pick<Transaction, "type" | "instrumentId" | "quantity" | "amount">;

/** Units moved with the row: an instrument and a quantity other than zero (positions.ts hasInKindLeg). */
const inKind = (t: Row): boolean => t.instrumentId !== null && t.quantity !== null && !t.quantity.isZero();

/** "in" when the row adds to the account's cash, "out" when it takes from it, "none" when it moves no cash at all. */
export function cashDirection(t: Row): CashDirection {
  const bySign = (positiveIs: "in" | "out"): CashDirection => (t.amount.isNegative() ? (positiveIs === "in" ? "out" : "in") : positiveIs);
  switch (t.type) {
    case "BUY":
    case "CARD_SPEND":
      return bySign("out");
    case "SELL":
    case "MATURITY":
    case "DIVIDEND":
    case "INTEREST":
    case "COUPON":
    case "CARD_PAYMENT":
      return bySign("in");
    case "REWARD":
      // received in kind; without an instrument the engine treats it as cash
      return t.instrumentId !== null ? "none" : bySign("in");
    case "DEPOSIT":
      return inKind(t) ? "none" : bySign("in");
    case "WITHDRAWAL":
      return inKind(t) ? "none" : bySign("out");
    case "FEE":
      // a fee paid in units removes units, never cash; a negative fee is a refund
      return inKind(t) ? "none" : bySign("out");
    case "TAX":
      return bySign("out");
    case "OPENING_BALANCE":
      // a holding's opening balance is its units at cost; a cash one is the balance, below zero when owed
      return t.instrumentId !== null ? "none" : bySign("in");
    case "SPLIT":
    case "BONUS":
    case "CORP_ACTION":
    case "GRANT":
    case "VEST":
    case "EXERCISE":
    case "EXPIRE":
      return "none";
  }
}
