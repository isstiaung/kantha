// Opt-in: write the text lines of a password-protected statement PDF, as the importers see them (each piece of text with
// its x position), to a file, with personal details masked: PAN, long digit runs (DP / client / BO ids, phone numbers),
// e-mail addresses, and lines that name a person or an address. Lets a parser be fitted to a real layout while the
// password stays in the user's own terminal.
//   STATEMENT_FILE=… STATEMENT_PASSWORD=… DUMP_OUT=/path/out.txt npx vitest run src/dev/casDump.test.ts
// A whole folder at once, each PDF tried with no password and then with each one given (one per line):
//   STATEMENT_DIR=… STATEMENT_PASSWORDS=… DUMP_DIR=/path/out npx vitest run src/dev/casDump.test.ts
// A folder's data files (a filed return's .json or .xml) are written too, as `<name>.masked.json` / `.masked.xml`: the structure
// and the figures, with names, addresses and identifiers reduced to their shape (maskData.ts). Every file written is named
// without a PAN, an e-mail address or a long number that the statement's own name carried.
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { allLines, pageLines, pdfPagesFor } from "@/core/importers/bespoke/helpers";
import { detectAll } from "@/core/importers/bespoke/registry";
import { isUnreadNote } from "@/core/importers/folder";
import { loadGrid } from "@/core/importers/loadGrid";
import { headerSignatures } from "@/core/importers/presets";
import { maskFileName, maskJson, maskXml } from "./maskData";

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
    // a PAN wherever it is printed, also run together with digits after it (a download id made of the PAN and a time)
    .replace(/(?<![A-Za-z])[A-Za-z]{5}\d{4}[A-Za-z](?![A-Za-z])/g, "PAN#")
    // a TAN (a deductor's number: four letters, five digits, a letter), standing alone
    .replace(/(?<![A-Za-z0-9])[A-Za-z]{4}\d{5}[A-Za-z](?![A-Za-z0-9])/g, "TAN#")
    .replace(/\S+@\S+\.\S+/g, "#@#")
    // a card number printed in groups ("4000-1234-5678-9010", "4000 1234 5678 9010"), which no long run of digits catches
    .replace(/(?<!\d)\d{4}([- ])\d{4}\1\d{4}\1\d{3,4}(?!\d)/g, "#")
    // a long run of digits (an account, a phone, a reference), never an amount printed without commas
    .replace(/(?<![\d,.])\d{6,}(?!\.\d)/g, "#");
}

/**
 * A piece that reads as a postal address, wherever it is printed: three or more parts between commas, one of them ending in a
 * six-digit PIN code, two of them in words ("12, EXAMPLE ROAD, EXAMPLE NAGAR, 110001, STATE"). An amount with commas has neither.
 */
export function isAddress(s: string): boolean {
  const parts = s.split(",").map((p) => p.trim()).filter((p) => p !== "");
  return parts.length >= 3 && parts.some((p) => /(?:^|[\s\-])\d{3}\s?\d{3}$/.test(p)) && parts.filter((p) => /\p{L}[\p{L}\p{M}]{2,}/u.test(p)).length >= 2;
}

/** One piece of text of a line, masked: on a line that labels a personal detail only figures and other details' labels stay. */
export const maskPiece = (str: string, personalLine: boolean): string => ((personalLine && !keptOnPersonalLine(str)) || isAddress(str) ? "[masked]" : maskText(str));

