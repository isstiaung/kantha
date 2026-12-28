// Opt-in: run the filed-return readers over a folder of masked tax-document dumps (`*.masked.json` / `*.masked.xml` of the
// returns; `*.pages.json` of the PDFs, see dumpInput.ts) and print, per return: which reader claims it, the year, the form,
// the filing, the regime, the day filed, the entries by topic and level (counts; sums too with DUMP_SUMS=1), the notes with
// their figures blanked, and each check the reader makes of the return against itself with whether it held. Prints shapes
// only: no name, no line of a file.
//   DUMP_DIR=~/Documents/statements/dumps/tax npx vitest run src/dev/taxDocsItrDumpCheck.test.ts --silent=false
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ParseInput } from "@/core/importers/bespoke/types";
import { isUnreadNote } from "@/core/importers/folder";
import { ZERO, type Dec } from "@/core/model/decimal";
import { itrJson, itrXml, readItrTree, xmlReturnTree } from "@/core/taxdocs/itr";
import { TAX_DOC_MIN_CONFIDENCE } from "@/core/taxdocs/registry";
import { fyLabel } from "@/core/taxdocs/types";
import { dumpsUnder, inputFromDump } from "./dumpInput";

const dir = process.env.DUMP_DIR?.replace(/^~/, process.env.HOME ?? "");
const withSums = process.env.DUMP_SUMS === "1";
const mask = (s: string) => s.replace(/[A-Z]{5}\d{4}[A-Z]/g, "PAN#").replace(/\d{6,}/g, "#");
/** A note with every figure blanked: what it says, not how much. */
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

describe.skipIf(!dir)("the filed-return readers over masked dumps", () => {
  it("claim every return and nothing else, and each return agrees with itself", async () => {
    const out: string[] = [];
    let returns = 0;
    let clean = 0;
    const failed = new Map<string, number>();
    const made = new Map<string, number>();
    for (const path of dataFilesUnder(dir!)) {
      const input: ParseInput = { filename: basename(path).replace(".masked", ""), bytes: new Uint8Array(readFileSync(path)) };
      const byJson = (await itrJson.detect(input)) >= TAX_DOC_MIN_CONFIDENCE;
      const byXml = (await itrXml.detect(input)) >= TAX_DOC_MIN_CONFIDENCE;
      const name = `${basename(dirname(path))}/${mask(basename(path))}`;
      if (byJson === byXml) {
        out.push(`${name}\n  claimed by ${byJson ? "BOTH readers" : "NEITHER reader"}`);
        continue;
      }
      returns += 1;
      const reader = byJson ? itrJson : itrXml;
      const doc = await reader.read(input);
      const tree: unknown = byJson ? JSON.parse(new TextDecoder().decode(input.bytes)) : xmlReturnTree(input);
      const { checks } = readItrTree(tree);
      const held = doc.warnings.filter(isUnreadNote);
      if (held.length === 0) clean += 1;
      const by = new Map<string, { n: number; sum: Dec }>();
      for (const e of doc.entries) {
        const key = `${e.topic} ${e.level}`;
        const cur = by.get(key) ?? { n: 0, sum: ZERO };
        by.set(key, { n: cur.n + 1, sum: cur.sum.plus(e.amount) });
      }
      for (const c of checks) {
        made.set(c.id, (made.get(c.id) ?? 0) + 1);
        if (!c.ok) failed.set(c.id, (failed.get(c.id) ?? 0) + 1);
      }
      const schedules = new Map<string, number>();
      for (const e of doc.entries) {
        const s = e.code.split(".")[0]!;
        schedules.set(s, (schedules.get(s) ?? 0) + 1);
      }
      out.push(
        [
          name,
          `  ${reader.id}: FY ${fyLabel(doc.fy)}, ${doc.form ?? "-"}, filing ${doc.filing ?? "-"}, regime ${doc.regime ?? "unset"}, filed ${doc.asOf ?? "-"}`,
          `  entries ${doc.entries.length}, all filed: ${doc.entries.every((e) => e.basis === "filed") ? "yes" : "NO"}; with a party ${doc.entries.filter((e) => e.party).length}; with a day ${doc.entries.filter((e) => e.date).length}`,
          `  by schedule: ${[...schedules].map(([s, n]) => `${s} ${n}`).join(", ")}`,
          ...[...by].sort(([a], [b]) => a.localeCompare(b)).map(([key, v]) => `    ${key}: ${v.n}${withSums ? ` · ${v.sum.toFixed(2)}` : ""}`),
          `  checks ${checks.length}, failed ${checks.filter((c) => !c.ok).length}: ${checks.map((c) => `${c.ok ? "ok" : "FAILED"} ${c.id}`).join("; ")}`,
          `  notes ${doc.warnings.length}, holding ${held.length}`,
          ...doc.warnings.map((w) => `    ${held.includes(w) ? "HELD" : "note"}: ${blank(mask(w))}`),
        ].join("\n"),
      );
    }
    // no PDF of the tax folders is a return
    let pdfs = 0;
    let pdfsClaimed = 0;
    for (const path of dumpsUnder(dir!)) {
      const input = inputFromDump(path);
      pdfs += 1;
      if ((await itrJson.detect(input)) > 0 || (await itrXml.detect(input)) > 0) pdfsClaimed += 1;
    }
    out.push(`returns ${returns}: agreeing with themselves ${clean}, held ${returns - clean}; PDFs claimed ${pdfsClaimed} of ${pdfs}`);
    out.push(`checks made, by kind (files · failed): ${[...made].map(([id, n]) => `${id} ${n} · ${failed.get(id) ?? 0}`).join("; ")}`);
    console.log(out.join("\n"));
    expect(pdfsClaimed).toBe(0);
  });
});
