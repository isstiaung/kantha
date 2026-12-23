// What a statement prints about its account (AccountHint): the numbers on a statement's first lines, read the same way for every
// bank and platform. A parser that knows its layout fills its own hints; a column-mapper preset (a bank's flat table) is read
// here from the lines above the table, or from the PDF's first page. Pure TS: no DB, no DOM.

import type { AccountType } from "@/core/model/enums";
import type { AccountHint, ParseInput } from "./bespoke/types";
import { sheetCells, unwrapFormulaText } from "./generic/parseFile";
import { isPdf } from "./loadGrid";
import { extractPdfPages } from "./pdf/extract";
import { pdfPageLines } from "./pdf/table";
import type { Grid } from "./types";

export type { AccountHint };

/** An Indian bank branch code: four letters, a zero, six letters or digits. */
export const IFSC_RE = /\b([A-Z]{4}0[A-Z0-9]{6})\b/;
/** An IFSC where the statement labels it as the account's ("IFSC: …", "IFSC Code : …"); a bare one may be a payee's in a narration. */
const LABELLED_IFSC_RE = /\bIFS(?:C|\s*Code)(?:\s*Code)?\s*(?:No\.?)?\s*[:\-]*\s*([A-Z]{4}0[A-Z0-9]{6})\b/i;
/** A line that starts with a date: the statement's rows have begun, and their narrations name other people's accounts. */
const ROW_START_RE = /^\s*(?:\d{1,2}[/\-.]\d{1,2}[/\-.]\d{2,4}|\d{1,2}[\s-][A-Za-z]{3}[\s-]\d{2,4})\b/;
/**
 * "Account No :- 000000000001234", "A/c No. XXXXXXXX1234", "Account Number: 50100…", "Statement for Account No. 9XXXXXXXXX0001",
 * a card's "Card No: XXXX XXXX XXXX 4321" (groups of four); a date after the number is not part of it.
 */
