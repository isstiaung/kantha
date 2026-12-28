import { describe, expect, it } from "vitest";
import { D } from "@/core/model/decimal";
import { addMonths } from "../bespoke/helpers";
import { countBy, csvToXlsx, fixtureBytes } from "../bespoke/testing";
import { equitylistGrants, vestingSchedule } from "./grants";

const bytes = fixtureBytes("equitylist", "grants_like.csv");
const AS_OF = "2025-06-30";
const parse = (b: Uint8Array = bytes, filename = "grants_like.csv") => equitylistGrants.parse({ filename, bytes: b }, { accountCurrency: "USD", asOf: AS_OF });

describe("vesting schedule", () => {
  it("4y monthly with 1y cliff: 37 tranches, 25% at the cliff, sums to the grant", () => {
    const s = vestingSchedule({ quantity: D(4800), vestingStart: "2022-03-15", cliffMonths: 12, vestingMonths: 48, stepMonths: 1 });
    expect(s).toHaveLength(37);
    expect(s[0]).toMatchObject({ date: "2023-03-15" });
    expect(s[0]!.quantity.toFixed()).toBe("1200");
    expect(s[1]!.quantity.toFixed()).toBe("100");
    expect(s[36]!.date).toBe("2026-03-15");
    expect(s.reduce((n, t) => n.plus(t.quantity), D(0)).toFixed()).toBe("4800");
  });

  it("rounds cumulatively so the last tranche absorbs the remainder", () => {
    const s = vestingSchedule({ quantity: D(1000), vestingStart: "2024-01-31", cliffMonths: 12, vestingMonths: 36, stepMonths: 3 });
    expect(s.map((t) => t.date)).toEqual(["2025-01-31", "2025-04-30", "2025-07-31", "2025-10-31", "2026-01-31", "2026-04-30", "2026-07-31", "2026-10-31", "2027-01-31"]);
    expect(s.reduce((n, t) => n.plus(t.quantity), D(0)).toFixed()).toBe("1000");
    expect(s[0]!.quantity.toFixed()).toBe("333");
  });

  it("vests immediately without a vesting period; addMonths clamps month ends", () => {
    expect(vestingSchedule({ quantity: D(10), vestingStart: "2024-05-01", cliffMonths: 0, vestingMonths: 0, stepMonths: 1 })).toEqual([{ date: "2024-05-01", quantity: D(10) }]);
    expect(addMonths("2024-01-31", 1)).toBe("2024-02-29");
    expect(addMonths("2023-01-31", 1)).toBe("2023-02-28");
    expect(addMonths("2024-11-30", 3)).toBe("2025-02-28");
  });
});

describe("equitylist grants", () => {
  it("emits GRANT rows plus VEST rows up to asOf, skipping cancelled grants", async () => {
    const r = await parse();
    expect(r.warnings).toEqual(['Row 5: grant status "Cancelled"; skipped (phase-2 EXPIRE rows)']);
    expect(countBy(r.rows)).toEqual({ GRANT: 3, VEST: 44 });
    const vested = r.rows.filter((x) => x.type === "VEST").reduce((n, x) => n.plus(x.quantity!), D(0));
    expect(vested.toFixed()).toBe("5550"); // 3900 + 1200 + 450
    expect(r.rows.every((x) => x.currency === "USD")).toBe(true);
    expect(r.rows.every((x) => x.tradeDate <= AS_OF)).toBe(true);
    expect(r.instrumentsSeen).toEqual([{ symbol: "SMPL", name: "Sample Corp" }]);
    expect(r.checkpoints).toEqual([]);
  });

  it("reproduces the first grant exactly, with the full schedule in raw.vesting", async () => {
    const { rows } = await parse();
    const grant = rows[0]!;
    expect(grant).toMatchObject({ tradeDate: "2022-03-15", type: "GRANT", instrumentRef: { symbol: "SMPL", name: "Sample Corp" }, rowIndex: 0 });
    expect(grant.quantity!.toFixed()).toBe("4800");
    expect(grant.price!.toFixed()).toBe("2.5");
    expect(grant.amount.toFixed()).toBe("12000");
    expect(grant.raw).toMatchObject({ grantId: "G-0001", strike: "2.5", strikeCurrency: "USD", expiry: "2032-03-14", vestingStart: "2022-03-15", cliffMonths: "12", vestingMonths: "48", stepMonths: "1", grantType: "ISO" });
    const schedule = JSON.parse(grant.raw.vesting!) as { date: string; quantity: string }[];
    expect(schedule).toHaveLength(37);
    expect(schedule.reduce((n, t) => n + Number(t.quantity), 0)).toBe(4800);
    expect(rows[1]).toMatchObject({ tradeDate: "2023-03-15", type: "VEST", rowIndex: 0 });
    expect(rows[1]!.quantity!.toFixed()).toBe("1200");
    expect(rows[1]!.amount.toFixed()).toBe("3000");
    expect(rows[1]!.raw).toMatchObject({ grantId: "G-0001", tranche: "1/37", vestDate: "2023-03-15" });
    const lastVest1 = rows.filter((x) => x.type === "VEST" && x.raw.grantId === "G-0001").pop()!;
    expect(lastVest1.tradeDate).toBe("2025-06-15");
    const g3 = rows.filter((x) => x.raw.grantId === "G-0003");
    expect(g3.map((x) => x.tradeDate)).toEqual(["2024-09-10", "2024-12-10", "2025-03-10", "2025-06-10"]);
    expect(g3[1]!.quantity!.toFixed()).toBe("150");
  });

  it("uses opts.ticker when the export has no ticker column, defaults asOf to today, reads XLSX", async () => {
    const csv = "Grant ID,Grant Date,Quantity,Strike Price,Strike Currency,Vesting Start,Cliff (Months),Vesting Period (Months),Expiry\nG-9,2020-01-01,100,50,INR,2020-01-01,12,48,2030-01-01\n";
    const r = await equitylistGrants.parse({ filename: "g.xlsx", bytes: csvToXlsx(new TextEncoder().encode(csv)) }, { accountCurrency: "INR", ticker: "PARENT" });
    expect(r.rows[0]!.instrumentRef).toEqual({ symbol: "PARENT", name: "PARENT employee stock options" });
    expect(r.rows[0]!.currency).toBe("INR");
    expect(r.rows.filter((x) => x.type === "VEST")).toHaveLength(37); // fully vested by 2024-01-01
    const noTicker = await equitylistGrants.parse({ filename: "g.csv", bytes: new TextEncoder().encode(csv) }, { accountCurrency: "INR" });
    expect(noTicker.warnings[0]).toMatch(/No ticker column/);
    expect(noTicker.rows[0]!.instrumentRef).toEqual({ name: "Employee stock options" });
  });
});
