import { describe, expect, it } from "vitest";
import { D } from "@/core/model/decimal";
import { asWritten, t } from "./index";
import { day, days, dayTime, exactPercent, financialYear, list, price, money, moneyFixed, month, percent, percentChange, quantity, rupeesInWords, rupeesShort, signed, withDays } from "./format";

describe("how the app writes days, money and quantities", () => {
  it("writes a day as day, short month, year", () => {
    expect(day("2026-12-24")).toBe("24 Dec 2026");
    expect(day("2026-04-01")).toBe("1 Apr 2026");
    expect(day("2026-12-21T04:37:52.000Z")).toBe("21 Dec 2026");
    expect(day(null)).toBe("—");
    expect(day("24/12/2026")).toBe("—");
  });

  it("writes a month, a stretch of days and a financial year", () => {
    expect(month("2026-12")).toBe("Dec 2026");
    expect(month("2026-09-30")).toBe("Sep 2026");
    expect(days("2026-04-01", "2027-03-31")).toBe("1 Apr 2026 to 31 Mar 2027");
    expect(financialYear(2026)).toBe("FY 2026-27");
    expect(financialYear(1999)).toBe("FY 1999-00");
  });

  it("writes a moment in the computer's own time, and a bare day as a day", () => {
    expect(dayTime("2026-12-24")).toBe("24 Dec 2026");
    expect(dayTime("2026-12-21T04:37:52.000Z")).toMatch(/^2[01] Dec 2026, \d{2}:\d{2}$/);
    expect(dayTime("nonsense")).toBe("—");
  });

  it("a text given a day as the app keeps it shows it as a day; one given it as written shows it untouched", () => {
    expect(t("terms.format.range", { from: "2026-04-01", to: "2027-03-31" })).toBe("1 Apr 2026 to 31 Mar 2027");
    expect(t("terms.format.range", { from: asWritten("2026-04-01"), to: "x" })).toBe("2026-04-01 to x");
    // a financial year and a longer text holding a day are not days
    expect(t("terms.format.range", { from: "2026-27", to: "statement_2026-04-01.csv" })).toBe("2026-27 to statement_2026-04-01.csv");
  });

  it("groups rupees in lakhs and crores and drops paise from a whole amount in a sentence", () => {
    expect(money(D("25000"))).toBe("₹25,000");
    expect(money(D("1234567.8"))).toBe("₹12,34,567.80");
    expect(money(D("640.5"))).toBe("₹640.50");
    expect(money(D("-640"))).toBe("-₹640");
    // nothing has no sign: a negated zero, and a loss that rounds away
    expect([money(D("0").neg()), moneyFixed(D("-0.3"), "INR", 0), moneyFixed(D("-0.004")), moneyFixed(D("-0.6"), "INR", 0)]).toEqual(["₹0", "₹0", "₹0.00", "-₹1"]);
    expect(money(D("0.004"))).toBe("₹0");
    expect(money(null)).toBe("—");
    expect(moneyFixed(D("25000"))).toBe("₹25,000.00");
    expect(moneyFixed(D("12345678.9"), "INR", 0)).toBe("₹1,23,45,679");
  });

  it("groups another currency in thousands, and writes a code it has no sign for after the number", () => {
    expect(money(D("1234567.5"), "USD")).toBe("$1,234,567.50");
    expect(money(D("1200"), "GRAM")).toBe("1,200 GRAM");
    expect(moneyFixed(D("0.5"), "XYZ", 8)).toBe("0.50000000 XYZ");
    expect(money(D("0.00412"), "XYZ")).toBe("0.00412 XYZ");
    expect(money(D("0.123456789"), "XYZ")).toBe("0.12345679 XYZ");
  });

  it("writes a price to the decimals it has, and a share exactly", () => {
    expect(price(D("45.6789"))).toBe("₹45.6789");
    expect(price(D("120"))).toBe("₹120");
    expect(price(D("120.5"), "USD")).toBe("$120.50");
    expect(exactPercent(D("4.68"))).toBe("4.68%");
    expect(exactPercent(D("50"))).toBe("50%");
    expect(exactPercent(D("33.3333"))).toBe("33.33%");
  });

  it("writes rupees in short and in words of size", () => {
    expect(rupeesShort(D("1250000"))).toBe("₹12.5L");
    expect(rupeesShort(D("45600000"))).toBe("₹4.56Cr");
    expect(rupeesShort(D("99999.5"))).toBe("₹1L");
    expect(rupeesShort(D("54321"))).toBe("₹54,321");
    expect(rupeesInWords(D("1250000"))).toBe("₹12.5 lakh");
    expect(rupeesInWords(D("-45600000"))).toBe("-₹4.56 crore");
  });

  it("writes a quantity to the decimals it has, grouped, and a percentage", () => {
    expect(quantity(D("1234567.125"))).toBe("12,34,567.125");
    expect(quantity(D("50"))).toBe("50");
    expect(quantity(D("-0.5"))).toBe("-0.5");
    expect(quantity(D("1.123456789"), 4)).toBe("1.1235");
    expect(percent(7.456)).toBe("7.5%");
    expect(percent(D("12.5"), 2)).toBe("12.50%");
    expect(percent(Number.NaN)).toBe("—");
  });

  it("writes a change with its sign, and names in a row", () => {
    expect(signed(2.46)).toBe("+2.5");
    expect(signed(-1)).toBe("-1.0");
    expect(signed(0.01)).toBe("0.0");
    expect(percentChange(12.34)).toBe("+12.3%");
    expect(percentChange(null)).toBe("—");
    expect(list(["a", "b", "c"])).toBe("a, b and c");
    expect(list(["a", "b"], "or")).toBe("a or b");
    expect(list(["a"])).toBe("a");
  });

  it("shows the days inside a stored note as days, and leaves a file's name alone", () => {
    expect(withDays("Row 12: 2026-04-01 comes after 2026-04-03.")).toBe("Row 12: 1 Apr 2026 comes after 3 Apr 2026.");
    expect(withDays("statement_2026-04-01.csv has no rows (2026-04-01)")).toBe("statement_2026-04-01.csv has no rows (1 Apr 2026)");
    expect(withDays("2026-04-01.pdf and 12026-04-011 and FY 2026-27")).toBe("2026-04-01.pdf and 12026-04-011 and FY 2026-27");
  });
});
