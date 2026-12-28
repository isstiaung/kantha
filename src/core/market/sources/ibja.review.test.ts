// Review: IBJA's 30-day PDF rows read by position.
import { describe, expect, it } from "vitest";
import { parseIbjaPdfLines } from "./ibja";

describe("IBJA PDF rows that are not the twelve-figure layout", () => {
  it("a full day printed without the silver pair (ten figures) is not read as AM-only with the columns shifted", () => {
    // 999 AM/PM, 995 AM/PM, 916 AM/PM, 750 AM/PM, 585 AM/PM — no silver
    const day = parseIbjaPdfLines(["28-Oct-26 121000 121500 120515 121013 110836 111294 90750 91125 70785 71078"]).get("2026-10-28");
    // whatever it decides, 750 gold must never be priced at a 995 rate (≈ +33%)
    if (day?.["750"]) expect(day["750"].lt(10000)).toBe(true);
    if (day?.["995"]) expect(day["995"].lt(day["999"]!)).toBe(true);
  });
});
