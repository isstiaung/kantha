// Opt-in: run the table builder over the first N pages of a real PDF and print a row range with flags.
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { extractPdfPages, pdfPagesToCells, pdfPagesToRowsDebug } from "@/core/importers";

const file = process.env.STATEMENT_FILE;
describe.skipIf(!file)("statement rows", () => {
  it("prints rows", async () => {
    const pages = await extractPdfPages(new Uint8Array(readFileSync(file!)));
    const n = Number(process.env.STATEMENT_NPAGES ?? 2);
    const t = pdfPagesToCells(pages.slice(0, n));
    const [from, to] = (process.env.STATEMENT_ROWS ?? "0,40").split(",").map(Number);
    const out = [`headerRow ${t.headerRow}, cells ${t.cells.length}, warnings: ${t.warnings.join(" / ")}`];
    for (let i = from!; i < Math.min(to!, t.cells.length); i++) out.push(`${String(i).padStart(4)}: ${t.cells[i]!.map((c) => (c === "" ? "·" : c.replace(/\d{5,}/g, "#"))).join(" | ")}`);
    if (process.env.STATEMENT_FIND) {
      const dbg = pdfPagesToRowsDebug(pages.slice(0, n), process.env.STATEMENT_PREFER ? { preferHeaders: JSON.parse(process.env.STATEMENT_PREFER) as string[][] } : {});
      out.push(`full widths: ${dbg[0]?.full?.map((f) => f.toFixed(1)).join(", ")}`);
      const re = new RegExp(process.env.STATEMENT_FIND);
      dbg.forEach((r, i) => {
        if (!r.cells.some((c) => re.test(c))) return;
        for (const k of [i - 1, i, i + 1]) {
          const d = dbg[k];
          if (!d) continue;
          out.push(`  ${k === i ? "▶" : " "}${String(k).padStart(5)} p${d.page} y${d.y.toFixed(1)} em${d.em.toFixed(1)} ${d.isData ? "DATA" : "text"}${d.wrap ? " wrap" : ""}${d.prefix ? " prefix" : ""}: ${d.cells.map((c, j) => (c === "" ? "·" : `${JSON.stringify(c.replace(/\d{5,}/g, "#"))}[len ${c.length}]${d.leading[j] ? " lead" : ""}`)).join(" | ")}`);
        }
      });
    }
    if (process.env.STATEMENT_FLAGS) {
      const dbg = pdfPagesToRowsDebug(pages.slice(0, n), process.env.STATEMENT_PREFER ? { preferHeaders: JSON.parse(process.env.STATEMENT_PREFER) as string[][] } : {});
      const [f, t2] = process.env.STATEMENT_FLAGS.split(",").map(Number);
      for (let i = f!; i < Math.min(t2!, dbg.length); i++) {
        const r = dbg[i]!;
        out.push(`  raw${String(i).padStart(4)} p${r.page} y${r.y.toFixed(1)} ${r.isData ? "DATA" : "text"}${r.wrap ? " wrap" : ""}${r.prefix ? " prefix" : ""}: ${r.cells.map((c) => (c === "" ? "·" : c.replace(/\d{5,}/g, "#"))).join(" | ")}`);
      }
    }
    console.log(out.join("\n"));
    expect(t.cells.length).toBeGreaterThan(0);
  });
});
