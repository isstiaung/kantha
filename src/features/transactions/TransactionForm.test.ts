import { describe, expect, it } from "vitest";
import { toDec } from "./TransactionForm";

describe("numbers as people type them in the transaction form", () => {
  it("reads rupee signs, Indian and Western commas and spaces; nothing half-typed", () => {
    expect(toDec("₹5,678.91")!.toFixed()).toBe("5678.91");
    expect(toDec("1,00,000")!.toFixed()).toBe("100000");
    expect(toDec(" 35 ")!.toFixed()).toBe("35");
    expect(toDec("Rs. 250")!.toFixed()).toBe("250");
    expect(toDec("0.5")!.toFixed()).toBe("0.5");
    expect(toDec("")).toBeNull();
    expect(toDec(".")).toBeNull();
    expect(toDec("-")).toBeNull();
    expect(toDec("12abc")).toBeNull();
    // 35 g at ₹5,678.91 a gram
    expect(toDec("35")!.times(toDec("₹5,678.91")!).toDecimalPlaces(2).toFixed(2)).toBe("198761.85");
  });
});

describe("which rows keep a negative amount when edited (enums.ts sign conventions)", () => {
  it("a cash opening balance or adjustment, a fee, a tax keep their sign; everything else is entered positive", async () => {
    const { signedAmount } = await import("./TransactionForm");
    // a card's opening balance is the amount owed, below zero; a brokerage reversal is a negative fee
    expect(signedAmount("OPENING_BALANCE", "")).toBe(true);
    expect(signedAmount("FEE", "")).toBe(true);
    expect(signedAmount("TAX", "")).toBe(true);
    // an in-kind opening balance carries a cost, never below zero
    expect(signedAmount("OPENING_BALANCE", "inst-1")).toBe(false);
    for (const t of ["BUY", "SELL", "DIVIDEND", "INTEREST", "DEPOSIT", "WITHDRAWAL", "CARD_SPEND", "CARD_PAYMENT", "MATURITY"] as const) expect(signedAmount(t, "")).toBe(false);
  });
});

describe("the types a row may be given", () => {
  it("a new row is never offered the ESOP lifecycle types; a row already of one keeps its own", async () => {
    const { typesOffered } = await import("./TransactionForm");
    const esop = ["GRANT", "VEST", "EXERCISE", "EXPIRE"];
    expect(typesOffered().filter((t) => esop.includes(t))).toEqual([]);
    expect(typesOffered("BUY").filter((t) => esop.includes(t))).toEqual([]);
    expect(typesOffered("VEST").filter((t) => esop.includes(t))).toEqual(["VEST"]);
    expect(typesOffered()).toContain("OPENING_BALANCE");
    expect(typesOffered().length).toBe(17);
  });
});

describe("a fee or tax below zero says it is a refund", () => {
  it("only for a fee or a tax, only below zero, read as every amount is", async () => {
    const { refundHint } = await import("./TransactionForm");
    expect(refundHint("FEE", "-20")).toMatch(/refund/);
    expect(refundHint("TAX", "-₹1,200")).toMatch(/refund/);
    expect(refundHint("FEE", "20")).toBeNull();
    expect(refundHint("FEE", "-")).toBeNull();
    expect(refundHint("OPENING_BALANCE", "-500")).toBeNull();
    expect(refundHint("WITHDRAWAL", "-500")).toBeNull();
  });
});
