// Any supported statement file → Grid. The async front door: PDFs need pdf.js,
// which is async; CSV/XLS go through the synchronous `parseFile`.

import { gridFromCells, parseFile, type ParseFileOptions } from "./generic/parseFile";
import type { Grid } from "./types";
import { extractPdfPages } from "./pdf/extract";
import { pdfPagesToCells, type PdfTableOptions } from "./pdf/table";

export interface LoadGridOptions extends ParseFileOptions {
  /** For encrypted PDFs. Held in memory for the duration of the import only. */
  password?: string;
  pdf?: PdfTableOptions;
}

export interface LoadedGrid {
  grid: Grid;
  kind: "csv" | "sheet" | "pdf";
  warnings: string[];
}

export function isPdf(bytes: Uint8Array, filename: string): boolean {
  if (/\.pdf$/i.test(filename)) return true;
  // "%PDF"
  return bytes[0] === 0x25 && bytes[1] === 0x50 && bytes[2] === 0x44 && bytes[3] === 0x46;
}

/**
 * Parse a statement file of any supported type. Throws `PdfPasswordError` for an
 * encrypted PDF opened without (or with the wrong) password.
 */
export async function loadGrid(bytes: Uint8Array, filename: string, opts: LoadGridOptions = {}): Promise<LoadedGrid> {
  if (isPdf(bytes, filename)) {
    const pages = await extractPdfPages(bytes, opts.password !== undefined ? { password: opts.password } : {});
    const table = pdfPagesToCells(pages, opts.pdf ?? {});
    const headerRow = opts.headerRow ?? table.headerRow;
    return { grid: gridFromCells(table.cells, headerRow), kind: "pdf", warnings: table.warnings };
  }
  const grid = parseFile(bytes, filename, opts);
  const kind = /\.(xls|xlsx|xlsm|xlsb|ods)$/i.test(filename) || grid.sheetNames !== undefined ? "sheet" : "csv";
  return { grid, kind, warnings: [] };
}
