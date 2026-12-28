import { describe, expect, it } from "vitest";
import { D } from "@/core/model/decimal";
import { percent } from "@/strings/format";
import { fmtPrice } from "./format";

describe("the price of one unit", () => {
  it("a unit worth a fraction of a paisa is never shown as nothing", () => {
    expect(fmtPrice(D("0.00175"), "USD")).toBe("$0.00175");
    expect(fmtPrice(D("0.000321456"), "USD")).toBe("$0.0003215");
    expect(fmtPrice(D("0.85"), "INR")).toBe("₹0.85");
  });
  it("keeps a NAV's four decimals, and two for everything else", () => {
    expect(fmtPrice(D("18.9012"))).toBe("₹18.9012");
    expect(fmtPrice(D("431.5"))).toBe("₹431.50");
    expect(fmtPrice(D("151234.0567"))).toBe("₹1,51,234.06");
    expect(fmtPrice(D(0))).toBe("₹0.00");
    expect(fmtPrice(null)).toBe("—");
  });
});

describe("a percentage", () => {
  it("groups its digits from a thousand up, and is otherwise as it was", () => {
    expect(percent(31139.2, 0)).toBe("31,139%");
    expect(percent(-1234.56, 1)).toBe("-1,234.6%");
    expect(percent(999.94, 1)).toBe("999.9%");
    expect(percent(0, 1)).toBe("0.0%");
  });
});
