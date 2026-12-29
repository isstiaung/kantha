import { describe, expect, it } from "vitest";
import { D } from "@/core/model/decimal";
import { derivedPrice, findHeader, headerCoverage, magnitude, parseTimestamp, signed } from "./readerKit";

describe("parseTimestamp", () => {
  it("keeps the source's calendar day and converts the instant to UTC", () => {
    // IST 00:10 on the 2nd is still the 1st in UTC: the trade day stays the 2nd, raw.tradeAt is UTC.
    expect(parseTimestamp("2021-06-02 00:10:00", 330)).toEqual({ tradeAt: "2021-06-01T18:40:00Z", tradeDate: "2021-06-02" });
    expect(parseTimestamp("2021-06-01 23:59:59", 0)).toEqual({ tradeAt: "2021-06-01T23:59:59Z", tradeDate: "2021-06-01" });
  });
  it("honours an explicit zone over the default offset", () => {
    expect(parseTimestamp("2021-05-12T14:22:01Z", 330)?.tradeAt).toBe("2021-05-12T14:22:01Z");
    expect(parseTimestamp("2021-05-12T14:22:01+02:00", 0)?.tradeAt).toBe("2021-05-12T12:22:01Z");
    expect(parseTimestamp("2021-05-12 14:22:01 UTC", 330)?.tradeAt).toBe("2021-05-12T14:22:01Z");
  });
  it("reads DD/MM/YYYY and '12 May 2021 2:05 PM' forms and date-only cells", () => {
    expect(parseTimestamp("12/05/2021 14:22", 0)).toEqual({ tradeAt: "2021-05-12T14:22:00Z", tradeDate: "2021-05-12" });
    expect(parseTimestamp("12 May 2021 2:05 PM", 0)).toEqual({ tradeAt: "2021-05-12T14:05:00Z", tradeDate: "2021-05-12" });
    expect(parseTimestamp("12-May-2021", 0)).toEqual({ tradeAt: "2021-05-12T00:00:00Z", tradeDate: "2021-05-12" });
    expect(parseTimestamp("2021-03-06 3:06:40", 0)?.tradeAt).toBe("2021-03-06T03:06:40Z");
  });
  it("rejects junk and impossible dates", () => {
    expect(parseTimestamp("", 0)).toBeNull();
    expect(parseTimestamp("Total", 0)).toBeNull();
    expect(parseTimestamp("2021-02-30 10:00:00", 0)).toBeNull();
  });
});

describe("signed, magnitude", () => {
  it("read a number without the unit written after it, commas and scientific notation", () => {
    expect(signed("12.5GMS")?.toFixed()).toBe("12.5");
    expect(signed("1,000.50AED")?.toFixed()).toBe("1000.5");
    expect(signed("-450.00")?.toFixed()).toBe("-450");
    expect(magnitude("-450.00")?.toFixed()).toBe("450");
    expect(signed("1.25E+05")?.toFixed()).toBe("125000");
    expect(signed("$1,250.75")?.toFixed()).toBe("1250.75");
    expect(signed("-")?.toFixed()).toBe("0");
    expect(signed("abc")).toBeNull();
    expect(magnitude("abc")).toBeNull();
  });
});

describe("headers", () => {
  it("finds headers case-insensitively, exact before prefix", () => {
    const h = ["Date", "Fee Currency", "Fee", "Total (inclusive of fees)"];
    expect(findHeader(h, ["fee"])).toBe(2);
    expect(findHeader(h, ["Charge Currency", "Fee Currency"])).toBe(1);
    expect(findHeader(h, ["Total"])).toBe(3);
    expect(findHeader(h, ["Nope"])).toBe(-1);
    expect(headerCoverage(h, [["Date"], ["Fee"], ["Broker"]])).toBeCloseTo(2 / 3);
  });
  it("trims derived prices to 15 significant digits", () => {
    expect(derivedPrice(D("1000"), D("7")).toFixed()).toBe("142.857142857143");
  });
});
