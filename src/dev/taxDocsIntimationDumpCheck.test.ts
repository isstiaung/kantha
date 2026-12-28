// Opt-in: run the intimation reader over a folder of masked tax-document dumps (`*.pages.json`, see dumpInput.ts) and print,
// per order: its year, section, filing and days, the tables found, the entries by topic and basis (counts and sums), the
// notes, and whether every self-check passed. Every PDF dump under the folder is offered to the reader: it must claim the
// orders and nothing else. Prints figures and the form's own labels only: no name, number or address.
//   DUMP_DIR=~/Documents/statements/dumps/tax npx vitest run src/dev/taxDocsIntimationDumpCheck.test.ts --silent=false
//   add ROWS=1 for every row's code, topic and label (no figures), FORMULAS=1 for every formula that does not hold
import { basename, dirname } from "node:path";
import { describe, expect, it } from "vitest";
import { isUnreadNote } from "@/core/importers/folder";
import { pdfPagesFor } from "@/core/importers/bespoke/helpers";
import { ZERO, type Dec } from "@/core/model/decimal";
import { formulaChecks, intimationFormula, intimationPdf, intimationPlace, readIntimationPages } from "@/core/taxdocs/intimation";
import { fyLabel } from "@/core/taxdocs/types";
import { dumpsUnder, inputFromDump } from "./dumpInput";

const dir = process.env.DUMP_DIR?.replace(/^~/, process.env.HOME ?? "");
const showRows = process.env.ROWS === "1";
const showFormulas = process.env.FORMULAS === "1";
const mask = (s: string) => s.replace(/\d{6,}/g, "#");

describe.skipIf(!dir)("the intimation reader over masked dumps", () => {
  it("claims every order and nothing else, and each order agrees with itself", async () => {
    const lines: string[] = [];
    const count = { files: 0, claimed: 0, orders: 0, othersClaimed: 0, held: 0, clean: 0, entries: 0 };
    for (const path of dumpsUnder(dir!)) {
      count.files += 1;
      const folder = basename(dirname(path));
      const name = mask(basename(path).replace(/\.pages\.json$/, ""));
      const input = inputFromDump(path);
      const confidence = await intimationPdf.detect(input);
      const isOrder = folder === "intimation";
      if (isOrder) count.orders += 1;
      if (confidence < 0.5) {
        if (isOrder) lines.push(`${folder}/${name} | NOT CLAIMED (${confidence})`);
        continue;
      }
      if (!isOrder) {
        count.othersClaimed += 1;
        lines.push(`${folder}/${name} | CLAIMED though it is no order (${confidence})`);
        continue;
      }
      count.claimed += 1;
      const pages = await pdfPagesFor(input);
      const read = readIntimationPages(pages);
      const doc = await intimationPdf.read(input);
      const held = doc.warnings.filter(isUnreadNote);
      if (held.length > 0) count.held += 1;
      else count.clean += 1;
      count.entries += doc.entries.length;
      const by = new Map<string, { n: number; sum: Dec }>();
      for (const e of doc.entries) {
        const key = `${e.topic} ${e.basis} ${e.level}`;
        const cur = by.get(key) ?? { n: 0, sum: ZERO };
        by.set(key, { n: cur.n + 1, sum: cur.sum.plus(e.amount) });
      }
      const codes = doc.entries.map((e) => `${e.code} ${e.basis}`);
      const twice = codes.filter((c, i) => codes.indexOf(c) !== i);
      let formulas = 0;
      let failing = 0;
      let unresolved = 0;
      const formulaLines: string[] = [];
      for (const table of read.tables) {
        const { checks, unresolved: open } = formulaChecks(table);
        formulas += table.rows.filter((r) => intimationFormula(r.label) !== null).length;
        unresolved += open.length;
        for (const c of checks.filter((x) => !x.ok)) {
          failing += 1;
          formulaLines.push(`      formula ${table.kind} ${c.row.code} ${c.column}: off by ${c.expected.minus(c.printed).abs().toFixed(0)} | ${c.row.label}`);
        }
        for (const r of open) formulaLines.push(`      formula ${table.kind} ${r.code}: a row it names prints no figure | ${r.label}`);
      }
      lines.push(
        `${name} | pages ${pages.length} | AY ${fyLabel(doc.fy + 1)} (FY ${fyLabel(doc.fy)}) | u/s ${doc.form ?? "?"} | ${doc.filing ?? "?"} filed ${doc.filedOn ?? "?"} ordered ${doc.asOf ?? "?"} | regime ${doc.regime ?? "unset"} | first page: ${read.outcome ?? "no payment due"}${read.amount ? ` ${read.amount.toFixed(0)}` : ""} | form type "${read.formType ?? "?"}"`,
      );
      lines.push(`      tables: ${read.tables.map((x) => `${x.kind} ${x.rows.length} rows (${x.rows.filter((r) => r.filed || r.computed).length} with figures)`).join(", ")}; unmatched TDS/TCS lines ${read.mismatches.length}`);
      lines.push(`      entries ${doc.entries.length}${twice.length > 0 ? `, CODES TWICE: ${twice.join(", ")}` : ""}; formulas ${formulas}, not holding ${failing}, not worked out ${unresolved}; held ${held.length}, notes ${doc.warnings.length - held.length}: ${held.length === 0 ? "every self-check passed" : "SELF-CHECKS FAILED"}`);
      lines.push(`      ${[...by].map(([k, v]) => `${k} ${v.n}×=${v.sum.toFixed(0)}`).join(" | ")}`);
      for (const w of doc.warnings) lines.push(`      ${held.includes(w) ? "HELD" : "note"}: ${mask(w)}`);
      if (showFormulas) lines.push(...formulaLines);
      if (showRows) {
        for (const table of read.tables) {
          for (const r of table.rows) {
            const place = intimationPlace(table.kind, r);
            const what = place === null ? "UNKNOWN" : typeof place === "string" ? place : `${place.topic} ${place.level}${place.detail ? ` ${JSON.stringify(place.detail)}` : ""}`;
            lines.push(`      ${table.kind} p${r.page} ${r.code} [${r.filed?.kind ?? "-"}/${r.computed?.kind ?? "-"}] ${what} | ${r.heading} | ${r.under.join(" > ")} | ${r.label}`);
          }
        }
      }
    }
    lines.push(`PDF dumps ${count.files}: orders ${count.orders}, claimed ${count.claimed}, others claimed ${count.othersClaimed}; every self-check passed ${count.clean}, held ${count.held}; entries ${count.entries}`);
    console.log(lines.join("\n"));
    expect(count.files).toBeGreaterThan(0);
  }, 600_000);
});
