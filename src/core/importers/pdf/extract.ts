// PDF → positioned text. Thin wrapper over pdf.js (via unpdf, which ships a
// worker-free build that runs in Node and the webview alike). Pure: bytes in,
// text items with page coordinates out. Never persists the password.

import { getDocumentProxy } from "unpdf";

/** One run of text as pdf.js emits it, in top-down page coordinates (points). */
export interface PdfTextItem {
  str: string;
  /** Left edge. */
  x: number;
  /** Baseline, measured from the top of the page (pdf.js measures from the bottom; we flip). */
  y: number;
  width: number;
  /** Font size in points, from the text matrix. */
  fontSize: number;
}

export interface PdfPage {
  /** 1-based. */
  pageNumber: number;
  width: number;
  height: number;
  items: PdfTextItem[];
}

export type PdfPasswordReason = "needed" | "incorrect";

/** The file is encrypted: ask the user for the password and call again with it. */
export class PdfPasswordError extends Error {
  readonly reason: PdfPasswordReason;
  constructor(reason: PdfPasswordReason) {
    super(reason === "needed" ? "This PDF is password-protected" : "Wrong PDF password");
    this.name = "PdfPasswordError";
    this.reason = reason;
  }
}

export interface ExtractPdfOptions {
  password?: string;
}

function isPasswordException(e: unknown): e is { name: string; code: number } {
  return typeof e === "object" && e !== null && (e as { name?: unknown }).name === "PasswordException";
}

/**
 * Extract every page's text items with positions. Items are returned in the
 * order pdf.js emits them (content-stream order, not reading order); callers
 * group them into lines by `y`.
 */
/**
 * One parse per file: the import loads the grid, every bespoke parser's `detect` looks at the
 * text, and the chosen parser parses again, all from the same bytes. Keyed by the buffer object
 * and the password; a wrong password is not remembered.
 */
const extracted = new WeakMap<Uint8Array, Map<string, Promise<PdfPage[]>>>();

/**
 * Pages already in hand for these bytes: every reader of them finds these and opens nothing. For a caller that holds a
 * file's text and not the file (a masked layout a reader is fitted to and checked against).
 */
export function primeExtractedPages(bytes: Uint8Array, pages: PdfPage[], password?: string): void {
  extracted.set(bytes, new Map([[password ?? "", Promise.resolve(pages)]]));
}

export function extractPdfPages(bytes: Uint8Array, opts: ExtractPdfOptions = {}): Promise<PdfPage[]> {
  const key = opts.password ?? "";
  let byPassword = extracted.get(bytes);
  if (!byPassword) {
    byPassword = new Map();
    extracted.set(bytes, byPassword);
  }
  const hit = byPassword.get(key);
  if (hit) return hit;
  const p = extractPdfPagesUncached(bytes, opts).catch((e: unknown) => {
    byPassword!.delete(key);
    throw e;
  });
  byPassword.set(key, p);
  return p;
}

async function extractPdfPagesUncached(bytes: Uint8Array, opts: ExtractPdfOptions = {}): Promise<PdfPage[]> {
  let pdf;
  try {
    // pdf.js takes ownership of the buffer it is handed; copy so callers can reuse `bytes` (e.g. to archive the file).
    pdf = await getDocumentProxy(new Uint8Array(bytes), {
      ...(opts.password !== undefined ? { password: opts.password } : {}),
      // Layout text with the viewer disabled: no fonts are rendered, we only need the strings and matrices.
      disableFontFace: true,
    });
  } catch (e) {
    if (isPasswordException(e)) throw new PdfPasswordError(e.code === 2 ? "incorrect" : "needed");
    throw e;
  }
  try {
    const pages: PdfPage[] = [];
    for (let p = 1; p <= pdf.numPages; p++) {
      const page = await pdf.getPage(p);
      const viewport = page.getViewport({ scale: 1 });
      const content = await page.getTextContent();
      const items: PdfTextItem[] = [];
      for (const it of content.items) {
        if (!("str" in it)) continue; // marked-content markers carry no text
        const str = it.str;
        if (str.trim() === "") continue;
        const t = it.transform as number[];
        const a = t[0] ?? 0;
        const b = t[1] ?? 0;
        const c = t[2] ?? 0;
        const d = t[3] ?? 0;
        const e = t[4] ?? 0;
        const f = t[5] ?? 0;
        // Font size is the vertical scale of the text matrix (handles rotated text too).
        const fontSize = Math.hypot(c, d) || Math.hypot(a, b) || it.height || 0;
        items.push({ str, x: e, y: viewport.height - f, width: it.width, fontSize });
      }
      pages.push({ pageNumber: p, width: viewport.width, height: viewport.height, items });
      page.cleanup();
    }
    return pages;
  } finally {
    // Free the parsed document (and the fake worker it runs on).
    await pdf.loadingTask.destroy();
  }
}
