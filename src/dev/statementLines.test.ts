// Opt-in: dump the grouped text lines of a few pages of a real PDF (digits masked) to see the geometry.
//   STATEMENT_FILE=… STATEMENT_PAGES=2,3 npx vitest run src/dev/statementLines.test.ts --reporter=verbose
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { extractPdfPages } from "@/core/importers";

const file = process.env.STATEMENT_FILE;

describe.skipIf(!file)("statement lines", () => {
  it("dumps lines", async () => {
    const bytes = new Uint8Array(readFileSync(file!));
    const pages = await extractPdfPages(bytes, process.env.STATEMENT_PASSWORD ? { password: process.env.STATEMENT_PASSWORD } : {});
    const want = new Set((process.env.STATEMENT_PAGES ?? "2,3").split(",").map(Number));
    const out: string[] = [`pages: ${pages.length}`];
    for (const page of pages) {
      if (!want.has(page.pageNumber)) continue;
      const items = [...page.items].sort((a, b) => a.y - b.y || a.x - b.x);
      const lines: { y: number; parts: string[] }[] = [];
      for (const it of items) {
        const last = lines[lines.length - 1];
        if (last && Math.abs(it.y - last.y) <= Math.max(1.5, 0.4 * it.fontSize)) last.parts.push(`${it.str}@${Math.round(it.x)}`);
        else lines.push({ y: it.y, parts: [`${it.str}@${Math.round(it.x)}`] });
      }
      out.push(`--- page ${page.pageNumber} (${lines.length} lines, height ${Math.round(page.height)})`);
      for (const l of lines) out.push(`${l.y.toFixed(1).padStart(7)}  ${l.parts.join("  ").replace(/\d{5,}/g, "#")}`);
    }
    console.log(out.join("\n"));
    expect(pages.length).toBeGreaterThan(0);
  });
});
