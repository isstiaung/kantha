// XLSX numeric cells → text.
import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { loadGrid } from "../loadGrid";

function workbook(cells: { v: number; z: string }[]): Uint8Array {
  const ws = XLSX.utils.aoa_to_sheet([["Rate", "Cheque No"], [0, 0]]);
  ws["A2"] = { t: "n", v: cells[0]!.v, z: cells[0]!.z };
  ws["B2"] = { t: "n", v: cells[1]!.v, z: cells[1]!.z };
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Sheet1");
  return new Uint8Array(XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer);
}

describe("numeric cells read as their value, except where the format carries meaning", () => {
  it("a percent-formatted rate stays a percent (9.25%), not the fraction 0.0925 read as a 0.0925% rate", async () => {
    const { grid } = await loadGrid(workbook([{ v: 0.0925, z: "0.00%" }, { v: 123, z: "000000" }]), "holdings.xlsx");
    expect(grid.rows[0]![0]).toMatch(/^9\.25/);
  });
  it("a zero-padded number format keeps its leading zeros (cheque / reference numbers)", async () => {
    const { grid } = await loadGrid(workbook([{ v: 0.0925, z: "0.00%" }, { v: 123, z: "000000" }]), "statement.xlsx");
    expect(grid.rows[0]![1]).toBe("000123");
  });
});
