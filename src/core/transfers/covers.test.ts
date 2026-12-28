import { describe, expect, it } from "vitest";
import type { ImportBatch, Transaction } from "@/core/db/schema";
import { statementCoverage } from "./coverage";

const batch = (id: string, params: Record<string, unknown>): ImportBatch => ({ id, source: "nps_cra_statement", accountId: "nps", filename: `${id}.csv`, sha256: id, storedPath: null, rowCount: 1, params, importedAt: "2026-12-20T10:00:00.000Z" }) as ImportBatch;
const row = (batchId: string, date: string): Transaction => ({ id: `${batchId}-${date}`, accountId: "nps", importBatchId: batchId, tradeDate: date, type: "DEPOSIT", raw: {} }) as unknown as Transaction;

describe("a statement that says the days it covers", () => {
  it("covers them all, though money moved on one day of the year; one that does not say covers the days around its rows", () => {
    const said = statementCoverage([batch("fy17", { covers: { from: "2017-04-01", to: "2018-03-31" } }), batch("fy18", { covers: { from: "2018-04-01", to: "2019-03-31" } })], [row("fy17", "2018-02-09"), row("fy18", "2019-02-11")], []);
    expect(said.get("nps")!.map((s) => [s.from, s.to])).toEqual([["2017-04-01", "2019-03-31"]]);
    const unsaid = statementCoverage([batch("fy17", {}), batch("fy18", {})], [row("fy17", "2018-02-09"), row("fy18", "2019-02-11")], []);
    expect(unsaid.get("nps")!.map((s) => [s.from, s.to])).toEqual([
      ["2018-01-30", "2018-02-19"],
      ["2019-02-01", "2019-02-21"],
    ]);
  });
});
