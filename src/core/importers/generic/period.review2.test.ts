// Second review of printed periods: the period a table statement prints above its rows (period.ts), stored as the batch's `covers`.
// Synthetic lines only.
import { describe, expect, it } from "vitest";
import { printedPeriod } from "./period";

describe("review 2: the period printed above a table", () => {
  it("another pair of dates that happens to hold every row is not the statement's period", () => {
    const preamble = [["Overdraft limit valid from 01/04/2020 to 31/03/2030"], ["Statement period 01/01/2025 to 31/01/2025"]];
    // the first line that reads "from <date> to <date>" wins when the rows fit it, and the rows fit any wider span: ten years
    // are then covered by a month's statement, so no missing statement in them is ever shown as a gap, and the other sides
    // created in this account for those years are dropped as disproved
    expect(printedPeriod({ preamble }, [{ tradeDate: "2025-01-10" }, { tradeDate: "2025-01-28" }])).toEqual({ from: "2025-01-01", to: "2025-01-31" });
  });

  it("a period printed month first is not read day first", () => {
    // a statement whose dates are MM/DD/YYYY (the mapping says so and the rows are read with it): 1 March to 5 April 2025.
    // printedPeriod is not given the mapping's date format and reads 3 January to 4 May, which the rows also fit
    const got = printedPeriod({ preamble: [["Statement Period: 03/01/2025 to 04/05/2025"]] }, [{ tradeDate: "2025-03-10" }, { tradeDate: "2025-04-02" }]);
    expect(got === null || (got.from === "2025-03-01" && got.to === "2025-04-05")).toBe(true);
  });

  it("with no rows to bear it out, a period whose day and month could be either is not taken on a guess", () => {
    const got = printedPeriod({ preamble: [["Statement Period: 03/01/2025 to 04/05/2025"]] }, []);
    expect(got === null || (got.from === "2025-03-01" && got.to === "2025-04-05")).toBe(true);
  });
});
