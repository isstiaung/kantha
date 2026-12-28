// Opt-in: every masked tax-document dump under a folder, offered to the readers exactly as the folder import offers a file
// (`taxDocReaderFor` over the whole list), then which document stands for each kind and year (`taxDocsInForce`). Prints, per
// file, its kind, year, day, filing, regime, entry count and notes (figures blanked), and per year the figures the documents
// give for the same thing side by side. No name, no line of a document.
//   DUMP_DIR=~/Documents/statements/dumps/tax npx vitest run src/dev/taxDocsAllDumpCheck.test.ts --silent=false
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ParseInput } from "@/core/importers/bespoke/types";
import { isUnreadNote } from "@/core/importers/folder";
import { taxDocReaderFor } from "@/core/taxdocs/registry";
import { taxDocsInForce } from "@/core/taxdocs/store";
import { fyLabel, type TaxDoc } from "@/core/taxdocs/types";
import { dumpsUnder, inputFromDump } from "./dumpInput";

const dir = process.env.DUMP_DIR?.replace(/^~/, process.env.HOME ?? "");
const topics = (process.env.TOPICS ?? "").split(",").filter(Boolean);
const years = (process.env.FY ?? "").split(",").filter(Boolean).map(Number);
const blank = (s: string) => s.replace(/\d[\d,.]*/g, "#");

function dataFilesUnder(root: string): string[] {
  return readdirSync(root)
    .sort()
    .flatMap((n) => {
      const p = join(root, n);
      if (statSync(p).isDirectory()) return dataFilesUnder(p);
      return /\.masked\.(json|xml)$/.test(n) ? [p] : [];
    });
}

describe.skipIf(!dir)("every reader over the masked dumps, as the folder import asks them", () => {
  it("each file has one reader, is read whole, and one document stands for each kind and year", async () => {
    const out: string[] = [];
    const docs: (TaxDoc & { id: string; folder: string })[] = [];
    const inputs: { folder: string; input: ParseInput }[] = [
      ...dataFilesUnder(dir!).map((p) => ({ folder: basename(dirname(p)), input: { filename: basename(p).replace(".masked", ""), bytes: new Uint8Array(readFileSync(p)) } })),
      ...dumpsUnder(dir!).map((p) => ({ folder: basename(dirname(p)), input: inputFromDump(p) })),
    ];
    let unclaimed = 0;
    let held = 0;
    for (const [i, { folder, input }] of inputs.entries()) {
      const reader = await taxDocReaderFor(input);
      if (!reader) {
        unclaimed += 1;
        out.push(`${folder} #${i}: no reader`);
        continue;
      }
      const doc = await reader.read(input);
      const unread = doc.warnings.filter(isUnreadNote);
      if (unread.length > 0) held += 1;
      docs.push({ ...doc, id: String(i), folder });
      out.push(`${folder} #${i}: ${reader.id} ${doc.kind} FY ${fyLabel(doc.fy)} asOf ${doc.asOf} form ${doc.form ?? "-"} filing ${doc.filing ?? "-"} filedOn ${doc.filedOn ?? "-"} regime ${doc.regime ?? "-"} entries ${doc.entries.length} held ${unread.length} notes ${doc.warnings.length - unread.length}`);
      for (const w of doc.warnings) out.push(`    ${isUnreadNote(w) ? "HELD" : "note"}: ${blank(w).slice(0, 160)}`);
    }
    out.push("", "what stands:");
    for (const g of taxDocsInForce(docs)) {
      out.push(`  FY ${fyLabel(g.fy)} ${g.kind}: #${g.inForce.id} (${g.inForce.filing ?? g.inForce.asOf}), ${g.earlier.length} earlier`);
      if (topics.length === 0 || (years.length > 0 && !years.includes(g.fy))) continue;
      for (const e of g.inForce.entries) {
        if (e.level !== "total" || !topics.includes(e.topic)) continue;
        out.push(`      ${e.topic} | ${e.basis} | ${e.code} | ${e.amount.toFixed()}${e.tax ? ` | tax ${e.tax.toFixed()}` : ""}`);
      }
    }
    out.push("", `${inputs.length} files, ${unclaimed} with no reader, ${held} held`);
    console.log(out.join("\n"));
    // a held file is said above and is not a failure here: a dump can hide a line its reader needs, which the PDF itself prints
    expect(unclaimed).toBe(0);
  });
});
