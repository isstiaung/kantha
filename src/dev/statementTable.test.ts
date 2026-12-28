// Opt-in: run the table builder over a real PDF with header preferences and print the grid (digits masked).
//   STATEMENT_FILE=… STATEMENT_PREFER='[["Date","Txn","Balance"]]' [STATEMENT_ROWS=0,20] npx vitest run src/dev/statementTable.test.ts --reporter=verbose
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { extractPdfPages } from "@/core/importers/pdf/extract";
import { pdfHeaderCandidates, pdfPagesToCells } from "@/core/importers/pdf/table";

const file = process.env.STATEMENT_FILE;

describe.skipIf(!file)("statement table", () => {
  it("prints the grid", async () => {
    const bytes = new Uint8Array(readFileSync(file!.replace(/^~/, process.env.HOME ?? "")));
    const pages = await extractPdfPages(bytes, process.env.STATEMENT_PASSWORD ? { password: process.env.STATEMENT_PASSWORD } : {});
    const prefer = process.env.STATEMENT_PREFER ? (JSON.parse(process.env.STATEMENT_PREFER) as string[][]) : undefined;
    const t = pdfPagesToCells(pages, prefer ? { preferHeaders: prefer } : {});
    if (process.env.STATEMENT_CANDIDATES) {
      pdfHeaderCandidates(pages, prefer ? { preferHeaders: prefer } : {}).forEach((stats, p) => {
        for (const c of stats) console.log(`page ${p + 1} line ${c.i}: ${c.label.replace(/\d/g, "#")} | score ${c.score} rows ${c.dataRows} complete ${c.complete} preferred ${c.preferred} runsToEnd ${c.runsToEnd}`);
      });
    }
    const [from, to] = (process.env.STATEMENT_ROWS ?? "0,20").split(",").map(Number);
    const mask = (c: string) => c.replace(/\d/g, "#");
    console.log(`headerRow ${t.headerRow}, ${t.cells.length} rows, warnings: ${t.warnings.join(" | ")}\nheader: ${(t.cells[t.headerRow ?? 0] ?? []).join(" | ")}\n` + t.cells.slice((t.headerRow ?? 0) + 1 + from!, (t.headerRow ?? 0) + 1 + to!).map((r, i) => `${String(from! + i).padStart(3)}: ${r.map(mask).join(" | ")}`).join("\n"));
    expect(pages.length).toBeGreaterThan(0);
  });
});