// A table's heading row that names personal details with no colon ("PAN | Aadhaar Number | Name of Assessee", "Date of Birth |
// Mobile Number | E-mail Address | Address"): the details themselves are on the lines under it.
const HEADING_LABEL = /\b(?:PAN|Aadhaar|Name|Date\s+of\s+Birth|DOB|Mobile|E-?mail|Address)\b/gi;
const BIRTH = /\bDate\s+of\s+Birth\b|\bDOB\b/i;
const A_DAY = /\b\d{1,2}[\s/.\-]+(?:\d{1,2}|[A-Za-z]{3,9})[\s/.\-,]+\d{2,4}\b|\b\d{4}-\d{2}-\d{2}\b/;
// The same labels in Hindi, as a bilingual notice prints them ("नाम : …", "पता : …", "फोन.: …"). No \b here: it knows only Latin letters.
const PERSONAL_HINDI = /(?:^|\s)(?:नाम|पता|फोन|फ़ोन|मोबाइल|ई-?मेल)\.?\s*[:\-]/;
// The same three labels (name, address, phone) as the department's older orders print them: in a legacy Hindi font, whose
// letters come out of the file as Latin-1 characters and not as Hindi. A colon follows, or the number itself.
const LEGACY_NAME = "\u00d9\u00e6\u00d7";
const PERSONAL_LEGACY = new RegExp(`(?:^|\\s)\\$?(?:${LEGACY_NAME}|\u00c2\u00cc\u00e6|\u00c8\u00f4\u00d9)\\S?\\s*(?:[:\\-]|\\d)`);
const labelsPersonal = (text: string): boolean => PERSONAL.test(text) || PERSONAL_HINDI.test(text) || PERSONAL_LEGACY.test(text);
const isHeading = (text: string): boolean => (text.match(HEADING_LABEL) ?? []).length >= 2 && !labelsPersonal(text);
const LINES_UNDER_A_HEADING = 2;
type Placed = { str: string; x: number; width: number };
const placed = (items: readonly object[] | undefined): Placed[] | null => {
  const its = (items ?? []) as Partial<Placed>[];
  return its.length > 0 && its.every((it) => typeof it.str === "string" && typeof it.x === "number" && typeof it.width === "number") ? (its as Placed[]) : null;
};
const isPersonalColumn = (title: string): boolean => PERSONAL_LABEL.test(title) || /\b(?:Aadhaar|Birth|DOB)\b/i.test(title);
/**
 * A table's heading row has a name or PAN among many columns ("Sr. No. | Name (PAN) | Date | Country | Amount | Status"): fewer
 * than half of its pieces label a personal detail. A block of details is headed by personal labels for the most part.
 */
export const isTableHeading = (pieces: readonly { str: string }[]): boolean => pieces.filter((it) => isPersonalColumn(it.str)).length * 2 < pieces.length;
const ALIGNED_WITHIN = 3;
/** A line is a row of a table when more than half of its pieces stand where the heading's do: same left edge, right edge or middle. */
export function isRowOf(heading: readonly Placed[], line: readonly Placed[]): boolean {
  const near = (a: number, b: number) => Math.abs(a - b) <= ALIGNED_WITHIN;
  const aligned = line.filter((it) => heading.some((h) => near(it.x, h.x) || near(it.x + it.width, h.x + h.width) || near(it.x + it.width / 2, h.x + h.width / 2)));
  return aligned.length * 2 > line.length;
}
/** The heading piece a row's piece stands under: the one it overlaps most across the page, else the nearest. */
function columnOf(heading: readonly Placed[], it: Placed): Placed {
  const overlap = (h: Placed) => Math.min(it.x + it.width, h.x + h.width) - Math.max(it.x, h.x);
  return heading.reduce((best, h) => (overlap(h) > overlap(best) ? h : best));
}
const LINE_HEIGHTS_UNDER_A_HEADING = 4;

/**
 * How each line of a page is masked: "personal" for a line that labels a personal detail or sits just under a heading row of
 * such details, "birth" for one under a heading that names a date of birth (a day on it goes too, where a statement's own
 * dates otherwise stay).
 */
