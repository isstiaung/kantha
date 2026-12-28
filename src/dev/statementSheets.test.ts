// Opt-in: print the sheet names and the first rows of every sheet of a real workbook (digits masked).
//   STATEMENT_FILE=~/x.xlsx [STATEMENT_ROWS=12] npx vitest run src/dev/statementSheets.test.ts --reporter=verbose
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";

const file = process.env.STATEMENT_FILE;
describe.skipIf(!file)("statement sheets", () => {
  it("prints", () => {
    const wb = XLSX.read(new Uint8Array(readFileSync(file!.replace(/^~/, process.env.HOME ?? ""))), { type: "array", raw: false });
    const n = Number(process.env.STATEMENT_ROWS ?? 12);
    const out: string[] = [`sheets: ${wb.SheetNames.join(" | ")}`];
    for (const name of wb.SheetNames) {
      const rows = XLSX.utils.sheet_to_json<unknown[]>(wb.Sheets[name]!, { header: 1, raw: false, defval: "", blankrows: false });
      out.push(`--- ${name} (${rows.length} rows)`);
      for (const r of rows.slice(0, n)) out.push("  " + r.map((c) => String(c).replace(/\d/g, "#")).join(" | ").slice(0, 160));
    }
    console.log(out.join("\n"));
    expect(wb.SheetNames.length).toBeGreaterThan(0);
  });
});
