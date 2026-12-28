// Opt-in: dump the raw pdf.js text items of one page of a real PDF (digits masked) to see how runs are split.
//   STATEMENT_FILE=… STATEMENT_PAGE=2 npx vitest run src/dev/statementItems.test.ts --reporter=verbose
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { extractPdfPages } from "@/core/importers/pdf/extract";

const file = process.env.STATEMENT_FILE;

describe.skipIf(!file)("statement items", () => {
  it("dumps items", async () => {
    const bytes = new Uint8Array(readFileSync(file!.replace(/^~/, process.env.HOME ?? "")));
    const pages = await extractPdfPages(bytes, process.env.STATEMENT_PASSWORD ? { password: process.env.STATEMENT_PASSWORD } : {});
    const n = Number(process.env.STATEMENT_PAGE ?? 2);
    const page = pages[n - 1]!;
    const items = [...page.items].sort((a, b) => a.y - b.y || a.x - b.x);
    console.log(`page ${n}: ${items.length} items\n` + items.map((i) => `${i.y.toFixed(1).padStart(6)} x=${i.x.toFixed(1).padStart(6)} w=${i.width.toFixed(1).padStart(6)} fs=${i.fontSize.toFixed(1)}  ${JSON.stringify(i.str.replace(/\d/g, "#"))}`).join("\n"));
    expect(pages.length).toBeGreaterThan(0);
  });
});
