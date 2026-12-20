// Opt-in: write the text lines of a password-protected statement PDF, as the importers see them (each piece of text with
// its x position), to a file, with personal details masked: PAN, long digit runs (DP / client / BO ids, phone numbers),
// e-mail addresses, and lines that name a person or an address. Lets a parser be fitted to a real layout while the
// password stays in the user's own terminal.
//   STATEMENT_FILE=… STATEMENT_PASSWORD=… DUMP_OUT=/path/out.txt npx vitest run src/dev/casDump.test.ts
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { allLines, pdfPagesFor } from "@/core/importers/bespoke/helpers";
import { loadGrid } from "@/core/importers/loadGrid";
import { headerSignatures } from "@/core/importers/presets";

const file = process.env.STATEMENT_FILE;
const out = process.env.DUMP_OUT;

const PERSONAL = /\b(PAN|E-?mail|Mobile|Phone|Address|Nominee|Name\s*:|Joint\s+Holder|First\s+Holder|Second\s+Holder|Guardian|PIN\s*code|Pincode|Dear\b)/i;

export function maskText(s: string): string {
  return s
    .replace(/\b[A-Z]{5}\d{4}[A-Z]\b/g, "PAN#")
    .replace(/\S+@\S+\.\S+/g, "#@#")
    .replace(/\d{8,}/g, "#");
}

describe.skipIf(!file || !out)("statement dump (masked)", () => {
  it("writes the lines", async () => {
    const bytes = new Uint8Array(readFileSync(file!));
    const pages = await pdfPagesFor({ filename: file!, bytes, ...(process.env.STATEMENT_PASSWORD ? { password: process.env.STATEMENT_PASSWORD } : {}) });
    const lines = allLines(pages);
    const text: string[] = [`pages ${pages.length}, lines ${lines.length}`];
    for (const l of lines) {
      if (PERSONAL.test(l.text)) {
        text.push(`p${l.page} y=${Math.round(l.y)} [masked line]`);
        continue;
      }
      const items = l.items.map((it) => `${Math.round(it.x)}:${maskText(it.str)}`).join(" | ");
      text.push(`p${l.page} y=${Math.round(l.y)} ${items}`);
    }
    writeFileSync(out!, text.join("\n") + "\n");
    // The table as the import reads it (same call as the folder import), masked the same way, beside the lines: lets a
    // reader fix be checked on the real file before anything is imported.
    const rowsOut = out!.replace(/\.txt$/, "") + ".rows.txt";
    try {
      const { grid, warnings } = await loadGrid(bytes, file!, { pdf: { preferHeaders: headerSignatures() }, ...(process.env.STATEMENT_PASSWORD ? { password: process.env.STATEMENT_PASSWORD } : {}) });
      const table = [`rows ${grid.rows.length}`, ...warnings.map((w) => `warning: ${w}`), grid.headers.join(" | "), ...grid.rows.map((r) => r.map((c) => maskText(c)).join(" | "))];
      writeFileSync(rowsOut, table.join("\n") + "\n");
    } catch (e) {
      writeFileSync(rowsOut, `no table: ${e instanceof Error ? e.message : String(e)}\n`);
    }
    expect(lines.length).toBeGreaterThan(0);
  }, 120_000);
});
