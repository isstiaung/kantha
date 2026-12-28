// Running-balance continuity.
import { describe, expect, it } from "vitest";
import { D, ZERO } from "@/core/model/decimal";
import { balanceContinuity } from "./toTransactions";
import type { CanonicalRow } from "./types";

const r = (i: number, type: CanonicalRow["type"], amount: string, balance?: string): CanonicalRow => ({ tradeDate: `2024-03-0${i + 1}`, type, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", ...(balance !== undefined ? { balance: D(balance) } : {}), narration: `row ${i}`, rowIndex: i, raw: {} });

describe("balanceContinuity with rows that print no balance", () => {
  it("adds every row's cash, not only the rows that carry a balance", () => {
    // a statement that prints the balance once per day (or a row whose balance cell was blank)
    const rows = [r(0, "WITHDRAWAL", "100", "900"), r(1, "WITHDRAWAL", "50"), r(2, "WITHDRAWAL", "50", "800")];
    expect(balanceContinuity(rows).breaks).toEqual([]);
  });
});
