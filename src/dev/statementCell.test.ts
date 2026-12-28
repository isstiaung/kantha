// Opt-in: show how the parsers read one cell of a real PDF's table (char codes, amount, date).
//   STATEMENT_FILE=… STATEMENT_PREFER='[[…]]' STATEMENT_CELL=0,5 npx vitest run src/dev/statementCell.test.ts --reporter=verbose
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parseAmount, parseDate } from "@/core/importers/generic/parse";
import { extractPdfPages } from "@/core/importers/pdf/extract";
import { pdfPagesToRowsDebug } from "@/core/importers/pdf/table";

const file = process.env.STATEMENT_FILE;
describe.skipIf(!file)("statement cell", () => {
  it("prints", async () => {
    const pages = await extractPdfPages(new Uint8Array(readFileSync(file!.replace(/^~/, process.env.HOME ?? ""))));
    const prefer = process.env.STATEMENT_PREFER ? (JSON.parse(process.env.STATEMENT_PREFER) as string[][]) : undefined;
    const dbg = pdfPagesToRowsDebug(pages, prefer ? { preferHeaders: prefer } : {});
    const out: string[] = [];
    for (const spec of (process.env.STATEMENT_CELL ?? "0,0").split(";")) {
      const [r, c] = spec.split(",").map(Number);
      const cell = dbg[r!]?.cells[c!] ?? "";
      out.push(`row ${r} col ${c}: ${JSON.stringify(cell.replace(/\d/g, "#"))} codes ${[...cell].map((ch) => (/\d/.test(ch) ? "d" : ch.charCodeAt(0))).join(" ")} amount=${parseAmount(cell)?.toFixed() !== undefined ? "yes" : "no"} date=${parseDate(cell.trim(), "auto") ?? "no"} isData=${dbg[r!]?.isData}`);
    }
    console.log(out.join("\n"));
    expect(dbg.length).toBeGreaterThan(0);
  });
});
