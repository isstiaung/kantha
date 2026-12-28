import { describe, expect, it } from "vitest";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import { depositAccrual, unpaidIn } from "./accrual";

const sum = (list: readonly { amount: Dec }[]): Dec => list.reduce((acc, s) => acc.plus(s.amount), ZERO);
const byFy = (list: readonly { fy: number; amount: Dec }[]): Record<number, string> => {
  const out: Record<number, Dec> = {};
  for (const s of list) out[s.fy] = (out[s.fy] ?? ZERO).plus(s.amount);
  return Object.fromEntries(Object.entries(out).map(([fy, v]) => [fy, v.toFixed(2)]));
};

describe("a deposit's interest by the year it was earned", () => {
  it("spreads interest paid in one sum at the close over the deposit's life, more in the later years, adding up exactly", () => {
    // 1,00,000 for three years to the day, 24,000 paid at the close
    const d = depositAccrual({ putIn: [{ date: "2022-04-01", amount: D(100000) }], paidBack: [{ date: "2025-04-01", amount: D(100000) }], interest: [{ date: "2025-04-01", amount: D(24000) }] });
    expect(sum(d.shares).toFixed(2)).toBe("24000.00");
    const years = byFy(d.shares);
    // steady growth: 1.24^(1/3) a year, so 7,434 then 7,986 then 8,580 (to the rupee), and a day of the fourth year
    expect(Number(years[2022])).toBeGreaterThan(7400);
    expect(Number(years[2022])).toBeLessThan(7460);
    expect(Number(years[2023])).toBeGreaterThan(Number(years[2022]));
    expect(Number(years[2024])).toBeGreaterThan(Number(years[2023]));
    expect(Number(years[2025] ?? 0)).toBeLessThan(1);
    expect(d.covered).toEqual([{ from: "2022-04-01", to: "2025-04-01" }]);
    expect(d.closedOn).toBe("2025-04-01");
    expect(d.standing.isZero()).toBe(true);
  });

  it("a payment covers the time since the payment before it: interest paid monthly barely moves", () => {
    const d = depositAccrual({
      putIn: [{ date: "2025-01-15", amount: D(120000) }],
      paidBack: [],
      interest: [
        { date: "2025-03-15", amount: D(1500) },
        { date: "2025-04-15", amount: D(800) },
        { date: "2025-05-15", amount: D(800) },
      ],
    });
    expect(sum(d.shares).toFixed(2)).toBe("3100.00");
    const years = byFy(d.shares);
    // of April's 800, the 17 days of 15 to 31 March (of 31) belong to the year before
    expect(Number(years[2024])).toBeGreaterThan(1500 + 430);
    expect(Number(years[2024])).toBeLessThan(1500 + 445);
    expect(d.closedOn).toBeNull();
    expect(d.standing.toFixed(0)).toBe("120000");
  });

  it("money put in part-way grows from its own day: an RD's last instalments earn least", () => {
    const putIn = Array.from({ length: 12 }, (_, i) => ({ date: `2024-${String(i + 1).padStart(2, "0")}-10`, amount: D(10000) }));
    const d = depositAccrual({ putIn, paidBack: [{ date: "2025-01-10", amount: D(120000) }], interest: [{ date: "2025-01-10", amount: D(4500) }] });
    expect(sum(d.shares).toFixed(2)).toBe("4500.00");
    const years = byFy(d.shares);
    // January to March 2024 holds little money for little time: far less than a quarter of the interest
    expect(Number(years[2023])).toBeLessThan(4500 * 0.12);
    expect(Number(years[2023])).toBeGreaterThan(0);
  });

  it("leaves a payment on its own day when nothing was put in before it", () => {
    const d = depositAccrual({ putIn: [], paidBack: [], interest: [{ date: "2025-06-01", amount: D(700) }] });
    expect(d.shares.map((s) => [s.fy, s.amount.toFixed(0)])).toEqual([[2025, "700"]]);
    expect(d.covered).toEqual([]);
    const same = depositAccrual({ putIn: [{ date: "2025-06-01", amount: D(1000) }], paidBack: [], interest: [{ date: "2025-06-01", amount: D(5) }] });
    expect(same.shares.map((s) => [s.fy, s.amount.toFixed(0)])).toEqual([[2025, "5"]]);
  });

  it("says a deposit has nothing paid for a year only while no payment covers any day of it", () => {
    const open = depositAccrual({ putIn: [{ date: "2023-11-06", amount: D(180000) }], paidBack: [], interest: [] });
    expect([2022, 2023, 2024, 2025].map((fy) => unpaidIn(open, fy))).toEqual([false, true, true, true]);
    // once it pays, every year of its life is covered; a year after it closed is not its year at all
    const paid = depositAccrual({ putIn: [{ date: "2023-10-05", amount: D(150000) }], paidBack: [{ date: "2026-04-05", amount: D(150000) }], interest: [{ date: "2026-04-05", amount: D(28417) }] });
    expect([2023, 2024, 2025, 2026, 2027].map((fy) => unpaidIn(paid, fy))).toEqual([false, false, false, false, false]);
    // interest paid yearly: the year after the last payment has nothing yet
    const yearly = depositAccrual({ putIn: [{ date: "2022-11-07", amount: D(30000) }], paidBack: [], interest: [{ date: "2023-11-08", amount: D(1950) }] });
    expect([2022, 2023, 2024].map((fy) => unpaidIn(yearly, fy))).toEqual([false, false, true]);
  });

  it("gives, for a deposit compounded quarterly, what a bank's own accrual reports to within a few rupees", () => {
    // 1,50,000 at 7% from 5 Oct 2023 to 5 Apr 2026, 28,417 paid at the close: a bank that compounds it every quarter and accrues by the day within one has 11,952 for the year to 31 Mar 2026
    const d = depositAccrual({ putIn: [{ date: "2023-10-05", amount: D(150000) }], paidBack: [{ date: "2026-04-05", amount: D(150000) }], interest: [{ date: "2026-04-05", amount: D(28417) }] });
    const years = byFy(d.shares);
    expect(Math.abs(Number(years[2025]) - 11952)).toBeLessThan(10);
    expect(sum(d.shares).toFixed(2)).toBe("28417.00");
  });
});
