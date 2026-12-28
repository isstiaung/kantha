import { describe, expect, it } from "vitest";
import { addDays } from "./dates";

const byCalendar = (s: string, n: number) => {
  const d = new Date(`${s}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

describe("addDays", () => {
  it("agrees with the calendar for every day of five years, forward and back (the quick way inside a month)", () => {
    const start = Date.UTC(2019, 11, 1);
    const wrong: string[] = [];
    for (let i = 0; i < 5 * 366; i++) {
      const s = new Date(start + i * 86_400_000).toISOString().slice(0, 10);
      for (const n of [0, 1, -1, 3, -3, 7, 27, -27, 28, 31, -31, 365, -366]) if (addDays(s, n) !== byCalendar(s, n)) wrong.push(`${s} ${n}`);
    }
    expect(wrong).toEqual([]);
  });
  it("still refuses what is no date", () => {
    expect(() => addDays("2024-13-05", 1)).toThrow();
    expect(() => addDays("", 1)).toThrow();
  });
});