export function lineModes(lines: readonly { text: string; y?: number; items?: readonly object[] }[]): ("" | "personal" | "birth")[] {
  const modes: ("" | "personal" | "birth")[] = lines.map((l) => (labelsPersonal(l.text) ? "personal" : ""));
  lines.forEach((l, i) => {
    if (!isHeading(l.text)) return;
    const mode = BIRTH.test(l.text) ? "birth" : "personal";
    // Where the lines have their places on the page, a heading reaches only the lines printed right under it: the first within
    // a few lines' height, the next no further on than two and a half times that step. A page's heading of name and PAN is
    // followed, lower down, by the page's first table, which is no one's detail.
    let step: number | null = null;
    for (let j = i + 1; j <= i + LINES_UNDER_A_HEADING && j < lines.length && !isHeading(lines[j]!.text); j++) {
      const [above, here] = [lines[j - 1]!.y, lines[j]!.y];
      if (above !== undefined && here !== undefined) {
        const gap = here - above;
        if (step === null ? gap > LINE_HEIGHTS_UNDER_A_HEADING * ((l.items?.[0] as { fontSize?: number } | undefined)?.fontSize ?? 12) : gap > 2.5 * step) break;
        step ??= gap;
      }
      // a table's heading reaches its own rows only: the line after a table's last row belongs to what is printed next
      const [head, row] = [placed(l.items), placed(lines[j]!.items)];
      if (head && row && isTableHeading(head) && !isRowOf(head, row)) break;
      if (modes[j] !== "birth") modes[j] = mode;
    }
  });
  return modes;
}

/**
 * Each piece's own mode. Under a table's heading only the pieces that stand under a personal column are masked: a row's day,
 * amount and status are no one's detail. Everywhere else a piece has its line's mode.
 */
export function pieceModes(lines: readonly { text: string; y?: number; items?: readonly object[] }[]): ("" | "personal" | "birth")[][] {
  const modes = lineModes(lines);
  return lines.map((l, i) => {
    const row = placed(l.items);
    const all = (l.items ?? []).map(() => modes[i]!);
    if (modes[i] === "" || labelsPersonal(l.text) || !row) return all;
    for (let j = i - 1; j >= 0 && j >= i - LINES_UNDER_A_HEADING; j--) {
      if (!isHeading(lines[j]!.text)) continue;
      const head = placed(lines[j]!.items);
      if (!head || !isTableHeading(head)) return all;
      return row.map((it) => (isPersonalColumn(columnOf(head, it).str) ? modes[i]! : ""));
    }
    return all;
  });
}

const maskByMode = (str: string, mode: "" | "personal" | "birth"): string => (mode === "birth" && A_DAY.test(str) ? "[masked]" : maskPiece(str, mode !== ""));

// -- What a file prints as a personal detail is masked wherever else the file prints it ---------------------------------------
// A statement repeats its holder's name in page headings, in a letter's opening and inside table cells, with no label beside it;
// the table copy of a page runs lines together. So the details found on the labelled lines are taken out of every other piece.

const NAME_LABEL = new RegExp(`\\b(?:Name|Holder|Nominee|Guardian|Dear)\\b|नाम|${LEGACY_NAME}`, "i");
const LABEL_WORDS = new Set(["pan", "e", "mail", "email", "mobile", "phone", "address", "pin", "code", "pincode", "name", "nominee", "joint", "holder", "first", "second", "guardian", "dear", "no", "number", "id", "of", "assessee", "aadhaar", "date", "birth", "dob", "नाम", "पता", "फोन", "फ़ोन", "मोबाइल"]);
/** A piece that is only a label: it ends in a colon, the next piece opens with one, or every word of it is a label's. */
function isLabel(str: string, next: string | undefined): boolean {
  const s = str.trim();
  if (s.endsWith(":") || (next ?? "").trim().startsWith(":")) return true;
  const words = s.split(/[^\p{L}\p{M}]+/u).filter((w) => w !== "");
  return words.length > 0 && words.every((w) => LABEL_WORDS.has(w.toLowerCase()));
}
const wordsOf = (s: string): string[] => (s.match(/\p{L}[\p{L}\p{M}]*/gu) ?? []).filter((w) => (/^[A-Za-z]+$/.test(w) ? w.length >= 4 : [...w].length >= 3) && !LABEL_WORDS.has(w.toLowerCase()));

/**
 * The personal details a file's labelled lines hold: `whole`, each value as printed (an address line, a day of birth), and
 * `words`, each word of a name (the value beside a name's label, or any value under a heading row that has a name's column).
 */
