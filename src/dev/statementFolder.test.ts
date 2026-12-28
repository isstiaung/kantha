// Opt-in diagnostic: run the real import pipeline over every statement in a folder (one account),
// one line per file, then the statement chain across them. Prints counts, dates and balances only.
//
//   STATEMENT_DIR=~/Documents/statements/banks [STATEMENT_PASSWORD=…] [STATEMENT_TYPE=bank] [STATEMENT_CURRENCY=INR] npx vitest run src/dev/statementFolder.test.ts --reporter=verbose
// Like the app, a bespoke parser that claims the file (confidence ≥ 0.5) is used; else the preset/heuristic path.

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { applyMapping, balanceContinuity, detectAll, loadGrid, suggestMapping, type CanonicalRow } from "@/core/importers";
import { statementChain } from "@/core/importers/chain";
import { headerSignatures, matchBuiltinPreset, toColumnMapping } from "@/core/importers/presets";

const dir = process.env.STATEMENT_DIR;

describe.skipIf(!dir)("statement folder", () => {
  it("parses every file and chains them", async () => {
    const root = dir!.replace(/^~/, process.env.HOME ?? "");
    const accountType = (process.env.STATEMENT_TYPE ?? "bank") as "bank" | "credit_card";
    const accountCurrency = process.env.STATEMENT_CURRENCY ?? "INR";
    const password = process.env.STATEMENT_PASSWORD;
    const names = readdirSync(root)
      .filter((n) => /\.(pdf|xlsx?|csv)$/i.test(n))
      .sort();
    const files: { name: string; rows: CanonicalRow[] }[] = [];
    const out: string[] = [];
    for (const name of names) {
      const bytes = new Uint8Array(readFileSync(join(root, name)));
      try {
        const { grid, kind, warnings: loadWarnings } = await loadGrid(bytes, name, { ...(password ? { password } : {}), pdf: { preferHeaders: headerSignatures(accountType) } });
        const input = { filename: name, bytes, grid, ...(password ? { password } : {}) };
        const best = (await detectAll(input)).filter((d) => d.confidence >= 0.5).sort((a, b) => b.confidence - a.confidence)[0];
        if (best) {
          const r = await best.parser.parse(input, { accountCurrency });
          const c = balanceContinuity(r.rows);
          files.push({ name, rows: r.rows });
          if (process.env.STATEMENT_GREP) {
            const re = new RegExp(process.env.STATEMENT_GREP, "i");
            for (const x of r.rows) if (re.test(x.narration ?? "")) out.push(`    ${x.tradeDate} ${x.type.padEnd(10)} ${x.amount.toFixed().padStart(12)}  ${(x.narration ?? "").replace(/\d/g, "#").replace(/[A-Z][a-z]+/g, "Xx")}`);
          }
          const first = r.rows[0]?.tradeDate ?? "-";
          const last = r.rows[r.rows.length - 1]?.tradeDate ?? "-";
          const flags = [c.breaks.length ? `${c.breaks.length} BREAKS` : "", r.warnings.length ? `${r.warnings.length} warn` : "", r.instrumentsSeen.length ? `${r.instrumentsSeen.length} instruments` : "", r.checkpoints.length ? `ckpts ${r.checkpoints.map((c) => `${c.kind === "balance" ? "bal" : c.instrumentRef?.symbol ?? "?"}=${c.value?.toFixed() ?? "-"}`).join(" ")}` : ""].filter(Boolean).join(", ");
          out.push(`${name.padEnd(26)} ${best.parser.id.padEnd(18)} ${String(r.rows.length).padStart(4)} rows  ${first} → ${last}  ${flags}`);
          for (const b of c.breaks.slice(0, 3)) out.push(`    break row ${b.rowIndex + 1} ${b.tradeDate} delta ${b.delta.toFixed()}`);
          for (const w of r.warnings.slice(0, 3)) out.push(`    warn: ${w.slice(0, 140)}`);
          continue;
        }
        const warnings = loadWarnings;
        const preset = matchBuiltinPreset(grid, { accountType });
        const mapping = preset ? toColumnMapping(preset, grid, "INR") : suggestMapping(grid, { accountType, currency: "INR" });
        const { rows, errors } = applyMapping(grid, mapping, { accountType });
        const c = balanceContinuity(rows);
        files.push({ name, rows });
        const first = rows[0]?.tradeDate ?? "-";
        const last = rows[rows.length - 1]?.tradeDate ?? "-";
        const flags = [errors.length ? `${errors.length} errors` : "", c.breaks.length ? `${c.breaks.length} BREAKS` : "", warnings.length ? `${warnings.length} warn` : "", preset ? "" : "NO PRESET"].filter(Boolean).join(", ");
        out.push(`${name.padEnd(26)} ${kind.padEnd(5)} ${String(rows.length).padStart(4)} rows  ${first} → ${last}  hdr: ${grid.headers.join(" | ").slice(0, 70)}  ${flags}`);
        for (const b of c.breaks.slice(0, 3)) out.push(`    break row ${b.rowIndex + 1} ${b.tradeDate} delta ${b.delta.toFixed()}`);
        for (const w of warnings.slice(0, 2)) out.push(`    warn: ${w.slice(0, 140)}`);
        for (const e of errors.slice(0, 2)) out.push(`    error: ${e.message.slice(0, 140)}`);
      } catch (e) {
        out.push(`${name.padEnd(26)} FAILED: ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    const chain = statementChain(files);
    out.push(`chain: ${chain.links.length} statements, ${chain.links[0]?.from} → ${chain.links[chain.links.length - 1]?.to}, ${chain.breaks.length} break(s)`);
    for (const b of chain.breaks) out.push(`    ${b.before.name} closes ${b.before.closing.toFixed()} on ${b.before.to}; ${b.after.name} opens ${b.after.opening.toFixed()} before ${b.after.from}: delta ${b.delta.toFixed()}${b.overlap ? " (overlap)" : ""}`);
    console.log(out.join("\n"));
    expect(names.length).toBeGreaterThan(0);
  }, 600_000);
});
