// Audit: the period a table statement prints (generic/period.ts), where the mapping's date format is "auto" (the
// Axis, Canara and Bank of India presets, every card preset). `parseDate(…, "auto")` reads a figures-only date day first, so the
// table's own order is day first; the period is read both ways and dropped when both fit. Synthetic.
import { describe, expect, it } from "vitest";
import { printedPeriod } from "./period";

describe("audit: a printed period whose two days are both 12 or less, under a preset whose date format is auto", () => {
  const preamble = [["Statement of Account for the period 01/04/2025 to 10/04/2025"]];

  it("is read day first, as the rows are: a statement to the 10th covers to the 10th", () => {
    expect(printedPeriod({ preamble }, [{ tradeDate: "2025-04-03" }], "auto")).toEqual({ from: "2025-04-01", to: "2025-04-10" });
  });

  it("and with no rows at all (a quiet stretch) the statement is still one of those days", () => {
    expect(printedPeriod({ preamble }, [], "auto")).toEqual({ from: "2025-04-01", to: "2025-04-10" });
  });
});