export function personalValues(lines: readonly { text: string; items: readonly { str: string }[] }[], modes: readonly ("" | "personal" | "birth")[]): { whole: string[]; words: string[] } {
  const whole = new Set<string>();
  const words = new Set<string>();
  lines.forEach((l, i) => {
    const mode = modes[i]!;
    if (mode === "") return;
    // a line under a heading row has no label of its own: the heading above it says whether a name is among its values
    let heading: string | null = null;
    if (!labelsPersonal(l.text)) {
      for (let j = i - 1; j >= 0 && j >= i - LINES_UNDER_A_HEADING && heading === null; j--) {
        if (!isHeading(lines[j]!.text)) continue;
        // A table's heading row with a name or PAN among many columns is followed by the table's rows: their statuses, days
        // and amounts are no one's detail, so nothing of them is carried to the rest of the file. A block of details is
        // headed by personal labels for the most part ("PAN | Aadhaar Number | Name of Assessee").
        if (isTableHeading(lines[j]!.items)) return;
        heading = lines[j]!.text;
      }
      if (heading === null) return;
    }
    let underName = heading !== null && NAME_LABEL.test(heading);
    l.items.forEach((it, k) => {
      if (maskByMode(it.str, mode) !== "[masked]") return;
      // a colon printed as its own piece says nothing of what follows it
      if (!/[\p{L}\d]/u.test(it.str)) return;
      if (heading === null && isLabel(it.str, l.items[k + 1]?.str)) {
        underName = NAME_LABEL.test(it.str);
        return;
      }
      // "Name : A B SAMPLE" in one piece: the label says what the value is
      const colon = it.str.lastIndexOf(":");
      const own = heading === null && colon > 0 ? it.str.slice(0, colon) : null;
      const value = (own === null ? it.str : it.str.slice(colon + 1)).trim();
      if (own !== null) underName = NAME_LABEL.test(own);
      if (value.length >= 5 && /[\p{L}\d]/u.test(value)) whole.add(value);
      if (underName && !A_DAY.test(value)) for (const w of wordsOf(maskText(value))) words.add(w);
    });
  });
  return { whole: [...whole], words: [...words] };
}

// -- Who signed a letter ---------------------------------------------------------------------------------------------------------
// An order ends with its signer's name printed over the designation ("Addl. Director of Income Tax, CPC"), with no label. The
// name is the nearest piece above the designation that stands over it (their spans across the page overlap), a few lines up at
// most, in a few words with no figure and no colon. It is taken out of the whole file, as a labelled name is.
const OFFICER = /\b(?:Director|Commissioner|Officer)\s+of\s+Income[\s-]?Tax\b|\bIncome[\s-]?Tax\s+Officer\b/i;
const LINES_ABOVE_A_DESIGNATION = 3;
export function signerNames(lines: readonly { items: readonly { str: string; x: number; width: number }[] }[]): string[] {
  const out = new Set<string>();
  lines.forEach((l, i) => {
    for (const title of l.items) {
      if (!OFFICER.test(title.str)) continue;
      for (let j = i - 1; j >= 0 && j >= i - LINES_ABOVE_A_DESIGNATION; j--) {
        const over = lines[j]!.items.find((it) => it.x < title.x + title.width && title.x < it.x + it.width && /\p{L}/u.test(it.str));
        if (!over) continue;
        const name = over.str.trim();
        if (!OFFICER.test(name) && !/[\d:]/.test(name) && name.length >= 3 && name.split(/\s+/).length <= 5) out.add(name);
        break;
      }
    }
  });
  return [...out];
}

const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/** Takes those details out of any text: a whole value wherever it stands, a name's word where it stands as a word. */
export function scrubber(found: { whole: readonly string[]; words: readonly string[] }): (s: string) => string {
  const whole = [...found.whole].sort((a, b) => b.length - a.length).map(escapeRe);
  const words = [...found.words].sort((a, b) => b.length - a.length).map(escapeRe);
  const wholeRe = whole.length > 0 ? new RegExp(whole.join("|"), "giu") : null;
  const wordRe = words.length > 0 ? new RegExp(`(?<![\\p{L}\\p{M}])(?:${words.join("|")})(?![\\p{L}\\p{M}])`, "giu") : null;
  return (s) => {
    let out = wholeRe ? s.replace(wholeRe, "[masked]") : s;
    if (wordRe) out = out.replace(wordRe, "[masked]");
    return out;
  };
}

