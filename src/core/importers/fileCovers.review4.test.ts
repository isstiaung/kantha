// REVIEW 4: the day a file is from is a calendar day where the user is, as `today()` is. Fails as the code
// stands wherever the local zone is ahead of UTC (India): an import between midnight and 05:30 is dated the day before.
import { describe, expect, it } from "vitest";
import { localDate } from "@/core/model/dates";
import { fileDayOf, printedSpan } from "./fileCovers";

describe("REVIEW4 the file's day is the local day it was imported on", () => {
  it("a statement printing 'to 21 Dec', imported at 02:00 on 21 Dec local time, is covered to 21 Dec", () => {
    const importedAt = new Date(2026, 11, 21, 2, 0, 0).toISOString();
    expect(fileDayOf({ params: {}, importedAt })).toBe(localDate(new Date(importedAt)));
    expect(printedSpan({ params: { period: { from: "2026-12-01", to: "2026-12-21" } }, importedAt }, "2026-12-21")).toEqual({ from: "2026-12-01", to: "2026-12-21" });
  });
});
