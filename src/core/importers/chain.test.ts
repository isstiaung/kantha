import { describe, expect, it } from "vitest";
import { D, ZERO } from "@/core/model/decimal";
import { statementChain } from "./chain";
import type { CanonicalRow } from "./types";

function rows(lines: [string, CanonicalRow["type"], string, string][]): CanonicalRow[] {
  return lines.map(([tradeDate, type, amount, balance], i) => ({ tradeDate, type, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", balance: D(balance), rowIndex: i, raw: {} }));
}

describe("statementChain", () => {
  it("orders statements by date and is clean when each opens where the last closed", () => {
    const c = statementChain([
      { name: "feb", rows: rows([["2024-02-05", "DEPOSIT", "500", "1500"]]) },
      { name: "jan", rows: rows([["2024-01-10", "DEPOSIT", "1000", "1000"]]) },
    ]);
    expect(c.links.map((l) => l.name)).toEqual(["jan", "feb"]);
    expect(c.breaks).toEqual([]);
  });
  it("reports a missing month", () => {
    const c = statementChain([
      { name: "jan", rows: rows([["2024-01-10", "DEPOSIT", "1000", "1000"]]) },
      { name: "mar", rows: rows([["2024-03-05", "WITHDRAWAL", "100", "1100"]]) }, // implies 1200 before: Feb is missing
    ]);
    expect(c.breaks).toHaveLength(1);
    expect(c.breaks[0]!.delta.toFixed()).toBe("200");
    expect(c.breaks[0]!.overlap).toBe(false);
  });
  it("reports an overlap even when the balances agree", () => {
    const c = statementChain([
      { name: "mar", rows: rows([["2024-03-01", "DEPOSIT", "200", "1200"], ["2024-03-05", "WITHDRAWAL", "100", "1100"]]) },
      { name: "mar-tail", rows: rows([["2024-03-05", "WITHDRAWAL", "100", "1100"]]) },
    ]);
    expect(c.breaks).toHaveLength(1);
    expect(c.breaks[0]!.overlap).toBe(true);
  });
  it("skips files without a running balance", () => {
    const c = statementChain([{ name: "x", rows: [{ tradeDate: "2024-01-01", type: "DEPOSIT", amount: D(1), fees: ZERO, taxes: ZERO, currency: "INR", rowIndex: 0, raw: {} }] }]);
    expect(c.links).toEqual([]);
  });
});
