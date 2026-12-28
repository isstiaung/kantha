// Opt-in diagnostic: run the real import pipeline over a statement outside the repo and report
// the running-balance check, without committing anything. Prints counts and deltas only.
//
//   STATEMENT_FILE=~/Documents/statements/banks/x.pdf [STATEMENT_PASSWORD=…] npx vitest run src/dev/statementDiagnose.test.ts
//
// Skipped unless STATEMENT_FILE is set, so the normal suite never touches real data.

import { readFileSync } from "node:fs";
import { basename } from "node:path";
import { describe, expect, it } from "vitest";
import { applyMapping, balanceContinuity, loadGrid, openingBalanceFromRows, suggestMapping } from "@/core/importers";
import { headerSignatures, matchBuiltinPreset, toColumnMapping } from "@/core/importers/presets";

const file = process.env.STATEMENT_FILE;

describe.skipIf(!file)("statement diagnose", () => {
  it("parses the file and checks the running balance", async () => {
    const path = file!.replace(/^~/, process.env.HOME ?? "");
    const bytes = new Uint8Array(readFileSync(path));
    const password = process.env.STATEMENT_PASSWORD;
    const { grid, kind, warnings } = await loadGrid(bytes, basename(path), { ...(password ? { password } : {}), pdf: { preferHeaders: headerSignatures("bank") } });
    const preset = matchBuiltinPreset(grid, { accountType: "bank" });
    const mapping = preset ? toColumnMapping(preset, grid, "INR") : suggestMapping(grid, { accountType: "bank", currency: "INR" });
    const { rows, errors } = applyMapping(grid, mapping, { accountType: "bank" });
    const c = balanceContinuity(rows);
    const opening = openingBalanceFromRows(rows);
    const types = new Map<string, number>();
    for (const r of rows) types.set(r.type, (types.get(r.type) ?? 0) + 1);
    console.log(
      [
        `file: ${basename(path)} (${kind}), headers: ${grid.headers.join(" | ")}`,
        `preset: ${preset?.id ?? "none (heuristic)"}; parser warnings: ${warnings.length}`,
        `rows: ${rows.length}, mapping errors: ${errors.length}, first row ${rows[0]?.tradeDate}, last row ${rows[rows.length - 1]?.tradeDate}`,
        `implied opening balance: ${opening?.balance.toFixed() ?? "n/a"} on ${opening?.date ?? "n/a"}`,
        `types: ${[...types.entries()].map(([t, n]) => `${t}=${n}`).join(", ")}`,
        `running balance: ${c.checked} rows checked, ${c.breaks.length} breaks`,
        `narrations ending in a 1-3 letter fragment: ${rows.filter((r) => /\s[A-Z]{1,3}$/.test(r.narration ?? "")).length}; starting with one: ${rows.filter((r) => /^[A-Z]{1,2}\s/.test(r.narration ?? "")).length}`,
        ...c.breaks.slice(0, 10).map((b) => `  break at row ${b.rowIndex + 1} (${b.tradeDate}): delta ${b.delta.toFixed()}`),
        ...(process.env.STATEMENT_SHOW_ROWS ? rows.map((r) => `  row ${r.rowIndex + 1}: ${r.tradeDate} ${r.type.padEnd(10)} amt ${r.amount.toFixed().padStart(12)} bal ${r.balance?.toFixed() ?? "-"} narr ${(r.narration ?? "").replace(/\d/g, "#").slice(0, 28)}`) : []),
        ...(process.env.STATEMENT_SHOW_FRAGMENTS
          ? rows
              .map((r, i) => ({ r, i }))
              .filter(({ r }) => /^[A-Z]{1,2}\s/.test(r.narration ?? ""))
              .slice(0, 20)
              .map(({ r, i }) => `  frag row ${i + 1} ${r.tradeDate} [${rows[i - 1]?.tradeDate}] prev="${(rows[i - 1]?.narration ?? "").replace(/\d{6,}/g, "#")}" this="${(r.narration ?? "").replace(/\d{6,}/g, "#")}"`)
          : []),
        ...warnings.slice(0, 5).map((w) => `  warning: ${w}`),
        ...errors.slice(0, 5).map((e) => `  error row ${e.rowIndex + 1}: ${e.message}`),
      ].join("\n"),
    );
    expect(rows.length).toBeGreaterThan(0);
  });
});
