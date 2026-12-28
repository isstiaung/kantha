// Second review of the registrar's reader: a heading joined with the line above it. Synthetic lines only.
//
import { describe, expect, it } from "vitest";
import type { CanonicalRow } from "../types";
import type { ParseResult } from "../bespoke/types";
import { parseLines } from "./camsKfintech";

const mk = (text: string, i: number) => ({ page: 1, y: i * 10, text, items: [] });
function read(body: string[]): ParseResult {
  const lines = ["Consolidated Account Statement", "01-Apr-2021 To 31-Mar-2023", ...body].map(mk);
  const result = { rows: [] as CanonicalRow[], warnings: [] as string[], checkpoints: [], instrumentsSeen: [] } as unknown as ParseResult;
  parseLines(lines, "INR", result);
  return result;
}
const CLOSE = (units: string) => `Closing Unit Balance: ${units} NAV on 31-Mar-2023: INR 100.0000 Total Cost Value: 0.00 Market Value on 31-Mar-2023: INR 0.00`;

describe("review 2: a complete V3 heading under a line that starts like a scheme code", () => {
  it("a holder's line such as a hyphenated name is not run into the scheme's name", () => {
    // the rule for a heading that runs over before "(Demat)" joins any line starting "LETTERS-x" with a next line that carries
    // the mark, whether or not that next line is a whole heading by itself
    const r = read(["Folio No: 222 / 0 PAN: XXXXX0000X KYC: OK", "ANNE-MARIE SAMPLE", "128ABCDG-Sample Flexi Cap Fund - Growth (Non Demat) - ISIN: INF123A01AA2(Advisor: ARN-0005) Registrar : CAMS", "Opening Unit Balance: 0.000", "04-Apr-2022 Purchase 1,000.00 10.000 100.0000 10.000", CLOSE("10.000")]);
    expect(r.rows.map((x) => [x.type, x.instrumentRef?.name])).toEqual([["BUY", "Sample Flexi Cap Fund - Growth"]]);
  });
});
