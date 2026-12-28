// Review: re-importing whole-year tradebooks over a partial set. Synthetic rows only.
import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { hashRows, partitionByHash } from "../hash";
import { zerodhaTradebook } from "./tradebook";

const HEADER = ["symbol", "isin", "trade_date", "exchange", "segment", "series", "trade_type", "quantity", "price", "trade_id", "order_id", "order_execution_time"];
const parse = (bytes: Uint8Array, filename: string) => zerodhaTradebook.parse({ filename, bytes }, { accountCurrency: "INR" });

/** A workbook the way a generator writes one: numbers as numeric cells (General format), not as text. */
function numericXlsx(rows: (string | number)[][]): Uint8Array {
  const ws = XLSX.utils.aoa_to_sheet([HEADER, ...rows]);
  const wb = XLSX.utils.book_new();
  XLSX.utils.book_append_sheet(wb, ws, "Tradebook");
  return new Uint8Array(XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer);
}
const toCsv = (rows: (string | number)[][]) => new TextEncoder().encode([HEADER, ...rows].map((r) => r.join(",")).join("\n"));

describe("tradebook review: XLSX numeric cells", () => {
  // Two fills of one order on one day, same quantity and price; 12-digit trade ids that differ in the last digits.
  const rows: (string | number)[][] = [
    ["SAMPLECO", "INE123A01016", "2021-05-03", "BSE", "EQ", "A", "buy", 10, 100.5, 123456789001, 2100000000000001, "2021-05-03T10:00:00"],
    ["SAMPLECO", "INE123A01016", "2021-05-03", "BSE", "EQ", "A", "buy", 10, 100.5, 123456789002, 2100000000000001, "2021-05-03T10:00:01"],
  ];

  it("keeps the trade id that makes each fill unique, as the CSV export does", async () => {
    const xlsx = await parse(numericXlsx(rows), "tradebook.xlsx");
    const csv = await parse(toCsv(rows), "tradebook.csv");
    // SheetJS's formatted text renders a General 12-digit number as "1.23457E+11": both fills read the same id
    expect(xlsx.rows.map((r) => r.raw.trade_id)).toEqual(["123456789001", "123456789002"]);
    expect(xlsx.rows.map((r) => r.narration)).toEqual(csv.rows.map((r) => r.narration));
  });

  it("re-importing the same trades from the other format of the same export is a no-op", async () => {
    const xlsx = await parse(numericXlsx(rows), "tradebook.xlsx");
    const csv = await parse(toCsv(rows), "tradebook.csv");
    const before = new Set(await hashRows("zerodha_tradebook", "acct", csv.rows));
    const part = partitionByHash(xlsx.rows, await hashRows("zerodha_tradebook", "acct", xlsx.rows), before);
    expect(part.fresh).toHaveLength(0);
  });
});
