// Opt-in: on a COPY of a real database, import a bank deposit summary the way the app does
// (bespoke parser → instrument resolution by deposit number → printed terms applied) and show the
// FD terms and health issues after. Mutates the copy only.
//   DB_COPY=/path/copy.sqlite STATEMENT_FILE=~/Desktop/summary.pdf npx vitest run src/dev/fdSummaryApply.test.ts --reporter=verbose
import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { describe, expect, it } from "vitest";
import { sqliteExecutor } from "@/core/db/testing";
import { createDb } from "@/core/db/drizzle";
import { applyPrintedTerms, rebuildAccrualPrices } from "@/core/fixedincome/book";
import { termsOf } from "@/core/fixedincome/terms";
import { detectAll, instrumentIdLookup, resolveInstruments } from "@/core/importers";
import { dataHealth } from "@/core/reconcile";
import * as repo from "@/core/repo";

const file = process.env.DB_COPY;
const pdf = process.env.STATEMENT_FILE;
const mask = (s: string) => s.replace(/\d{5,}/g, "#");
describe.skipIf(!file || !pdf)("deposit summary on a db copy", () => {
  it("applies printed terms", async () => {
    const exec = sqliteExecutor(file!);
    const db = createDb(exec);
    const path = pdf!.replace(/^~/, process.env.HOME ?? "");
    const bytes = new Uint8Array(readFileSync(path));
    const best = (await detectAll({ filename: basename(path), bytes })).sort((a, b) => b.confidence - a.confidence)[0];
    const out: string[] = [`parser: ${best?.parser.id} (${best?.confidence})`];
    const r = await best!.parser.parse({ filename: basename(path), bytes }, { accountCurrency: "INR" });
    out.push(`seen: ${r.instrumentsSeen.length}, warnings: ${r.warnings.join(" | ")}`);
    const before = new Set((await repo.listInstruments(db)).map((i) => i.id));
    const resolved = await resolveInstruments(db, r.instrumentsSeen, best!.parser.id);
    const lookup = instrumentIdLookup(resolved);
    const byId = new Map([...resolved.values()].map((i) => [i.id, i]));
    for (const s of r.instrumentsSeen) {
      const id = lookup(s);
      const inst = id ? byId.get(id) : undefined;
      if (!inst) continue;
      const existed = before.has(inst.id);
      if (!existed) await rebuildAccrualPrices(db, inst);
      const changed = existed && s.terms ? await applyPrintedTerms(db, inst, s.terms) : false;
      const t = termsOf((await repo.getInstrument(db, inst.id))!);
      out.push(mask(`  ${inst.name.padEnd(28)} ${existed ? "existing" : "NEW"} ${changed ? "terms replaced" : "unchanged"} → rate ${t?.rate.toFixed()} start ${t?.startDate} matures ${t?.maturityDate} principal ${t?.principal.toFixed()}`));
    }
    const issues = await dataHealth(db);
    out.push(`health issues now: ${issues.length}`);
    for (const i of issues) out.push(mask(`  [${i.severity}] ${i.kind}: ${i.title}`));
    console.log(out.join("\n"));
    exec.close();
    expect(r.instrumentsSeen.length).toBeGreaterThan(0);
  });
});
