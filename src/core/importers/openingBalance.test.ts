import { describe, expect, it } from "vitest";
import { D, ZERO } from "@/core/model/decimal";
import type { CanonicalRow } from "./types";
import { balanceContinuity, openingBalanceFromRows } from "./toTransactions";

function row(tradeDate: string, type: CanonicalRow["type"], amount: string, balance: string, i: number): CanonicalRow {
  return { tradeDate, type, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", balance: D(balance), rowIndex: i, raw: {} };
}

describe("openingBalanceFromRows", () => {
  it("backs the opening balance out of the first row (debit)", () => {
    const rows = [row("2015-07-02", "WITHDRAWAL", "84.25", "96215.40", 0), row("2015-07-07", "DEPOSIT", "12640.80", "108856.20", 1)];
    expect(openingBalanceFromRows(rows)).toEqual({ date: "2015-07-01", balance: D("96299.65"), firstRowDate: "2015-07-02", liability: false });
  });
  it("handles a credit first row and newest-first statements", () => {
    const rows = [row("2024-03-31", "WITHDRAWAL", "10", "90", 0), row("2024-03-01", "DEPOSIT", "100", "100", 1)];
    expect(openingBalanceFromRows(rows)).toEqual({ date: "2024-02-29", balance: D("0"), firstRowDate: "2024-03-01", liability: false });
  });
  it("is null without balances", () => {
    expect(openingBalanceFromRows([{ tradeDate: "2024-01-01", type: "DEPOSIT", amount: D(1), fees: ZERO, taxes: ZERO, currency: "INR", rowIndex: 0, raw: {} }])).toBeNull();
  });
});

describe("balanceContinuity", () => {
  it("is clean when every row adds up", () => {
    const rows = [row("2015-07-02", "WITHDRAWAL", "84.25", "96215.40", 0), row("2015-07-07", "DEPOSIT", "12640.80", "108856.20", 1), row("2015-07-13", "FEE", "5", "108851.20", 2)];
    expect(balanceContinuity(rows)).toEqual({ checked: 3, breaks: [] });
  });
  it("reports a credit typed as a debit once, with the delta, and re-syncs", () => {
    const rows = [row("2014-01-03", "WITHDRAWAL", "100", "900", 0), row("2014-01-04", "WITHDRAWAL", "50", "950", 1), row("2014-01-05", "WITHDRAWAL", "10", "940", 2)];
    const c = balanceContinuity(rows);
    expect(c.checked).toBe(3);
    expect(c.breaks).toHaveLength(1);
    expect(c.breaks[0]).toMatchObject({ rowIndex: 1, tradeDate: "2014-01-04" });
    expect(c.breaks[0]!.delta.toFixed()).toBe("100"); // statement 950 vs computed 850
  });
  it("walks newest-first statements in date order", () => {
    const rows = [row("2024-03-31", "WITHDRAWAL", "10", "90", 0), row("2024-03-01", "DEPOSIT", "100", "100", 1)];
    expect(balanceContinuity(rows).breaks).toEqual([]);
  });
});

describe("openingBalanceFromRows on a card statement", () => {
  it("reads the running balance as amount owed: spends raise it, payments lower it", () => {
    const spend = (d: string, amt: string, bal: string, i: number): CanonicalRow => ({ tradeDate: d, type: "CARD_SPEND", amount: D(amt), fees: ZERO, taxes: ZERO, currency: "INR", balance: D(bal), rowIndex: i, raw: {} });
    const rows = [spend("2024-01-05", "100", "1100", 0), spend("2024-01-09", "50", "1150", 1)];
    expect(openingBalanceFromRows(rows)).toEqual({ date: "2024-01-04", balance: D("1000"), firstRowDate: "2024-01-05", liability: true });
    expect(balanceContinuity(rows).breaks).toEqual([]);
  });
});
