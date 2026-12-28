import { describe, expect, it } from "vitest";
import type { Transaction } from "@/core/db/schema";
import { D, ZERO } from "@/core/model/decimal";
import { fundRailFloat, FUND_RAIL_RE } from "./balance";

let n = 0;
const t = (type: Transaction["type"], date: string, amount: string, extra: Partial<Transaction> = {}): Transaction =>
  ({ id: `t${n++}`, accountId: "broker", instrumentId: null, type, tradeDate: date, tradeAt: null, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", fxRateToInr: null, narration: null, notes: null, groupId: null, flowClass: null, importBatchId: null, sourceRowHash: null, raw: null, createdAt: "", ...extra }) as Transaction;

describe("money in the fund rails", () => {
  const legs = new Map<string, string>([["bank-coin", "UPI/P2M/123/ICCL ZERODHA COIN/x"], ["bank-kite", "NEFT DR-ZERODHA BROKING LTD"], ["bank-redeem", "FT- 123 - INDIAN CLEARING CORPORATION LIMITED -"]]);
  const isFund = (id: string) => id === "fund";
  it("a fund purchase paid from the bank sits in the rails until it is allotted; trading money never does", () => {
    const rows = [
      t("DEPOSIT", "2024-06-28", "35000", { raw: { mirrorOf: "bank-coin" } }),
      t("DEPOSIT", "2024-06-28", "8000", { raw: { mirrorOf: "bank-kite" } }),
      t("BUY", "2024-07-02", "35000", { instrumentId: "fund", quantity: D(100) }),
    ];
    expect(fundRailFloat(rows, "2024-06-30", (id) => legs.get(id), isFund).toFixed()).toBe("35000");
    expect(fundRailFloat(rows, "2024-07-02", (id) => legs.get(id), isFund).toFixed()).toBe("0");
  });
  it("a redemption paid out to the bank passes through the rails; one paid into the trading ledger does not", () => {
    const rows = [
      t("SELL", "2025-12-30", "18440.62", { instrumentId: "fund", quantity: D(500) }),
      t("WITHDRAWAL", "2026-01-02", "18440.27", { raw: { mirrorOf: "bank-redeem" } }),
      t("SELL", "2019-11-18", "72310.40", { instrumentId: "fund", quantity: D(900) }),
    ];
    expect(fundRailFloat(rows, "2025-12-31", (id) => legs.get(id), isFund).toFixed(2)).toBe("18440.62");
    expect(fundRailFloat(rows, "2026-01-02", (id) => legs.get(id), isFund).toFixed(2)).toBe("0.35");
    expect(fundRailFloat(rows, "2020-03-31", (id) => legs.get(id), isFund).toFixed(2)).toBe("0.00");
  });
  it("knows the rails' names", () => {
    expect(FUND_RAIL_RE.test("FT- 1 - INDIAN CLEARING CORPORATION LIMITED -")).toBe(true);
    expect(FUND_RAIL_RE.test("IMPS/P2A/1/BSECLEAR/ICICIBAN")).toBe(true);
    expect(FUND_RAIL_RE.test("UPI-ZERODHA BROKING LIMI-ZERODHA.RZPICCL.BRK@VALIDICICI-ICIC")).toBe(true);
    expect(FUND_RAIL_RE.test("UPI-ZERODHA BROKING LIMI-ZERODHABROKING.BRK@VALIDICICI-ICIC0")).toBe(false);
    expect(FUND_RAIL_RE.test("NEFT CR-ZERODHA BROKING LTD-PAYOUT")).toBe(false);
  });
});
