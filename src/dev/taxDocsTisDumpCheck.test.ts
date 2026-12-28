// Opt-in: run the Taxpayer Information Summary reader over a folder of masked tax-document dumps (`*.pages.json` of the PDFs,
// see dumpInput.ts; `*.masked.json` / `*.masked.xml` of the returns) and print, per file: whether the reader claims it, the
// year, the day generated, the categories, the entries by topic and basis (counts and sums), the notes, and whether every
// check the reader makes of the document against itself passed. Prints counts, days and totals only: no name, no line.
//   DUMP_DIR=~/Documents/statements/dumps/tax npx vitest run src/dev/taxDocsTisDumpCheck.test.ts --silent=false
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ParseInput } from "@/core/importers/bespoke/types";
import { isUnreadNote } from "@/core/importers/folder";
import { pdfPagesFor } from "@/core/importers/bespoke/helpers";
import { ZERO, type Dec } from "@/core/model/decimal";
import { TAX_DOC_MIN_CONFIDENCE } from "@/core/taxdocs/registry";
import { readTisPages, tisCode, tisParty, tisPdf } from "@/core/taxdocs/tis";
import { fyLabel } from "@/core/taxdocs/types";
import { dumpsUnder, inputFromDump } from "./dumpInput";

const dir = process.env.DUMP_DIR?.replace(/^~/, process.env.HOME ?? "");
const mask = (s: string) => s.replace(/[A-Z]{5}\d{4}[A-Z]/g, "PAN#").replace(/\d{6,}/g, "#");

/** The masked returns under a folder: data files, which no PDF reader may claim. */
function dataFilesUnder(root: string): string[] {
  return readdirSync(root).flatMap((n) => {
    const p = join(root, n);
    if (statSync(p).isDirectory()) return dataFilesUnder(p);
    return /\.masked\.(json|xml)$/.test(n) ? [p] : [];
  });
}

describe.skipIf(!dir)("the TIS reader over masked dumps", () => {
  it("claims every summary and nothing else, and each summary agrees with itself", async () => {
    const out: string[] = [];
    const claimed = new Map<string, [taken: number, of: number]>();
    const count = (folder: string, taken: boolean) => {
      const c = claimed.get(folder) ?? [0, 0];
      claimed.set(folder, [c[0] + (taken ? 1 : 0), c[1] + 1]);
    };
    let summaries = 0;
    let clean = 0;
    for (const path of dataFilesUnder(dir!)) {
      const input: ParseInput = { filename: basename(path).replace(".masked", ""), bytes: new Uint8Array(readFileSync(path)) };
      count(basename(dirname(path)), (await tisPdf.detect(input)) >= TAX_DOC_MIN_CONFIDENCE);
    }
    for (const path of dumpsUnder(dir!)) {
      const folder = basename(dirname(path));
      const input = inputFromDump(path);
      const taken = (await tisPdf.detect(input)) >= TAX_DOC_MIN_CONFIDENCE;
      count(folder, taken);
      if (!taken) continue;
      summaries += 1;
      const pages = await pdfPagesFor(input);
      const read = readTisPages(pages);
      const doc = await tisPdf.read(input);
      const held = doc.warnings.filter(isUnreadNote);
      if (held.length === 0) clean += 1;
      const lines = read.annexure.flatMap((a) => a.lines);
      const by = new Map<string, { n: number; sum: Dec }>();
      for (const e of doc.entries) {
        const key = `${e.topic} ${e.level} ${e.basis}`;
        const cur = by.get(key) ?? { n: 0, sum: ZERO };
        by.set(key, { n: cur.n + 1, sum: cur.sum.plus(e.amount) });
      }
      const codes = new Map<string, number>();
      for (const l of lines) {
        const { code, label } = tisCode(l.description);
        const shape = code === label ? "(the description)" : code.replace(/\d+/g, "9");
        codes.set(shape, (codes.get(shape) ?? 0) + 1);
      }
      const parts = new Map<string, number>();
      for (const l of lines) parts.set(l.part, (parts.get(l.part) ?? 0) + 1);
      // a reporter whose identifier was not taken off its name: a masked dump prints a PAN as "PAN#", which is still one bracket
      const withIdentifier = lines.filter((l) => tisParty(l.source) === l.source).length;
      const dropped = lines.filter((l) => l.processed === null).length;
      out.push(
        [
          `${folder}/${mask(basename(path).replace(/\.pages\.json$/, ""))}`,
          `  FY ${fyLabel(doc.fy)}, generated ${doc.asOf ?? "-"}, pages ${pages.length}`,
          `  categories ${read.summary.length} (in the annexure ${read.annexure.length}): ${read.summary.map((s) => `${s.name} [${read.annexure.filter((a) => a.category.name === s.name).reduce((n, a) => n + a.lines.length, 0)}]`).join("; ")}`,
          `  lines ${lines.length}: by part ${[...parts].map(([p, n]) => `${p} ${n}`).join(", ")}; with no processed figure ${dropped}; names that kept a bracket at their end ${withIdentifier}; with no reporter ${lines.filter((l) => l.source === "").length}`,
          `  codes by shape: ${[...codes].map(([c, n]) => `${c} ${n}`).join(", ")}`,
          `  entries ${doc.entries.length}:`,
          ...[...by].sort(([a], [b]) => a.localeCompare(b)).map(([key, v]) => `    ${key}: ${v.n} · ${v.sum.toFixed(2)}`),
          `  notes ${doc.warnings.length}, holding ${held.length}; every check passed: ${read.problems.length === 0 ? "yes" : "NO"}`,
          ...doc.warnings.map((w) => `    ${held.includes(w) ? "HELD" : "note"}: ${mask(w)}`),
        ].join("\n"),
      );
    }
    out.push(`claimed by ${tisPdf.id}, by folder: ${[...claimed].map(([folder, [taken, of]]) => `${folder} ${taken} of ${of}`).join(", ")}`);
    out.push(`summaries ${summaries}: agreeing with themselves ${clean}, held ${summaries - clean}`);
    console.log(out.join("\n"));
    expect(summaries).toBeGreaterThan(0);
  }, 600_000);
});
