// A statement's masked pages (written by src/dev/casDump.test.ts as `<name>.pages.json`) as a file a reader can be handed: the
// pages are put where the PDF helpers look, so `detect` and `parse` run exactly as on the real file, without it or its password.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { primePdfPages } from "@/core/importers/bespoke/helpers";
import type { ParseInput } from "@/core/importers/bespoke/types";
import type { PdfPage } from "@/core/importers/pdf/extract";

export function inputFromDump(pagesJson: string): ParseInput {
  const pages = JSON.parse(readFileSync(pagesJson, "utf8")) as PdfPage[];
  // bytes of its own, so each dump has its own pages (and its own hash); the name ends in .pdf as the real file's does
  const input: ParseInput = { filename: pagesJson.replace(/\.pages\.json$/, ".pdf"), bytes: new TextEncoder().encode(`%PDF-dump ${pagesJson}`) };
  primePdfPages(input, pages);
  return input;
}

/** Every `.pages.json` under a folder, in name order (statement folders name files by date). */
export function dumpsUnder(root: string): string[] {
  const out: string[] = [];
  for (const n of readdirSync(root).sort()) {
    const p = join(root, n);
    if (statSync(p).isDirectory()) out.push(...dumpsUnder(p));
    else if (n.endsWith(".pages.json")) out.push(p);
  }
  return out;
}