/** Writes one PDF's masked lines to `to`, and the table the import reads beside it. Throws when the PDF does not open. */
async function dump(path: string, to: string, password: string | undefined): Promise<number> {
  const bytes = new Uint8Array(readFileSync(path));
  const pw = password ? { password } : {};
  const pages = await pdfPagesFor({ filename: path, bytes, ...pw });
  // each page's lines with how they are masked; a heading row's reach stops at the page's end
  const byPage = pages.map((page) => {
    const pl = pageLines(page);
    return { page, lines: pl, modes: lineModes(pl), pieces: pieceModes(pl) };
  });
  const lines = allLines(pages);
  // what the labelled lines say is personal is taken out of every piece of the file, the table copy too
  const found = byPage.map(({ lines: pl, modes }) => personalValues(pl, modes));
  const scrub = scrubber({ whole: [...found.flatMap((f) => f.whole), ...byPage.flatMap(({ lines: pl }) => signerNames(pl))], words: found.flatMap((f) => f.words) });
  const text: string[] = [`pages ${pages.length}, lines ${lines.length}`];
  for (const { lines: pl, pieces } of byPage) {
    pl.forEach((l, i) => {
      const items = l.items.map((it, k) => `${Math.round(it.x)}:${scrub(maskByMode(it.str, pieces[i]![k]!))}`).join(" | ");
      text.push(`p${l.page} y=${Math.round(l.y)} ${items}`);
    });
  }
  mkdirSync(dirname(to), { recursive: true });
  writeFileSync(to, text.join("\n") + "\n");
  // The same pieces with their exact places, masked the same way: a reader runs on these as it would on the file itself
  // (src/dev/dumpInput.ts), so its sums can be checked against every real statement without its password.
  const r2 = (n: number) => Math.round(n * 100) / 100;
  const masked = byPage.map(({ page, lines: pl, pieces }) => {
    const modeOf = new Map(pl.flatMap((l, i) => l.items.map((it, k) => [it, pieces[i]![k]!] as const)));
    return { pageNumber: page.pageNumber, width: r2(page.width), height: r2(page.height), items: page.items.map((it) => ({ str: scrub(maskByMode(it.str, modeOf.get(it) ?? "")), x: r2(it.x), y: r2(it.y), width: r2(it.width), fontSize: r2(it.fontSize) })) };
  });
  writeFileSync(to.replace(/\.txt$/, "") + ".pages.json", JSON.stringify(masked));
  // The table as the import reads it (same call as the folder import), masked the same way, beside the lines: lets a
  // reader fix be checked on the real file before anything is imported.
  const rowsOut = to.replace(/\.txt$/, "") + ".rows.txt";
  try {
    const { grid, warnings } = await loadGrid(bytes, path, { pdf: { preferHeaders: headerSignatures() }, ...pw });
    // a table's row runs a page's lines together, so it is masked as a line is: a row that labels a personal detail, or sits
    // under a heading row of them, keeps only its figures and other labels; then the file's personal details go from every cell
    const rowModes = lineModes(grid.rows.map((r) => ({ text: r.join(" ") })));
    const cell = (c: string, mode: "" | "personal" | "birth") => scrub(maskByMode(c, mode));
    const table = [`rows ${grid.rows.length}`, ...warnings.map((w) => `warning: ${cell(w, "")}`), grid.headers.map((h) => cell(h, "")).join(" | "), ...grid.rows.map((r, i) => r.map((c) => cell(c, rowModes[i]!)).join(" | "))];
    writeFileSync(rowsOut, table.join("\n") + "\n");
  } catch (e) {
    writeFileSync(rowsOut, `no table: ${e instanceof Error ? e.message : String(e)}\n`);
  }
  return lines.length;
}

function filesUnder(root: string, kind: RegExp): string[] {
  const found: string[] = [];
  for (const name of readdirSync(root).sort()) {
    const path = join(root, name);
    if (statSync(path).isDirectory()) found.push(...filesUnder(path, kind));
    else if (kind.test(name)) found.push(path);
  }
  return found;
}

