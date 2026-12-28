// The exchange trading-holiday table: every day a weekday, each year sourced, settlement skipping holidays.
import { describe, expect, it } from "vitest";
import { EXCHANGE_HOLIDAYS, SETTLEMENT_ONLY_HOLIDAYS, isTradingDay, nextTradingDay, settlementDay } from "./exchangeHolidays";

describe("exchange trading holidays", () => {
  it("2015 to 2026 are each listed with their source; every day is a weekday of its own year, in order, once", () => {
    expect(Object.keys(EXCHANGE_HOLIDAYS).map(Number)).toEqual([2015, 2016, 2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024, 2025, 2026]);
    for (const [year, y] of Object.entries(EXCHANGE_HOLIDAYS)) {
      expect(y.source).toMatch(/NSE circular CMTR\d+/);
      expect([...y.days].sort()).toEqual(y.days);
      expect(new Set(y.days).size).toBe(y.days.length);
      for (const d of y.days) {
        expect(d.slice(0, 4)).toBe(year);
        expect([0, 6]).not.toContain(new Date(`${d}T00:00:00Z`).getUTCDay());
      }
    }
  });

  it("a trade settles on the next trading day: past a weekend, past Mahavir Jayanti on Tue 31 Mar 2026, past a day added later in the year", () => {
    expect(nextTradingDay("2026-03-27")).toBe("2026-03-30");
    expect(isTradingDay("2026-03-31")).toBe(false);
    expect(nextTradingDay("2026-03-30")).toBe("2026-04-01");
    // Ram Mandir day, declared on 19 Jan 2024
    expect(nextTradingDay("2024-01-19")).toBe("2024-01-23");
    // Bakri Id 2023 moved from 28 to 29 June: the 28th traded
    expect(isTradingDay("2023-06-28")).toBe(true);
    expect(isTradingDay("2023-06-29")).toBe(false);
    // a year not in the table: weekends only
    expect(nextTradingDay("2027-01-01")).toBe("2027-01-04");
  });

  it("settlement-only holidays are weekdays the exchanges trade, each year sourced", () => {
    for (const [year, y] of Object.entries(SETTLEMENT_ONLY_HOLIDAYS)) {
      expect(y.source).toMatch(/CMPT\d+/);
      for (const d of y.days) {
        expect(d.slice(0, 4)).toBe(year);
        expect(isTradingDay(d)).toBe(true);
      }
    }
    expect(Object.keys(SETTLEMENT_ONLY_HOLIDAYS)).not.toContain("2021");
  });

  it("T+1 from 27 Jan 2023, skipping trading and settlement-only holidays; T+2 before", () => {
    // Mon 30 Mar 2026: Tue 31 Mar is Mahavir Jayanti, Wed 1 Apr annual bank closing: settles Thu 2 Apr
    expect(settlementDay("2026-03-30")).toBe("2026-04-02");
    // Fri 27 Jan 2023, the first T+1 day: settles Mon 30 Jan
    expect(settlementDay("2023-01-27")).toBe("2023-01-30");
    // Wed 25 Jan 2023, the last T+2 day: Thu 26 Jan is Republic Day, so Fri 27 and Mon 30 Jan
    expect(settlementDay("2023-01-25")).toBe("2023-01-30");
    // Thu 29 Sep 2022, T+2 over a weekend: Mon 3 Oct
    expect(settlementDay("2022-09-29")).toBe("2022-10-03");
    // Fri 14 Feb 2020, T+2: Mon 17, Tue 18 (19 Feb Shivaji Jayanti settles nothing but is not reached)
    expect(settlementDay("2020-02-14")).toBe("2020-02-18");
    // Mon 17 Feb 2020, T+2: Tue 18, then 19 Feb (settlement only) is skipped, 20 Feb
    expect(settlementDay("2020-02-17")).toBe("2020-02-20");
  });
});

