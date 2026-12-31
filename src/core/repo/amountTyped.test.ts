// What `amountSearched` takes for an amount, and what it leaves as text. Invented data.
import { describe, expect, it } from "vitest";
import { amountSearched } from "./index";

describe("amountSearched", () => {
  it("reads amounts however they are typed", () => {
    const cases: [string, string | null][] = [
      ["285000", "285000"], ["2,85,000", "285000"], ["285,000", "285000"], ["₹2,85,000.50", "285000.50"], ["-285000", "285000"], ["−₹640", "640"], ["₹ -640", "640"],
      ["0.1", "0.1"], ["0", "0"], ["285000.", "285000"], [" 12 ", "12"], ["1,00,00,000", "10000000"], ["1,000,000", "1000000"],
      // not amounts
      ["", null], ["rent", null], ["1 23", null], ["000123", null], ["1,2,3", null], ["12,34", null], ["1e5", null], ["0x10", null], [".", null], ["-", null], ["₹", null], ["5%", null], ["--5", null], ["1.2.3", null],
    ];
    for (const [typed, amount] of cases) expect([typed, amountSearched(typed)?.amount ?? null]).toEqual([typed, amount]);
  });
});
