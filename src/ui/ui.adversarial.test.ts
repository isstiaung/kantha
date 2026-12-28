// The edges of the pure UI helpers (src/ui/format.ts).
import { describe, expect, it } from "vitest";
import { D } from "@/core/model/decimal";
import { fmtDate, fmtInrCompact, fmtMoney, fmtPct, fmtQty } from "./format";

describe("fmtMoney", () => {
  it("formats the known currencies with their symbol", () => {
    expect(fmtMoney(D("1234.5"), "INR")).toBe("₹1,234.50");
    expect(fmtMoney(D("-1234.5"), "INR")).toBe("-₹1,234.50");
    expect(fmtMoney(D("1234.5"), "USD")).toBe("$1,234.50");
  });

  it("falls back to a code suffix for a 4-letter code", () => {
    expect(fmtMoney(D("1234.5"), "GRAM")).toBe("1,234.50 GRAM");
  });

  it("prints a 3-letter code that is no currency of the app's once", () => {
    // Intl.NumberFormat takes any well-formed 3-letter code as a currency ("XYZ 1,234.50")
    expect(fmtMoney(D("1234.5"), "XYZ")).toBe("1,234.50 XYZ");
    expect(fmtMoney(D("1234.5"), "XYZ", 4)).toBe("1,234.5000 XYZ");
  });
});

describe("fmtInrCompact", () => {
  it("rounds at the boundaries", () => {
    expect(fmtInrCompact(D("99999"))).toBe("₹99,999");
    expect(fmtInrCompact(D("100000"))).toBe("₹1L");
    expect(fmtInrCompact(D("9999999"))).toBe("₹100L"); // 99.99999L → trim("100.00") → "100L", not "1Cr"
    expect(fmtInrCompact(D("10000000"))).toBe("₹1Cr");
  });

  it("rounds before it chooses the scale: 99,999.5 is ₹1L", () => {
    expect(fmtInrCompact(D("99999.5"))).toBe("₹1L");
  });

  it("and 99,99,999.9 is ₹1Cr", () => {
    expect(fmtInrCompact(D("9999999.9"))).toBe("₹1Cr");
  });

  it("writes the minus sign one way, compact or plain", () => {
    const compact = fmtInrCompact(D("-250000"));
    const plain = fmtInrCompact(D("-2500"));
    expect(compact.charAt(0)).toBe(plain.charAt(0));
  });
});

describe("fmtDate", () => {
  it("formats an ISO date", () => {
    expect(fmtDate("2024-04-01")).toBe("1 Apr 2024");
  });

  it("reads the day of a timestamp, and shows a dash for what is no date", () => {
    expect(fmtDate("2024-04-01T00:00:00Z")).toBe("1 Apr 2024");
    expect(fmtDate("2024-04")).toBe("—");
    expect(fmtDate("garbage")).toBe("—");
  });
});

describe("fmtQty / fmtPct", () => {
  it("keeps 8 decimals of a quantity and rounds half-even beyond that", () => {
    expect(fmtQty(D("0.123456789"))).toBe("0.12345679");
    expect(fmtQty(D("0.000000005"))).toBe("0"); // half-even: 5 after an even digit rounds down
    expect(fmtQty(D("0.000000015"))).toBe("0.00000002");
  });

  it("shows a dash for an infinite ratio", () => {
    expect(fmtPct(Infinity)).toBe("—");
  });
});
