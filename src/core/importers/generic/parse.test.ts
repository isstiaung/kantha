import { describe, it, expect } from "vitest";
import { inferDateFormat, parseAmount, parseAmountDetailed, parseDate } from "./parse";

describe("parseDate", () => {
  it("parses each explicit format", () => {
    expect(parseDate("12/03/2024", "DD/MM/YYYY")).toBe("2024-03-12");
    expect(parseDate("12-03-2024", "DD-MM-YYYY")).toBe("2024-03-12");
    expect(parseDate("12/03/24", "DD/MM/YY")).toBe("2024-03-12");
    expect(parseDate("12-03-24", "DD-MM-YY")).toBe("2024-03-12");
    expect(parseDate("2024-03-12", "YYYY-MM-DD")).toBe("2024-03-12");
    expect(parseDate("03/12/2024", "MM/DD/YYYY")).toBe("2024-03-12");
    expect(parseDate("12-Mar-2024", "DD-MMM-YYYY")).toBe("2024-03-12");
    expect(parseDate("12 Mar 2024", "DD MMM YYYY")).toBe("2024-03-12");
    expect(parseDate("12 September 2024", "DD MMM YYYY")).toBe("2024-09-12");
    expect(parseDate("12-MAR-24", "DD-MMM-YY")).toBe("2024-03-12");
    expect(parseDate("Mar 12, 2024", "MMM DD, YYYY")).toBe("2024-03-12");
    expect(parseDate("45363", "excel-serial")).toBe("2024-03-12");
  });

  it("auto: unambiguous formats, Indian DD/MM default, MM/DD only when DD/MM is impossible", () => {
    expect(parseDate("2024-03-12", "auto")).toBe("2024-03-12");
    expect(parseDate("12-Mar-2024", "auto")).toBe("2024-03-12");
    expect(parseDate("Mar 12, 2024", "auto")).toBe("2024-03-12");
    expect(parseDate("05/04/2024", "auto")).toBe("2024-04-05"); // DD/MM wins the tie
    expect(parseDate("03/15/2024", "auto")).toBe("2024-03-15"); // month 15 impossible → MM/DD
    expect(parseDate("05/04/24", "auto")).toBe("2024-04-05");
    expect(parseDate("05-04-2024", "auto")).toBe("2024-04-05");
    expect(parseDate("45363", "auto")).toBe("2024-03-12");
    expect(parseDate("1234", "auto")).toBeNull(); // too short to be a plausible serial
  });

  it("ignores trailing times and validates real dates", () => {
    expect(parseDate("12/03/2024 14:22:01", "DD/MM/YYYY")).toBe("2024-03-12");
    expect(parseDate("2024-03-12T14:22:01Z", "auto")).toBe("2024-03-12");
    expect(parseDate("12 Mar 2024 2:05 PM", "auto")).toBe("2024-03-12");
    expect(parseDate("31/02/2024", "DD/MM/YYYY")).toBeNull();
    expect(parseDate("29/02/2024", "DD/MM/YYYY")).toBe("2024-02-29");
    expect(parseDate("29/02/2023", "DD/MM/YYYY")).toBeNull();
    expect(parseDate("", "auto")).toBeNull();
    expect(parseDate("Total", "auto")).toBeNull();
    expect(parseDate("12/03/2024", "YYYY-MM-DD")).toBeNull(); // wrong explicit format is a miss
  });
});

describe("parseAmount", () => {
  const n = (s: string) => parseAmount(s)?.toFixed() ?? null;

  it("handles plain, Indian grouping, currency symbols and whitespace", () => {
    expect(n("1234.5")).toBe("1234.5");
    expect(n("1,234.00")).toBe("1234");
    expect(n("1,23,456.78")).toBe("123456.78");
    expect(n("₹ 1,23,456.78")).toBe("123456.78");
    expect(n("Rs. 1,234.00")).toBe("1234");
    expect(n("INR 1,234.00")).toBe("1234");
    expect(n("$1,234.00")).toBe("1234");
    expect(n("S$ 1,234.00")).toBe("1234");
    expect(n("US$1,234.00")).toBe("1234");
    expect(n("1 234,00".replace(",", "."))).toBe("1234");
    expect(n(" 1 234.00 ")).toBe("1234");
  });

  it("negatives: minus, parentheses, trailing minus, Dr; Cr positive", () => {
    expect(n("-1,234.00")).toBe("-1234");
    expect(n("(1,234.00)")).toBe("-1234");
    expect(n("1,234.00-")).toBe("-1234");
    expect(n("1,234.00 Dr")).toBe("-1234");
    expect(n("1,234.00 DR.")).toBe("-1234");
    expect(n("1,234.00 Cr")).toBe("1234");
    expect(n("1,234.00Cr")).toBe("1234");
    expect(n("Dr 1,234.00")).toBe("-1234");
    expect(n("-1,234.00 Dr")).toBe("-1234"); // marker is absolute, not a sign flip
    expect(n("1,234.00 Debit")).toBe("-1234");
  });

  it("blanks and placeholders are null", () => {
    expect(n("")).toBeNull();
    expect(n("-")).toBeNull();
    expect(n("--")).toBeNull();
    expect(n("—")).toBeNull();
    expect(n("N/A")).toBeNull();
    expect(n("DR")).toBeNull();
    expect(n("Total")).toBeNull();
    expect(n("12/03/2024")).toBeNull();
  });

  it("exposes the Cr/Dr marker", () => {
    expect(parseAmountDetailed("1,250.00")?.marker).toBeNull();
    expect(parseAmountDetailed("1,250.00 Cr")?.marker).toBe("cr");
    expect(parseAmountDetailed("1,250.00 Dr")?.marker).toBe("dr");
  });
});

describe("inferDateFormat", () => {
  it("prefers DD/MM when ambiguous, flips to MM/DD when a sample proves it", () => {
    expect(inferDateFormat(["01/04/2024", "02/04/2024", "05/04/2024"])).toBe("DD/MM/YYYY");
    expect(inferDateFormat(["04/01/2024", "04/02/2024", "04/15/2024"])).toBe("MM/DD/YYYY");
  });

  it("recognises the other formats", () => {
    expect(inferDateFormat(["01/04/24", "15/04/24"])).toBe("DD/MM/YY");
    expect(inferDateFormat(["01-04-2024", "15-04-2024"])).toBe("DD-MM-YYYY");
    expect(inferDateFormat(["2024-04-01", "2024-04-15"])).toBe("YYYY-MM-DD");
    expect(inferDateFormat(["01-Apr-2024", "15-Apr-2024"])).toBe("DD-MMM-YYYY");
    expect(inferDateFormat(["01 Apr 2024", "15 Apr 2024"])).toBe("DD MMM YYYY");
    expect(inferDateFormat(["01-Apr-24", "15-Apr-24"])).toBe("DD-MMM-YY");
    expect(inferDateFormat(["Apr 1, 2024", "Apr 15, 2024"])).toBe("MMM DD, YYYY");
    expect(inferDateFormat(["45383", "45397"])).toBe("excel-serial");
    expect(inferDateFormat(["12/03/2024 14:22:01", "13/03/2024 09:00:00"])).toBe("DD/MM/YYYY");
  });

  it("falls back to auto when nothing parses", () => {
    expect(inferDateFormat([])).toBe("auto");
    expect(inferDateFormat(["foo", "bar"])).toBe("auto");
  });
});
