// Second review of detectHeaderRow's two later rules (a label row is never the header; a ruled line is passed over).
// Synthetic cells only.
import { describe, expect, it } from "vitest";
import { detectHeaderRow } from "./parseFile";

describe("review 2: the header row of a table statement", () => {
  it("a header whose cells end in colons is still the header when lines come before it", () => {
    const cells = [["Sample Bank Statement"], ["Customer", "A B SAMPLE HOLDER", "Branch", "Sample Branch"], ["Date:", "Details:", "Amount:", "Balance:"], ["02/01/2024", "UPI/1", "5.00", "10.00"], ["03/01/2024", "UPI/2", "5.00", "5.00"]];
    // found at row 2 by an earlier version. Now a first cell ending in a colon rules the row out, and the fall-back is the file's first
    // filled row: the title becomes the header and every column is lost (parseFile.test.ts covers only a file with nothing above)
    expect(detectHeaderRow(cells)).toBe(2);
    // one colon is enough: only the first filled cell is looked at
    expect(detectHeaderRow([["Sample Bank Statement"], ["Txn Date:", "Narration", "Debit", "Credit", "Balance"], ["02/01/2024", "UPI/1", "5.00", "", "10.00"]])).toBe(1);
  });

  it("a title over a ruled line is not the header of the details line under the rule", () => {
    const cells = [
      ["Account Statement", "Savings", "INR"],
      ["=========="],
      ["Period", "01/01/2025", "31/01/2025"],
      [],
      ["Date", "Narration", "Debit", "Credit", "Balance"],
      ["-----", "-----", "-----", "-----", "-----"],
      ["02/01/2025", "UPI/1", "5.00", "", "10.00"],
    ];
    // (not found by the earlier version either: the rule under the header hid it then. Passing over rules now lets the title take the
    // "Period" line, with its two dates, for its first row)
    expect(detectHeaderRow(cells)).toBe(4);
  });
});
