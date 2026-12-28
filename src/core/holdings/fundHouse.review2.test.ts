// Second review: the names a bank row may give a fund house (fundHouse.ts).
import { describe, expect, it } from "vitest";
import { fundHouseNames, narrationNamesHouse } from "./fundHouse";

describe("review 2: a fund house's name in a narration", () => {
  it("a bank's branch code that starts with the house's name is not the house", () => {
    // a redemption or payout comes by NEFT from the fund's collection account; the narration prints that bank's branch code.
    // "HDFC0000060" is HDFC followed by a digit, which the name test takes for the word HDFC
    expect(narrationNamesHouse("NEFT CR-HDFC0000060-NIPPON INDIA MUTUAL FUND-OWNER NAME", fundHouseNames("HDFC Flexi Cap Fund - Growth"))).toBe(false);
    expect(narrationNamesHouse("NEFT CR-HSBC0400002-SAMPLE MUTUAL FUND-OWNER NAME", fundHouseNames("HSBC Small Cap Fund - Growth"))).toBe(false);
    // the house itself, in words of its own, still is
    expect(narrationNamesHouse("NEFT CR-HDFC0000060-HDFC MUTUAL FUND REDEMPTION-OWNER NAME", fundHouseNames("HDFC Flexi Cap Fund - Growth"))).toBe(true);
  });
});