const ACCOUNT_NO_RE = /\b(?:a\/?c(?:count)?|account|card)\s*(?:no\.?|number|num\.?|#)\s*[:.\-]*\s*([0-9Xx*•]{4,24}(?:\s[0-9Xx*•]{4}(?![0-9Xx*•/\-]))*)/i;
/** A Zerodha client id ("AB1234", "ZW0000"): two letters, then four to six digits. */
const CLIENT_ID_RE = /^[A-Z]{2,3}\d{4,6}$/;

/** The last four digits of a printed (possibly masked) number, or undefined when its tail is masked. */
export function last4Of(printed: string): string | undefined {
  const compact = printed.replace(/[\s-]/g, "");
  if (compact.length < 6) return undefined;
  const m = /(\d{4})$/.exec(compact);
  return m ? m[1] : undefined;
}

/** Account number tail and IFSC from a statement's opening text. */
export function numbersInText(text: string): { last4?: string; ifsc?: string } {
  const out: { last4?: string; ifsc?: string } = {};
  const acc = ACCOUNT_NO_RE.exec(text);
  const tail = acc ? last4Of(acc[1]!) : undefined;
  if (tail) out.last4 = tail;
  const ifsc = LABELLED_IFSC_RE.exec(text);
  if (ifsc) out.ifsc = ifsc[1]!.toUpperCase();
  return out;
}

/** A Zerodha client id the file name carries ("tradebook-AB1234-EQ.csv", "taxpnl-AB1234-2025_2026-Q1-Q4.xlsx"). */
export function clientIdFromFilename(filename: string): string | undefined {
  for (const part of filename.replace(/\.[a-z0-9]+$/i, "").split(/[-_\s.]+/)) if (CLIENT_ID_RE.test(part) && !/^FY\d/.test(part)) return part;
  return undefined;
}

/** A client id printed in a sheet's opening block: a "Client ID" (or "Client Code") cell and the cell beside it. */
export function clientIdFromCells(cells: readonly (readonly string[])[]): string | undefined {
  for (const row of cells.slice(0, 40)) {
    for (let i = 0; i < row.length; i++) {
      const c = (row[i] ?? "").trim();
      const inline = /^client\s*(?:id|code)\s*[:\-]?\s*([A-Z]{2,3}\d{4,6})$/i.exec(c);
      if (inline) return inline[1]!.toUpperCase();
      if (/^client\s*(?:id|code)\s*:?$/i.test(c)) {
        const next = row.slice(i + 1).find((x) => x.trim() !== "")?.trim().toUpperCase();
        if (next && CLIENT_ID_RE.test(next) && !/^FY\d/.test(next)) return next;
      }
    }
  }
  return undefined;
}

/** The lines before a statement's first row (a line starting with a date): what it prints about its own account. */
export function linesBeforeRows(lines: readonly string[]): string[] {
  const firstRow = lines.findIndex((l) => ROW_START_RE.test(l));
  return firstRow < 0 ? [...lines] : lines.slice(0, firstRow);
}

/** The text above a sheet's table (the account block a bank prints first), or a PDF's first page. Never throws for a bad file. */
export async function openingText(input: ParseInput, grid?: Grid): Promise<string> {
  try {
    if (isPdf(input.bytes, input.filename)) {
      const pages = await extractPdfPages(input.bytes, input.password !== undefined ? { password: input.password } : {});
      return linesBeforeRows(pdfPageLines(pages.slice(0, 1)).flat()).join("\n");
    }
    const { cells } = sheetCells(input.bytes, input.filename);
    const upTo = grid ? Math.max(grid.headerRow, 0) : Math.min(cells.length, 15);
    // a CSV cell written as a formula (="0123…", Canara) is its text
    return cells.slice(0, Math.max(upTo, 1)).map((r) => r.map(unwrapFormulaText).join(" ")).join("\n");
  } catch {
    return "";
  }
}

/** The identifiers a hint carries, as `accounts.identifiers` keeps them. */
export function identifiersOf(h: Pick<AccountHint, "last4" | "ifsc" | "demat" | "clientId" | "cardNumbers">): Record<string, string> {
  const out: Record<string, string> = {};
  if (h.last4) out.last4 = h.last4;
  // every number a card has had: a bank's line for an old bill names the number of its day
  if (h.cardNumbers && h.cardNumbers.length > 1) out.card_numbers = h.cardNumbers.join(",");
  if (h.ifsc) out.ifsc = h.ifsc;
  if (h.demat) out.demat = h.demat;
  if (h.clientId) out.client_id = h.clientId;
  return out;
}

/** A hint for a flat statement read by a column-mapper preset: its institution and type, and the numbers above its table. */
export async function presetHints(input: ParseInput, preset: { institution: string; accountType: AccountType }, grid?: Grid): Promise<AccountHint[]> {
  const hint: AccountHint = { institution: preset.institution, accountType: preset.accountType, ...numbersInText(await openingText(input, grid)) };
  return [hint];
}

/** Zerodha's reports: the broker account, with the client id the file name or the sheet's client block carries. */
export function zerodhaHints(input: ParseInput): AccountHint[] {
  let clientId = clientIdFromFilename(input.filename);
  if (!clientId && !isPdf(input.bytes, input.filename)) {
    try {
      clientId = clientIdFromCells(sheetCells(input.bytes, input.filename).cells);
    } catch {
      // a file that cannot be read as a sheet names no client
    }
  }
  return [{ institution: "Zerodha", accountType: "broker", ...(clientId ? { clientId } : {}) }];
}

/** A result with its hints, and the one account's identifiers when the statement covers just one. */
export function withHints<R extends { accountHints?: AccountHint[]; accountIdentifiers?: Record<string, string> }>(result: R, hints: AccountHint[]): R {
  result.accountHints = hints;
  if (hints.length === 1) {
    const ids = identifiersOf(hints[0]!);
    if (Object.keys(ids).length > 0) result.accountIdentifiers = { ...ids, ...(result.accountIdentifiers ?? {}) };
  }
  return result;
}
