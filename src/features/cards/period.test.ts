import { describe, expect, it } from "vitest";
import { ALL, cardPeriods, openedOn } from "./period";

describe("the days the Cards pages show", () => {
  it("are the period today falls in until one is chosen, never from before the card's first day", () => {
    const { periods, range } = cardPeriods("fy", null, "2025-06-10", "2026-12-31");
    expect(periods.map((p) => p.key)).toEqual(["2025-04-01", "2026-04-01"]);
    expect([range.key, range.from, range.to, range.soFar]).toEqual(["2026-04-01", "2026-04-01", "2026-12-31", true]);
    const first = cardPeriods("fy", "2025-04-01", "2025-06-10", "2026-12-31").range;
    expect([first.from, first.to, first.soFar]).toEqual(["2025-06-10", "2026-03-31", false]);
  });
  it("all time runs from the first day to today, and a month is a month", () => {
    const all = cardPeriods("month", ALL, "2025-06-10", "2026-12-31").range;
    expect([all.key, all.from, all.to, all.period]).toEqual([ALL, "2025-06-10", "2026-12-31", null]);
    const month = cardPeriods("month", "2026-02-01", "2025-06-10", "2026-12-31").range;
    expect([month.from, month.to]).toEqual(["2026-02-01", "2026-02-28"]);
  });
  it("a period chosen elsewhere that this card has none of is its latest period; a card with nothing on any day has today's", () => {
    expect(cardPeriods("fy", "2019-04-01", "2025-06-10", "2026-12-31").range.key).toBe("2026-04-01");
    const none = cardPeriods("fy", null, null, "2026-12-31");
    expect([none.periods.length, none.range.from, none.range.to]).toEqual([1, "2026-12-31", "2026-12-31"]);
    expect(cardPeriods("fy", ALL, null, "2026-12-31").range.from).toBe("2026-12-31");
  });
  it("a card's page opens on the days the list was showing, and on its own start for any other state", () => {
    expect(openedOn({ step: "month", picked: "2026-02-01" })).toEqual({ step: "month", picked: "2026-02-01" });
    expect(openedOn({ step: "year", picked: null })).toEqual({ step: "year", picked: null });
    expect(openedOn({ step: "week" })).toBeNull();
    expect(openedOn({ focus: "abc" })).toBeNull();
    expect(openedOn(null)).toBeNull();
  });
});
