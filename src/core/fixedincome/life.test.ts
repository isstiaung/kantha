import { describe, expect, it } from "vitest";
import type { Transaction } from "@/core/db/schema";
import { D, ZERO } from "@/core/model/decimal";
import { holdingLife, isRunning, lastMaturity } from "./life";

let n = 0;
const row = (type: Transaction["type"], tradeDate: string, quantity: number | null, amount: number, accountId = "a"): Transaction =>
  ({ id: `r${n++}`, accountId, instrumentId: "fd", type, tradeDate, tradeAt: null, quantity: quantity === null ? null : D(quantity), price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", fxRateToInr: null, narration: null, notes: null, flowClass: null, importBatchId: null, sourceRowHash: null, groupId: null, raw: null, createdAt: "", updatedAt: "" }) as unknown as Transaction;
const terms = { startDate: "2025-01-10", maturityDate: "2026-01-10" };

describe("holdingLife", () => {
  const bought = row("BUY", "2025-01-10", 1000, 1000);
  it("from the terms and the rows", () => {
    expect(holdingLife(terms, [bought], "2025-01-01")).toBe("upcoming");
    expect(holdingLife(terms, [bought], "2025-06-01")).toBe("running");
    expect(holdingLife(terms, [bought, row("SELL", "2025-05-01", 400, 400)], "2025-06-01")).toBe("part_repaid");
    expect(holdingLife(terms, [bought], "2026-01-10")).toBe("matured_unpaid");
    expect(holdingLife(terms, [bought, row("SELL", "2025-05-01", 400, 400)], "2026-02-01")).toBe("matured_unpaid");
    expect(holdingLife(terms, [bought, row("MATURITY", "2026-01-10", null, 1070)], "2026-02-01")).toBe("closed");
    expect(holdingLife(terms, [bought, row("SELL", "2025-05-01", 1000, 1000)], "2025-06-01")).toBe("closed");
    expect(holdingLife(null, [bought], "2030-01-01")).toBe("running");
    expect(isRunning("part_repaid")).toBe(true);
    expect(isRunning("matured_unpaid")).toBe(false);
  });
  it("the last maturity row closes it", () => {
    expect(lastMaturity([bought])).toBeNull();
    expect(lastMaturity([row("MATURITY", "2026-01-12", null, 1), row("MATURITY", "2026-01-10", null, 1), row("SELL", "2026-02-01", 1, 1)])).toBe("2026-01-12");
  });
});
