import { afterEach, describe, expect, it, vi } from "vitest";
import { addDays, eachMonthEnd, localDate, today } from "./dates";

const tz = process.env.TZ;
afterEach(() => {
  vi.useRealTimers();
  if (tz === undefined) delete process.env.TZ;
  else process.env.TZ = tz;
});

describe("today() is the user's calendar date, not UTC's", () => {
  it("in India at 01:30 on 29 Oct (20:00 UTC on the 28th) it is the 29th", () => {
    process.env.TZ = "Asia/Kolkata";
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-10-28T20:00:00Z"));
    expect(today()).toBe("2026-10-29");
    expect(new Date().toISOString().slice(0, 10)).toBe("2026-10-28"); // what the UTC version said
  });
  it("west of UTC late in the evening it is still the earlier day", () => {
    process.env.TZ = "America/Los_Angeles";
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-01T05:00:00Z"));
    expect(today()).toBe("2026-02-28");
  });
  it("formats a local date with zero padding", () => {
    process.env.TZ = "UTC";
    expect(localDate(new Date("2024-02-05T10:00:00Z"))).toBe("2024-02-05");
  });
  it("date arithmetic on ISO dates stays calendar arithmetic whatever the zone", () => {
    process.env.TZ = "Asia/Kolkata";
    expect(addDays("2024-02-28", 1)).toBe("2024-02-29");
    expect(addDays("2024-03-31", 1)).toBe("2024-04-01");
    expect(eachMonthEnd("2024-01-15", "2024-03-10")).toEqual(["2024-01-31", "2024-02-29", "2024-03-10"]);
  });
});
