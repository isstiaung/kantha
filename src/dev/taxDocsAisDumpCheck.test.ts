// Opt-in: run the Annual Information Statement reader over a folder of masked tax-document dumps (`*.pages.json`, see
// dumpInput.ts; a filed return's `*.masked.json` / `*.masked.xml` too) and print, per statement: the year, the day it was
// generated, its entries by topic, basis and level (how many and what they add up to), its blocks by information code (how
// many, their lines Active and not), its notes, and whether every check of the statement against itself passed. It also says
// that the reader claims every statement under `ais` and nothing else. Prints counts and sums only: a source's name is
// written "<source>" and a run of six digits or more "#".
//   DUMP_DIR=~/Documents/statements/dumps/tax npx vitest run src/dev/taxDocsAisDumpCheck.test.ts --silent=false
//
// The dump masks more than personal details in places: the two lines under a table heading that has "NAME" in it (a status,
// the next block's heading, the heading of a part). What it hides of the statement's own words is put back here, and only
// here, where another dump of the folder prints the same words at the same place and width; the reader is run on the dump
// as it is and on the dump so restored, and both results are printed when they differ.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { describe, expect, it } from "vitest";
import { primePdfPages } from "@/core/importers/bespoke/helpers";
import type { ParseInput } from "@/core/importers/bespoke/types";
import { isUnreadNote } from "@/core/importers/folder";
import type { PdfPage, PdfTextItem } from "@/core/importers/pdf/extract";
import { ZERO, type Dec } from "@/core/model/decimal";
import { aisPdf } from "@/core/taxdocs/ais";
import { fyLabel, type TaxDoc } from "@/core/taxdocs/types";
import { dumpsUnder, inputFromDump } from "./dumpInput";

const dir = process.env.DUMP_DIR?.replace(/^~/, process.env.HOME ?? "");
const mask = (s: string) => s.replace(/[A-Z]{5}\d{4}[A-Z]/g, "PAN#").replace(/\d{6,}/g, "#");

function dataFilesUnder(root: string): string[] {
  const out: string[] = [];
  for (const n of readdirSync(root).sort()) {
    const p = join(root, n);
    if (statSync(p).isDirectory()) out.push(...dataFilesUnder(p));
    else if (/\.masked\.(json|xml)$/.test(n)) out.push(p);
  }
  return out;
}

const MASKED = "[masked]";
const placeOf = (it: PdfTextItem) => `${it.x.toFixed(0)}|${it.width.toFixed(1)}|${it.fontSize}`;

/** The statement's own words by where and how wide they are printed: a part's heading, a table heading's cells, a status. */
function ownWords(all: readonly PdfPage[][]): Map<string, Set<string>> {
  const words = new Map<string, Set<string>>();
  const add = (it: PdfTextItem) => {
    if (it.str.includes(MASKED) || it.str.trim() === "") return;
    const key = placeOf(it);
    words.set(key, (words.get(key) ?? new Set()).add(it.str));
  };
  for (const pages of all) {
    for (const page of pages) {
      const headingYs = page.items.filter((it) => /^SR\.( NO\.)?$/.test(it.str.trim())).map((it) => it.y);
      for (const it of page.items) {
        const inHeading = headingYs.some((y) => it.y >= y - 1 && it.y <= y + 40) && !/\d/.test(it.str) && it.str === it.str.toUpperCase();
        if (inHeading || /^Part\s+B\d\s*-/.test(it.str) || /^(Active|Inactive)$/.test(it.str.trim())) add(it);
      }
    }
  }
  return words;
}

/** A dump's pages with the statement's own words put back where the dump hides them; how many pieces were put back, by what they are. */
function restored(pages: readonly PdfPage[], words: ReadonlyMap<string, Set<string>>): { pages: PdfPage[]; headings: number; statuses: number; parts: number } {
  const count = { headings: 0, statuses: 0, parts: 0 };
  const out = pages.map((page) => ({
    ...page,
    items: page.items.map((it) => {
      if (it.str.trim() !== MASKED) return it;
      const found = words.get(placeOf(it));
      if (!found || found.size !== 1) return it;
      const str = [...found][0]!;
      if (/^Part\s/.test(str)) count.parts += 1;
      else if (/^(Active|Inactive)$/.test(str)) count.statuses += 1;
      else count.headings += 1;
      return { ...it, str };
    }),
  }));
  return { pages: out, ...count };
}

function inputOf(path: string, pages: PdfPage[], tag: string): ParseInput {
  const input: ParseInput = { filename: path.replace(/\.pages\.json$/, ".pdf"), bytes: new TextEncoder().encode(`%PDF-dump ${tag} ${path}`) };
  primePdfPages(input, pages);
  return input;
}

