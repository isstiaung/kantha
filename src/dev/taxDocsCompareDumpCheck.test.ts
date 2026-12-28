// Opt-in: the Tax page's "On record and as filed" comparison on a folder of tax documents, read from their masked dumps
// through the registry (as taxDocsAllDumpCheck does), per financial year: which documents stand, the plain facts about them
// and every row with its four columns, differences, reasons and how many lines its breakdown has. With DB_COPY (a COPY of
// the database, opened read-only) the app's own column is filled in too; without it only the documents' columns are.
//   DUMP_DIR=~/Documents/statements/dumps/tax DB_COPY=… npx vitest run src/dev/taxDocsCompareDumpCheck.test.ts --silent=false
//   FY=2024,2023 for some years only
// Shapes only: an amount is printed as two significant digits and a power of ten, a difference as a percentage of the figure
// it is taken from (to the rupee only when it is under ₹10). No names, no codes of a payer, no lines of a document.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, it } from "vitest";
import { buildAnalytics } from "@/core/analytics";
import { allTransferLinks } from "@/core/credits";
import { createDb } from "@/core/db/drizzle";
import { sqliteExecutor } from "@/core/db/testing";
import { isUnreadNote } from "@/core/importers/folder";
import type { ParseInput } from "@/core/importers/bespoke/types";
import type { Dec } from "@/core/model/decimal";
import { loadEngineInput } from "@/core/reconcile/load";
import { capitalGains, investmentIncome, type CapitalGainsReport, type InvestmentIncome } from "@/core/tax";
import { COMPARE_COLUMNS, compareYear, comparedYears, type CompareCell, type ComparedDoc } from "@/core/taxdocs/compare";
import { taxDocReaderFor } from "@/core/taxdocs/registry";
import { fyLabel } from "@/core/taxdocs/types";
import { dumpsUnder, inputFromDump } from "./dumpInput";

const dir = process.env.DUMP_DIR?.replace(/^~/, process.env.HOME ?? "");
const dbCopy = process.env.DB_COPY;
const only = process.env.FY ? new Set(process.env.FY.split(",").map(Number)) : null;

function others(under: string): string[] {
  const out: string[] = [];
  for (const name of readdirSync(under)) {
    const p = join(under, name);
    if (statSync(p).isDirectory()) out.push(...others(p));
    else if (/\.masked\.(json|xml)$/i.test(name)) out.push(p);
  }
  return out;
}

/** An amount's size, never the amount: two significant digits and a power of ten. */
const shape = (d: Dec): string => (d.isZero() ? "0" : d.abs().lt(10) ? d.toFixed(0) : d.toNumber().toExponential(1));
const cell = (c: CompareCell): string =>
  c.amount === null
    ? `-(${c.why}${c.wants ? ":" + c.wants : ""})`
    : `${shape(c.amount)}${c.like ? ` like ${shape(c.like)}` : ""}${c.accepted ? ` accepted ${shape(c.accepted)}` : ""}${c.otherFiling ? " OTHER FILING" : ""}${c.source === "intimation" || c.source === "itr" || c.source === "app" ? "" : ` [${c.source}]`}`;
const pct = (amount: Dec, of: Dec): string => (amount.abs().lt(10) ? `${amount.toFixed(2)}` : of.isZero() ? "all of it" : `${amount.div(of).times(100).toFixed(1)}%`);

describe.skipIf(!dir)("the comparison of the app's figures with the tax documents, on the masked dumps", () => {
  it("prints every year's rows", async () => {
    const docs: ComparedDoc[] = [];
    let held = 0;
    for (const input of [...dumpsUnder(dir!).map(inputFromDump), ...others(dir!).map((p): ParseInput => ({ filename: basename(p).replace(/\.masked(?=\.(json|xml)$)/i, ""), bytes: new Uint8Array(readFileSync(p)) }))]) {
      const reader = await taxDocReaderFor(input);
      if (!reader) continue;
      const doc = await reader.read(input);
      if (doc.warnings.some(isUnreadNote)) held++;
      docs.push({ ...doc, id: String(docs.length).padStart(4, "0") });
    }

    let report: CapitalGainsReport | null = null;
    let income: InvestmentIncome | null = null;
    if (dbCopy) {
      const exec = sqliteExecutor(dbCopy);
      const db = createDb(exec);
      const a = buildAnalytics(await loadEngineInput(db));
      report = capitalGains(a, {});
      income = investmentIncome(a, report, { links: await allTransferLinks(db) });
      exec.close();
    }

    const out = [`${docs.length} documents read (${held} held, compared all the same)${dbCopy ? "; the app's figures from the DB copy" : "; no DB copy: the app's column is empty"}`];
    for (const fy of comparedYears({ income: income?.years ?? [], years: report?.years ?? [], docs })) {
      if (only && !only.has(fy)) continue;
      const y = compareYear(fy, { income: income?.years.find((x) => x.fy === fy) ?? null, year: report?.years.find((x) => x.fy === fy) ?? null, docs, ...(income ? { taxPaid: income.taxPaid } : {}) });
      const standing = Object.values(y.docs)
        .filter((d) => d !== null)
        .map((d) => `${d.kind} ${d.asOf ?? "no day"}${d.form ? " " + d.form : ""}${d.filing ? " " + d.filing : ""}${d.filedOn ? " of the filing of " + d.filedOn : ""}${d.earlier ? ` (+${d.earlier} earlier)` : ""}`);
      out.push("", `FY ${fyLabel(fy)}: ${standing.join(" | ") || "no document"}; computed is of the ${y.computedOf} filing; facts ${JSON.stringify(y.facts.map((f) => Object.values(f).join(" ")))}`);
      for (const r of y.rows) {
        const diffs = r.differences.map((d) => `${d.of}-${d.from} ${r[d.of].amount !== null && (r[d.of] as { against?: Dec }).against !== undefined ? `${shape(d.amount)} against the order's own figure` : pct(d.amount, (r[d.from] as { amount: Dec }).amount)}${d.rounding ? " (rounding)" : ""}`);
        const parts = r.parts.map((p) => `${p.id}${p.section ? ":" + p.section : ""}[${COMPARE_COLUMNS.filter((c) => p[c] !== undefined).map((c) => `${c} ${shape(p[c]!)}`).join(", ")}]`);
        out.push(
          `  ${r.id.padEnd(18)} app ${cell(r.app).padEnd(26)} on record ${cell(r.onRecord).padEnd(30)} filed ${cell(r.filed).padEnd(26)} computed ${cell(r.computed)}`,
          ...(diffs.length ? [`      differences: ${diffs.join("; ")}`] : []),
          ...(r.reasons.length ? [`      reasons: ${r.reasons.map((n) => `${n.code}${n.amount ? " " + shape(n.amount) : ""}${n.count !== undefined ? " x" + n.count : ""}`).join(", ")}`] : []),
          ...(parts.length ? [`      parts: ${parts.join(" ")}`] : []),
          ...(r.reporters || r.appPayers.length ? [`      who: ${r.reporters ? `${r.reporters.lines.length} lines from the ${r.reporters.from}` : "no lines"}; ${r.appPayers.length} payers in the app`] : []),
        );
      }
    }
    console.log(out.join("\n"));
  }, 600_000);
});
