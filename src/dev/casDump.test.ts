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
import { allLines, pageLines, pdfPagesFor } from "@/core/importers/bespoke/helpers";
import { detectAll } from "@/core/importers/bespoke/registry";
import { isUnreadNote } from "@/core/importers/folder";
import { loadGrid } from "@/core/importers/loadGrid";
import { headerSignatures } from "@/core/importers/presets";

const file = process.env.STATEMENT_FILE;
const out = process.env.DUMP_OUT;
const dir = process.env.STATEMENT_DIR;
const outDir = process.env.DUMP_DIR;

// A line that labels a personal detail: the label as a label ("Mobile No: …", "PAN - …", "Dear …"), so a purchase at "PHONEPE",
// "PANTALOONS" or "AIRTEL MOBILE" is not one.
const PERSONAL = /\b(?:PAN|E-?mail|Mobile|Phone|Address|PIN\s*code|Pincode|Name)\b(?:\s*(?:No\.?|Number|Id))?\s*[:\-]|\b(?:Nominee|Joint\s+Holder|First\s+Holder|Second\s+Holder|Guardian|Dear)\b/i;
/** A piece of such a line that is only a figure or a date ("1,234.50 CR", "12/06/2026", ": 15/08/2023", "June 12", "12 Jun 26"): kept, so a statement's sums can still be checked. */
const FIGURE = /^:?\s*(?:[\d,.\-/ ]+(?:\s?(?:CR|DR|Cr|Dr))?|(?:\d{1,2}[\s\-/]*)?(?:jan|feb|mar|apr|may|jun|jul|aug|sep|sept|oct|nov|dec)[a-z]*\.?(?:[\s\-/,]*\d{1,4}){0,2})$/i;
const PERSONAL_LABEL = /\b(?:PAN|E-?mail|Mobile|Phone|Address|PIN\s*code|Pincode|Name|Nominee|Holder|Guardian|Dear)\b/i;
/**
 * A piece of such a line that is another detail's own label, with or without its value ("Card No: 4000 12XX XXXX 0000",
 * "Statement Date:15/08/2023", "Statement Date"): a statement prints its card number and date beside the name and address.
 */
const OTHER_LABEL = /^([A-Za-z][A-Za-z ./&-]{1,40}?)\s*:\s*\S|^((?:[A-Za-z]+\s+){0,3}(?:Date|No\.?|Number|Period|Limit|Due|Dues|Balance|Amount))\s*:?$/;
const keptOnPersonalLine = (piece: string): boolean => {
  const s = piece.trim();
  if (FIGURE.test(s)) return true;
  const m = OTHER_LABEL.exec(s);
  return m !== null && !PERSONAL_LABEL.test(m[1] ?? m[2] ?? "");
};

export function maskText(s: string): string {
  return s
    .replace(/\b[A-Z]{5}\d{4}[A-Z]\b/g, "PAN#")
    .replace(/\S+@\S+\.\S+/g, "#@#")
    // a long run of digits (an account, a phone, a reference), never an amount printed without commas
    .replace(/(?<![\d,.])\d{6,}(?!\.\d)/g, "#");
}

/** One piece of text of a line, masked: on a line that labels a personal detail only figures and other details' labels stay. */
export const maskPiece = (str: string, personalLine: boolean): string => (personalLine && !keptOnPersonalLine(str) ? "[masked]" : maskText(str));

/** Writes one PDF's masked lines to `to`, and the table the import reads beside it. Throws when the PDF does not open. */
async function dump(path: string, to: string, password: string | undefined): Promise<number> {
  const bytes = new Uint8Array(readFileSync(path));
  const pw = password ? { password } : {};
  const pages = await pdfPagesFor({ filename: path, bytes, ...pw });
  const lines = allLines(pages);
  const text: string[] = [`pages ${pages.length}, lines ${lines.length}`];
  for (const l of lines) {
    const personal = PERSONAL.test(l.text);
    const items = l.items.map((it) => `${Math.round(it.x)}:${maskPiece(it.str, personal)}`).join(" | ");
    text.push(`p${l.page} y=${Math.round(l.y)} ${items}`);
  }
  mkdirSync(dirname(to), { recursive: true });
  writeFileSync(to, text.join("\n") + "\n");
  // The same pieces with their exact places, masked the same way: a reader runs on these as it would on the file itself
  // (src/dev/dumpInput.ts), so its sums can be checked against every real statement without its password.
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const masked = pages.map((page) => {
    const personal = new Set(pageLines(page).filter((l) => PERSONAL.test(l.text)).flatMap((l) => l.items));
    return { pageNumber: page.pageNumber, width: r2(page.width), height: r2(page.height), items: page.items.map((it) => ({ str: maskPiece(it.str, personal.has(it)), x: r2(it.x), y: r2(it.y), width: r2(it.width), fontSize: r2(it.fontSize) })) };
  });
  writeFileSync(to.replace(/\.txt$/, "") + ".pages.json", JSON.stringify(masked));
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
    const byFolder = new Map<string, { read: number; unread: string[]; readers: Map<string, { files: number; held: string[] }> }>();
    for (const path of pdfsUnder(dir!)) {
      const rel = relative(dir!, path);
      const folder = dirname(rel);
      if (!byFolder.has(folder)) byFolder.set(folder, { read: 0, unread: [], readers: new Map() });
      const here = byFolder.get(folder)!;
      let opened = false;
      for (const password of passwords) {
        try {
          await dump(path, join(outDir!, rel.replace(/\.pdf$/i, "") + ".txt"), password);
          opened = true;
          // which of the app's own readers takes the file, and whether what it read reaches the statement's own totals
          let reader = "no reader of its own";
          let held = false;
          try {
            const input = { filename: path, bytes: new Uint8Array(readFileSync(path)), ...(password ? { password } : {}) };
            const best = (await detectAll(input))[0];
            if (best) {
              reader = best.parser.id;
              held = (await best.parser.parse(input, { accountCurrency: "INR" })).warnings.some(isUnreadNote);
            }
          } catch {
            held = true;
          }
          const r = here.readers.get(reader) ?? { files: 0, held: [] };
          r.files += 1;
          if (held) r.held.push(maskText(rel));
          here.readers.set(reader, r);
          break;
        } catch {
          // the next password
        }
      }
      if (opened) here.read += 1;
      else here.unread.push(maskText(rel));
    }
    const summary = [...byFolder].flatMap(([folder, s]) => [
      `${folder}: read ${s.read}, could not open ${s.unread.length}`,
      ...s.unread.map((u) => `    ${u}`),
      ...[...s.readers].flatMap(([id, r]) => [`    ${id}: ${r.files}${id === "no reader of its own" ? "" : `, adding up ${r.files - r.held.length}, not adding up ${r.held.length}`}`, ...(id === "no reader of its own" ? [] : r.held.map((h) => `        ${h}`))]),
    ]);
    mkdirSync(outDir!, { recursive: true });
    writeFileSync(join(outDir!, "summary.txt"), summary.join("\n") + "\n");
    expect(byFolder.size).toBeGreaterThan(0);
  }, 1_200_000);
});