function describeDoc(doc: TaxDoc): string[] {
  const lines: string[] = [];
  const parties = [...new Set(doc.entries.map((e) => e.party).filter((p): p is string => !!p))].sort((a, b) => b.length - a.length);
  const anonymous = (w: string) => mask(parties.reduce((text, p) => text.split(p).join("<source>"), w));
  const held = doc.warnings.filter(isUnreadNote);
  lines.push(`  FY ${fyLabel(doc.fy)}, generated ${doc.asOf ?? "?"}: entries ${doc.entries.length}, notes ${doc.warnings.length - held.length}, held by ${held.length}: every check ${held.length === 0 ? "passed" : "DID NOT pass"}`);
  const groups = new Map<string, { n: number; sum: Dec; tax: Dec; inactive: number; dated: number }>();
  for (const e of doc.entries) {
    const key = `${e.detail?.part ?? "?"} ${e.topic} ${e.basis} ${e.level}`;
    const g = groups.get(key) ?? { n: 0, sum: ZERO, tax: ZERO, inactive: 0, dated: 0 };
    g.n += 1;
    if (e.inactive) g.inactive += 1;
    else {
      g.sum = g.sum.plus(e.amount);
      g.tax = g.tax.plus(e.tax ?? ZERO);
    }
    if (e.date) g.dated += 1;
    groups.set(key, g);
  }
  for (const [key, g] of [...groups].sort(([a], [b]) => a.localeCompare(b))) lines.push(`    ${key}: ${g.n}${g.inactive ? ` (${g.inactive} inactive, left out of the sum)` : ""}, sum ${g.sum.toFixed(2)}${g.tax.isZero() ? "" : `, tax ${g.tax.toFixed(2)}`}${g.dated ? `, dated ${g.dated}` : ""}`);
  const codes = new Map<string, { blocks: number; active: number; inactive: number; statuses: Set<string>; keys: Set<string> }>();
  for (const e of doc.entries) {
    const key = `${e.detail?.part ?? "?"} ${e.code} [${e.detail?.category ?? "-"}] -> ${e.topic}`;
    const c = codes.get(key) ?? { blocks: 0, active: 0, inactive: 0, statuses: new Set<string>(), keys: new Set<string>() };
    if (e.level === "total") c.blocks += 1;
    else {
      if (e.inactive) c.inactive += 1;
      else c.active += 1;
      if (e.detail?.status) c.statuses.add(e.detail.status);
      for (const k of Object.keys(e.detail ?? {})) c.keys.add(k);
    }
    codes.set(key, c);
  }
  for (const [key, c] of [...codes].sort(([a], [b]) => a.localeCompare(b))) lines.push(`    ${key}: blocks ${c.blocks}, lines active ${c.active}, not active ${c.inactive}; statuses ${[...c.statuses].join("/") || "-"}; kept ${[...c.keys].filter((k) => k !== "part" && k !== "category").join(", ")}`);
  // nothing that says who the person is: a detail never holds a run of digits an account or a folio would be
  const long = new Map<string, number>();
  for (const e of doc.entries) for (const [k, v] of Object.entries(e.detail ?? {})) if (k !== "isin" && /\d{9,}|\[masked\]/.test(v)) long.set(k, (long.get(k) ?? 0) + 1);
  if (long.size > 0) lines.push(`    !! details that keep a long run of digits or a piece the dump masks: ${[...long].map(([k, n]) => `${k} ${n}`).join(", ")}`);
  const masked = doc.entries.filter((e) => /\[masked\]|#/.test(`${e.code} ${e.label} ${e.party ?? ""}`)).length;
  if (masked > 0) lines.push(`    !! ${masked} entries have a code, a label or a source with a piece the dump masks`);
  // a challan's own year against the statement's, and its day against the statement's year
  const challans = doc.entries.filter((e) => e.detail?.part === "B3" && e.level === "item");
  if (challans.length > 0) {
    const own = challans.filter((e) => e.detail?.financialYear === fyLabel(doc.fy)).length;
    const inYear = challans.filter((e) => e.date !== undefined && e.date >= `${doc.fy}-04-01` && e.date <= `${doc.fy + 1}-03-31`).length;
    lines.push(`    B3: ${challans.length} challans; for the statement's own year ${own}, for another year ${challans.length - own}; deposited within the statement's year ${inYear}; minor heads: ${[...new Set(challans.map((e) => `${e.label} -> ${e.topic}`))].join("; ")}`);
  }
  // each block's amount against its lines marked Active, as the reader checks it: to the rupee, or apart by rounding
  const blocks = { n: 0, equal: 0, rounded: 0, apart: new Map<string, number>() };
  for (const [i, total] of doc.entries.entries()) {
    if (total.level !== "total") continue;
    let sum = ZERO;
    for (let k = i + 1; k < doc.entries.length && doc.entries[k]!.level === "item" && doc.entries[k]!.code === total.code; k++) if (!doc.entries[k]!.inactive) sum = sum.plus(doc.entries[k]!.amount);
    blocks.n += 1;
    if (sum.eq(total.amount)) blocks.equal += 1;
    else {
      blocks.rounded += 1;
      blocks.apart.set(total.code, (blocks.apart.get(total.code) ?? 0) + 1);
    }
  }
  lines.push(`    blocks ${blocks.n}: amount equal to its Active lines to the rupee ${blocks.equal}, apart ${blocks.rounded}${blocks.rounded ? ` (${[...blocks.apart].map(([c, n]) => `${c} ${n}`).join(", ")})` : ""}`);
  const labels = new Map<string, Set<string>>();
  for (const e of doc.entries) if (e.level === "total") labels.set(e.code, (labels.get(e.code) ?? new Set()).add(e.label));
  lines.push(`    descriptions: ${[...labels].map(([c, l]) => `${c} = ${[...l].join(" / ")}`).join("; ")}`);
  for (const w of doc.warnings) lines.push(`    ${held.includes(w) ? "HELD" : "note"}: ${anonymous(w)}`);
  return lines;
}

describe.skipIf(!dir)("the AIS reader over masked dumps", () => {
  it("claims every AIS and nothing else, and each agrees with itself", async () => {
    const lines: string[] = [];
    const paths = dumpsUnder(dir!);
    const isAis = (path: string) => basename(dirname(path)) === "ais";
    const dumps = new Map(paths.map((p) => [p, JSON.parse(readFileSync(p, "utf8")) as PdfPage[]]));
    const words = ownWords(paths.filter(isAis).map((p) => dumps.get(p)!));
    const count = { ais: 0, claimed: 0, others: 0, wronglyClaimed: 0, clean: 0, cleanRestored: 0 };
    for (const path of paths) {
      const input = inputFromDump(path);
      const confidence = await aisPdf.detect(input);
      if (!isAis(path)) {
        count.others += 1;
        if (confidence > 0) {
          count.wronglyClaimed += 1;
          lines.push(`${mask(basename(dirname(path)))}/${mask(basename(path))} | CLAIMED though it is no AIS (${confidence})`);
        }
        continue;
      }
      count.ais += 1;
      const name = mask(basename(path).replace(/\.pages\.json$/, ""));
      if (confidence < 0.5) {
        lines.push(`${name} | NOT claimed (${confidence})`);
        continue;
      }
      count.claimed += 1;
      const doc = await aisPdf.read(input);
      const asIs = describeDoc(doc);
      if (!doc.warnings.some(isUnreadNote)) count.clean += 1;
      lines.push(`${name} | pages ${dumps.get(path)!.length} | the dump as it is`, ...asIs);
      const back = restored(dumps.get(path)!, words);
      const again = await aisPdf.read(inputOf(path, back.pages, "restored"));
      if (!again.warnings.some(isUnreadNote)) count.cleanRestored += 1;
      const after = describeDoc(again);
      if (back.headings + back.statuses + back.parts > 0) {
        lines.push(`${name} | with the statement's own words put back where the dump hides them: ${back.parts} part headings, ${back.headings} cells of table headings, ${back.statuses} statuses`);
        if (after.join("\n") !== asIs.join("\n")) lines.push(...after);
        else lines.push("  the same result");
      }
    }
    for (const path of dataFilesUnder(dir!)) {
      count.others += 1;
      const confidence = await aisPdf.detect({ filename: basename(path).replace(/\.masked\./, "."), bytes: new Uint8Array(readFileSync(path)) });
      if (confidence > 0) {
        count.wronglyClaimed += 1;
        lines.push(`${mask(basename(path))} | CLAIMED though it is no AIS (${confidence})`);
      }
    }
    lines.push(`AIS dumps ${count.ais}: claimed ${count.claimed}; every check passed for ${count.clean} as they are, ${count.cleanRestored} with the hidden headings put back. Other tax documents ${count.others}: claimed ${count.wronglyClaimed}`);
    console.log(lines.join("\n"));
    expect(count.ais).toBeGreaterThan(0);
  }, 600_000);
});
