// Opt-in: write the text lines of a password-protected statement PDF, as the importers see them (each piece of text with
// its x position), to a file, with personal details masked: PAN, long digit runs (DP / client / BO ids, phone numbers),
// e-mail addresses, and lines that name a person or an address. Lets a parser be fitted to a real layout while the
// password stays in the user's own terminal.
//   STATEMENT_FILE=… STATEMENT_PASSWORD=… DUMP_OUT=/path/out.txt npx vitest run src/dev/casDump.test.ts
// A whole folder at once, each PDF tried with no password and then with each one given (one per line):
//   STATEMENT_DIR=… STATEMENT_PASSWORDS=… DUMP_DIR=/path/out npx vitest run src/dev/casDump.test.ts
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { allLines, pdfPagesFor } from "@/core/importers/bespoke/helpers";
import { loadGrid } from "@/core/importers/loadGrid";
import { headerSignatures } from "@/core/importers/presets";

const file = process.env.STATEMENT_FILE;
const out = process.env.DUMP_OUT;
const dir = process.env.STATEMENT_DIR;
const outDir = process.env.DUMP_DIR;

const PERSONAL = /\b(PAN|E-?mail|Mobile|Phone|Address|Nominee|Name\s*:|Joint\s+Holder|First\s+Holder|Second\s+Holder|Guardian|PIN\s*code|Pincode|Dear\b)/i;

export function maskText(s: string): string {
  return s
    .replace(/\b[A-Z]{5}\d{4}[A-Z]\b/g, "PAN#")
    .replace(/\S+@\S+\.\S+/g, "#@#")
    .replace(/\d{8,}/g, "#");
}

/** Writes one PDF's masked lines to `to`, and the table the import reads beside it. Throws when the PDF does not open. */
async function dump(path: string, to: string, password: string | undefined): Promise<number> {
  const bytes = new Uint8Array(readFileSync(path));
  const pw = password ? { password } : {};
  const pages = await pdfPagesFor({ filename: path, bytes, ...pw });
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
  mkdirSync(dirname(to), { recursive: true });
  writeFileSync(to, text.join("\n") + "\n");
  // The table as the import reads it (same call as the folder import), masked the same way, beside the lines: lets a
  // reader fix be checked on the real file before anything is imported.
  const rowsOut = to.replace(/\.txt$/, "") + ".rows.txt";
  try {
    const { grid, warnings } = await loadGrid(bytes, path, { pdf: { preferHeaders: headerSignatures() }, ...pw });
    const table = [`rows ${grid.rows.length}`, ...warnings.map((w) => `warning: ${w}`), grid.headers.join(" | "), ...grid.rows.map((r) => r.map((c) => maskText(c)).join(" | "))];
    writeFileSync(rowsOut, table.join("\n") + "\n");
  } catch (e) {
    writeFileSync(rowsOut, `no table: ${e instanceof Error ? e.message : String(e)}\n`);
  }
  return lines.length;
}

function pdfsUnder(root: string): string[] {
  const found: string[] = [];
  for (const name of readdirSync(root).sort()) {
    const path = join(root, name);
    if (statSync(path).isDirectory()) found.push(...pdfsUnder(path));
    else if (/\.pdf$/i.test(name)) found.push(path);
  }
  return found;
}

describe.skipIf(!file || !out)("statement dump (masked)", () => {
  it("writes the lines", async () => {
    expect(await dump(file!, out!, process.env.STATEMENT_PASSWORD)).toBeGreaterThan(0);
  }, 120_000);
});

describe.skipIf(!dir || !outDir)("statement dump of a folder (masked)", () => {
  it("writes each PDF's lines and a summary", async () => {
    const passwords = [undefined, ...(process.env.STATEMENT_PASSWORDS ?? "").split("\n").filter((p) => p !== "")];
    const byFolder = new Map<string, { read: number; unread: string[] }>();
    for (const path of pdfsUnder(dir!)) {
      const rel = relative(dir!, path);
      const folder = dirname(rel);
      if (!byFolder.has(folder)) byFolder.set(folder, { read: 0, unread: [] });
      let opened = false;
      for (const password of passwords) {
        try {
          await dump(path, join(outDir!, rel.replace(/\.pdf$/i, "") + ".txt"), password);
          opened = true;
          break;
        } catch {
          // the next password
        }
      }
      if (opened) byFolder.get(folder)!.read += 1;
      else byFolder.get(folder)!.unread.push(maskText(rel));
    }
    const summary = [...byFolder].flatMap(([folder, s]) => [`${folder}: read ${s.read}, could not open ${s.unread.length}`, ...s.unread.map((u) => `    ${u}`)]);
    mkdirSync(outDir!, { recursive: true });
    writeFileSync(join(outDir!, "summary.txt"), summary.join("\n") + "\n");
    expect(byFolder.size).toBeGreaterThan(0);
  }, 1_200_000);
});