/** Where a file's dump goes: its own place under the folder, each part of the name masked, numbered when two names mask to one. */
function namer(): (rel: string) => string {
  const used = new Map<string, number>();
  return (rel) => {
    const masked = rel.replace(/\.[A-Za-z0-9]+$/, "").split("/").map(maskFileName).join("/");
    const n = (used.get(masked) ?? 0) + 1;
    used.set(masked, n);
    return n === 1 ? masked : `${masked} (${n})`;
  };
}

/** Writes a data file's masked copy; false when it is neither JSON nor XML inside. */
function dumpData(path: string, to: string): boolean {
  const text = readFileSync(path, "utf8").replace(/^\uFEFF/, "");
  let outText: string;
  if (/\.json$/i.test(path)) {
    try {
      outText = JSON.stringify(maskJson(JSON.parse(text)), null, 1) + "\n";
    } catch {
      return false;
    }
  } else {
    if (!/^\s*</.test(text)) return false;
    outText = maskXml(text);
  }
  mkdirSync(dirname(to), { recursive: true });
  writeFileSync(to, outText);
  return true;
}

describe.skipIf(!file || !out)("statement dump (masked)", () => {
  it("writes the lines", async () => {
    expect(await dump(file!, out!, process.env.STATEMENT_PASSWORD)).toBeGreaterThan(0);
  }, 120_000);
});

describe.skipIf(!dir || !outDir)("statement dump of a folder (masked)", () => {
  it("writes each PDF's lines and a summary", async () => {
    const passwords = [undefined, ...(process.env.STATEMENT_PASSWORDS ?? "").split("\n").filter((p) => p !== "")];
    const byFolder = new Map<string, { read: number; unread: string[]; data: number; dataUnread: string[]; readers: Map<string, { files: number; held: string[] }> }>();
    const folderOf = (rel: string) => {
      const folder = dirname(rel);
      if (!byFolder.has(folder)) byFolder.set(folder, { read: 0, unread: [], data: 0, dataUnread: [], readers: new Map() });
      return byFolder.get(folder)!;
    };
    const pdfName = namer();
    for (const path of filesUnder(dir!, /\.pdf$/i)) {
      const rel = relative(dir!, path);
      const here = folderOf(rel);
      const to = join(outDir!, pdfName(rel) + ".txt");
      let opened = false;
      for (const password of passwords) {
        try {
          await dump(path, to, password);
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
          if (held) r.held.push(maskFileName(maskText(rel)));
          here.readers.set(reader, r);
          break;
        } catch {
          // the next password
        }
      }
      if (opened) here.read += 1;
      else here.unread.push(maskFileName(maskText(rel)));
    }
    const dataName = namer();
    for (const path of filesUnder(dir!, /\.(?:json|xml)$/i)) {
      const rel = relative(dir!, path);
      const here = folderOf(rel);
      const to = join(outDir!, dataName(rel) + (/\.json$/i.test(path) ? ".masked.json" : ".masked.xml"));
      if (dumpData(path, to)) here.data += 1;
      else here.dataUnread.push(maskFileName(maskText(rel)));
    }
    const summary = [...byFolder].flatMap(([folder, s]) => [
      `${folder}: PDFs read ${s.read}, could not open ${s.unread.length}${s.data + s.dataUnread.length > 0 ? `; JSON and XML files written ${s.data}, not read ${s.dataUnread.length}` : ""}`,
      ...s.unread.map((u) => `    ${u}`),
      ...s.dataUnread.map((u) => `    ${u}`),
      ...[...s.readers].flatMap(([id, r]) => [`    ${id}: ${r.files}${id === "no reader of its own" ? "" : `, adding up ${r.files - r.held.length}, not adding up ${r.held.length}`}`, ...(id === "no reader of its own" ? [] : r.held.map((h) => `        ${h}`))]),
    ]);
    mkdirSync(outDir!, { recursive: true });
    writeFileSync(join(outDir!, "summary.txt"), summary.join("\n") + "\n");
    expect(byFolder.size).toBeGreaterThan(0);
  }, 1_200_000);
});
