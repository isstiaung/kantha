// The folder check, before anything goes in. For example, one year's tradebook saved under two
// years' names, so that the second name's year was never downloaded. Synthetic data.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { folderChecks, planFolder, RunPasswords, yearInName, type PlanLine, type ScannedFile } from "./folder";

const HEADER = "symbol,isin,trade_date,exchange,segment,series,trade_type,auction,quantity,price,trade_id,order_id,order_execution_time";
const tradebook = (rows: [date: string, type: "buy" | "sell", qty: number, price: number][]) =>
  new TextEncoder().encode([HEADER, ...rows.map(([d, t, q, p], i) => `SAMPLECO,INE000S01010,${d},NSE,EQ,EQ,${t},false,${q}.000000,${p}.000000,${100 + i},${200 + i},${d}T10:00:00`)].join("\n"));

describe("the folder check", () => {
  it("reads the financial year a file's name says", () => {
    expect(yearInName("tradebook-XX0000-EQ-20-21.csv")).toEqual({ from: "2020-04-01", to: "2021-03-31" });
    expect(yearInName("taxpnl-XX0000-2023_2024-Q1-Q4.xlsx")).toEqual({ from: "2023-04-01", to: "2024-03-31" });
    expect(yearInName("investment-report_FY25-26_Sample_08-11-2026.xlsx")).toEqual({ from: "2025-04-01", to: "2026-03-31" });
    expect(yearInName("ledger-XX0000-26-27-tilldate.xlsx")).toEqual({ from: "2026-04-01", to: "2027-03-31" });
    expect(yearInName("2020-08.pdf")).toBeNull();
    expect(yearInName("hdfc_01Jan2015_TO_12Sep2026.pdf")).toBeNull();
  });

  it("flags one year's tradebook saved under two years' names: the same rows twice, and rows outside the name's year", async () => {
    const { db, close } = await testDb();
    const fy1920 = tradebook([["2019-04-16", "buy", 10, 100], ["2019-12-30", "sell", 5, 120]]);
    const files = new Map<string, Uint8Array>([
      ["tradebook-XX0000-EQ-19-20.csv", fy1920],
      // Console kept the previous dates: the same report again, a byte or two apart
      ["tradebook-XX0000-EQ-20-21.csv", new Uint8Array([...fy1920, 10])],
      ["tradebook-XX0000-EQ-21-22.csv", tradebook([["2022-01-04", "buy", 3, 150]])],
    ]);
    const plan = await planFolder(db, [...files.keys()].map((k) => ({ path: k, relPath: `zerodha/${k}` })), { read: async (p) => files.get(p)!, passwords: new RunPasswords(async () => null) });
    const warn = (name: string) => plan.lines.find((l) => l.file.filename === name)?.warnings ?? [];
    expect(warn("tradebook-XX0000-EQ-19-20.csv").join(" ")).toMatch(/same rows as zerodha\/tradebook-XX0000-EQ-20-21\.csv/);
    expect(warn("tradebook-XX0000-EQ-20-21.csv").join(" ")).toMatch(/same rows as .*EQ-19-20.*its name says FY 2020-21, but it has rows from 16 Apr 2019 to 30 Dec 2019/);
    expect(warn("tradebook-XX0000-EQ-21-22.csv")).toEqual([]);
    close();
  });

  it("flags days no file covers between two files of one report that print their periods", () => {
    const file = (name: string, from: string, to: string): ScannedFile => ({ path: name, relPath: name, filename: name, sha256: name, reader: { kind: "parser", id: "sample_ledger", label: "", parser: {} as never }, hints: [], period: { from, to }, printed: { from, to }, problem: null, rowsKey: name });
    const a = file("ledger-19-20.xlsx", "2019-04-01", "2020-03-31");
    const b = file("ledger-21-22.xlsx", "2021-04-01", "2022-03-31");
    const line = (f: ScannedFile): PlanLine => ({ id: f.sha256, file: f, hint: null, hintKey: "file", target: { kind: "existing", account: { id: "acc" } as never, by: "" }, status: "new", detail: "", order: { source: 0, rank: 0, date: f.period!.from, path: f.relPath, part: 0 } });
    const w = folderChecks([a, b], [line(a), line(b)]);
    expect(w.get(b.sha256)).toEqual(["no statement of this kind covers 1 Apr 2020 to 31 Mar 2021, just before it: is a statement missing?"]);
    expect(w.get(a.sha256)).toBeUndefined();
  });
});
