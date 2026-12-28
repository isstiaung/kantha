// One reading of a typed money figure for every form: a rupee sign or "Rs." allowed, words never read.
import { describe, expect, it } from "vitest";
import { moneyText, parseMoneyInput } from "./moneyInput";

const read = (s: string) => parseMoneyInput(s)?.toFixed() ?? null;

describe("parseMoneyInput", () => {
  it("reads a rupee sign, Rs. and both comma groupings", () => {
    expect(read("₹80,00,000")).toBe("8000000");
    expect(read("Rs. 1,00,000")).toBe("100000");
    expect(read("Rs.1,00,000.50")).toBe("100000.5");
    expect(read("rs 70")).toBe("70");
    expect(read("RS. 8,000,000")).toBe("8000000");
    expect(read(" 5678.91 ")).toBe("5678.91");
    expect(read("₹ 5,678.91")).toBe("5678.91");
    expect(read("70.")).toBe("70");
    expect(read(".5")).toBe("0.5");
  });

  it("keeps a minus sign before or after the currency", () => {
    expect(read("-500")).toBe("-500");
    expect(read("-₹500")).toBe("-500");
    expect(read("₹-500")).toBe("-500");
    expect(read("−Rs. 1,000")).toBe("-1000");
    expect(read("--500")).toBeNull();
    expect(read("-₹-500")).toBeNull();
  });

  it("never reads words, a bare sign or other currencies' text", () => {
    for (const s of ["", " ", ".", "-", "₹", "Rs.", "4 lakh", "1.2.3", "12abc", "$100", "1e5", "Infinity"]) expect(read(s), s).toBeNull();
  });

  it("moneyText gives plain digits, or the text as typed when it does not read", () => {
    expect(moneyText("₹1,50,000")).toBe("150000");
    expect(moneyText(" 4 lakh ")).toBe("4 lakh");
    expect(moneyText("")).toBe("");
  });
});
