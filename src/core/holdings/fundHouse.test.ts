import { describe, expect, it } from "vitest";
import { fundHouseNames, fundHouseWords, narrationNamesHouse } from "./fundHouse";

describe("the names a fund house goes by in a bank's narration", () => {
  it("the scheme's first word and its abbreviations; a house a first word does not name; the names it went by before", () => {
    expect(fundHouseNames("Axis Bluechip Fund - Growth")).toEqual(["AXIS", "AXISMF"]);
    expect(fundHouseNames("Nippon India Small Cap Fund - Direct Plan")).toEqual(["NIPPON", "NIMF", "RELIANCE"]);
    expect(fundHouseNames("Edelweiss Large Cap Fund - Growth")).toEqual(["EDELWEISS", "JP MORGAN", "JPMORGAN"]);
    expect(fundHouseNames("Bank of India Small Cap Fund")).toEqual(["BANK OF INDIA", "BOI MF", "BOIMF"]);
    expect(fundHouseNames("L&T Midcap Fund")).toEqual(["L&T", "LNT", "L AND T"]);
    expect(fundHouseNames("360 ONE Focused Equity Fund")).toEqual(["360 ONE", "360ONE", "IIFL"]);
    expect(fundHouseNames("quant Small Cap Fund - Direct Plan")).toEqual(["QUANT"]);
  });

  it("a scheme listed under its code is its house's all the same; a house's own first word is no code", () => {
    expect(fundHouseNames("ABCD - NIPPON INDIA LARGE CAP FUND - DIRECT PLAN")).toEqual(["NIPPON", "NIMF", "RELIANCE"]);
    expect(fundHouseNames("UTI - Unit Linked Insurance Plan")).toEqual(["UTI", "UTIMF"]);
    // the words reconcile and the fund events read are unchanged by this
    expect(fundHouseWords("ABCD - NIPPON INDIA LARGE CAP FUND")).toEqual(["ABCD"]);
  });

  it("a narration names a house as words of its own, spaces or none", () => {
    expect(narrationNamesHouse("O/MF-JP MORGAN MF -JPSAMP -0001", ["EDELWEISS", "JP MORGAN"])).toBe(true);
    expect(narrationNamesHouse("0001 DIV-RELIANCE MF 0002", ["NIPPON", "RELIANCE"])).toBe(true);
    expect(narrationNamesHouse("POS 0001 RELIANCEFRESH MUMBAI", ["RELIANCE"])).toBe(false);
    expect(narrationNamesHouse("KMMF REDEMPTIONS-KMMF RED", ["AXIS", "AXISMF"])).toBe(false);
    expect(narrationNamesHouse(null, ["AXIS"])).toBe(false);
  });
});
