// Canara Bank's PPF account statement (NetBanking / ai1 "PPF Statement" PDF). A details block ("Bank Name | CANARA BANK",
// "Module Name | PUBLIC PROVIDENT FUND", "Date Range | From 1-Jan-2020 to 31-Dec-2024", "PPF Account Number - PPF…"), then one
// table: Transaction Date | Transaction ID | Narration | DR or CR | Cheque Number | Cheque Date | Credit Amount | Debit Amount |
// Balance, its header on two lines and repeated on every page, narrations wrapping onto the lines below their row. The table is
// recovered by the generic PDF table reader (pdf/table.ts); this reader names what each line is:
//   - a subscription credit ("ACCOUNT SUBSCRIPTION", "PPF Subscription through Net Banking"): DEPOSIT, money in from the
//     holder's bank (transfer matching links it to the bank's debit);
//   - "PPF interest Paid" credited (each 31 March): INTEREST;
//   - "PPF Penalty": the debit is a FEE; the credit beside it is money paid in to cover it, a DEPOSIT;
//   - anything else: DEPOSIT or WITHDRAWAL by the column its amount is in, with a note naming the line, so the folder import
//     holds the file for import by hand and no line goes in under a guess unseen.
// Every line keeps the balance printed beside it: the statement's start, its closing balance and the running-balance
// check work from those, as for any bank statement. The printed date range is what the file covers (`covers`, like a bank
// statement's period), never a report period that replaces other imports.

import type { IsoDate } from "@/core/model/dates";
import { ZERO, type Dec } from "@/core/model/decimal";
import type { TransactionType } from "@/core/model/enums";
import type { AccountHint, BespokeParser, ParseInput, ParseOptions, ParseResult } from "../bespoke/types";
import { identifiersOf, last4Of } from "../accountHints";
import { parseAmount, parseDate } from "../generic/parse";
import { gridFromCells } from "../generic/parseFile";
import { isPdf } from "../loadGrid";
import { extractPdfPages, PdfPasswordError } from "../pdf/extract";
import { pdfPageLines, pdfPagesToCells } from "../pdf/table";
import { balanceContinuity } from "../toTransactions";
import type { CanonicalRow } from "../types";
import { money as showMoney } from "@/strings/format";

/** The words of the table's header the reader needs, as the table reader names the columns once it joins the header's two lines. */
const SIGNATURE = ["Narration", "DR or CR", "Balance"];
const DATE_RANGE_RE = /Date\s*Range\s*:?\s*From\s+(\d{1,2}-[A-Za-z]{3,9}-\d{4})\s+to\s+(\d{1,2}-[A-Za-z]{3,9}-\d{4})/i;
/** "PPF Account Number - PPF0000098765432": the number may carry the PPF prefix, and a mask. */
const ACCOUNT_RE = /PPF\s+Account\s+(?:Number|No\.?)\s*[-:]?\s*([A-Z]{0,4}[0-9Xx*][0-9Xx*\s-]{3,})/i;

const INTEREST_RE = /\binterest/i;
const SUBSCRIPTION_RE = /subscription/i;
const PENALTY_RE = /\bpenalty/i;

/** The institution a hint names: the plan source of PPF at Canara Bank matches it, so the file finds its PPF account, never the savings one. */
export const CANARA_PPF_INSTITUTION = "Canara Bank PPF";

/** Whether the first page is Canara Bank's PPF statement: the bank, the PPF module or title, and the PPF table. */
export function isCanaraPpfText(text: string): boolean {
  const canara = /\bCanara\s+Bank\b/i.test(text);
  const ppf = /^\s*PPF\s+Statement\s*$/im.test(text) || /Module\s+Name\s*:?\s*PUBLIC\s+PROVIDENT\s+FUND/i.test(text);
  const table = /\bNarration\b/i.test(text) && /\bDR\s+or\s+CR\b/i.test(text) && /\bBalance\b/i.test(text);
  return canara && ppf && table;
}

/** The type of one line by its narration and direction, and whether the reader knows the narration. */
export function ppfLineType(narration: string, credit: boolean): { type: TransactionType; known: boolean } {
  if (PENALTY_RE.test(narration)) return { type: credit ? "DEPOSIT" : "FEE", known: true };
  if (credit && INTEREST_RE.test(narration)) return { type: "INTEREST", known: true };
  if (credit && SUBSCRIPTION_RE.test(narration)) return { type: "DEPOSIT", known: true };
  return { type: credit ? "DEPOSIT" : "WITHDRAWAL", known: false };
}

function dateRange(lines: readonly string[]): { from: IsoDate; to: IsoDate } | null {
  for (const l of lines) {
    const m = DATE_RANGE_RE.exec(l);
    if (!m) continue;
    const from = parseDate(m[1]!, "DD-MMM-YYYY");
    const to = parseDate(m[2]!, "DD-MMM-YYYY");
    if (from && to && from <= to) return { from, to };
  }
  return null;
}

/** The PPF account the statement is of: its number's last four digits. */
export function canaraPpfHint(lines: readonly string[]): AccountHint {
  const hint: AccountHint = { institution: CANARA_PPF_INSTITUTION, accountType: "ppf", currency: "INR", part: "PPF" };
  for (const l of lines) {
    const m = ACCOUNT_RE.exec(l);
    // the PPF prefix is not part of the number; a mask (X, *) is, so the tail stays where it is printed
    const tail = m ? last4Of(m[1]!.trim().replace(/^PPF/i, "")) : undefined;
    if (tail) {
      hint.last4 = tail;
      break;
    }
  }
  return hint;
}

export const canaraPpfStatement: BespokeParser = {
  id: "canara_ppf",
  label: "Canara Bank PPF statement (PDF)",
  accountTypes: ["ppf"],

  async detect(input: ParseInput): Promise<number> {
    if (!isPdf(input.bytes, input.filename)) return 0;
    try {
      const pages = await extractPdfPages(input.bytes, input.password !== undefined ? { password: input.password } : {});
      return isCanaraPpfText(pdfPageLines(pages.slice(0, 1)).flat().join("\n")) ? 0.95 : 0;
    } catch (e) {
      // a protected PDF asks for its password; a file pdf.js cannot open is not this statement
      if (e instanceof PdfPasswordError) throw e;
      return 0;
    }
  },

  async parse(input: ParseInput, opts: ParseOptions): Promise<ParseResult> {
    const warnings: string[] = [];
    const currency = opts.accountCurrency || "INR";
    const pages = await extractPdfPages(input.bytes, input.password !== undefined ? { password: input.password } : {});
    const lines = pdfPageLines(pages).flat();
    const hint = canaraPpfHint(lines);
    const ids = identifiersOf(hint);
    const covers = dateRange(lines);
    const base: ParseResult = {
      rows: [],
      warnings,
      checkpoints: [],
      instrumentsSeen: [],
      accountHints: [hint],
      ...(Object.keys(ids).length > 0 ? { accountIdentifiers: ids } : {}),
      ...(covers ? { covers } : {}),
    };
    if (!covers) warnings.push("The statement's date range was not found: what it covers is taken from its first and last lines");

    const t = pdfPagesToCells(pages, { preferHeaders: [SIGNATURE] });
    warnings.push(...t.warnings);
    const grid = gridFromCells(t.cells, t.headerRow);
    const h = grid.headers;
    const col = (re: RegExp) => h.findIndex((x) => re.test(x));
    const iDate = h.findIndex((x) => /date/i.test(x) && !/cheque/i.test(x));
    const iNarr = col(/narration/i);
    const iMark = col(/dr\s*or\s*cr/i);
    const iCredit = col(/credit/i);
    const iDebit = col(/debit/i);
    const iBalance = col(/balance/i);
    if ([iDate, iNarr, iCredit, iDebit, iBalance].some((i) => i < 0)) {
      warnings.push(`PPF statement table not recognised (header read: ${h.join(" | ")}): nothing was read from it`);
      return base;
    }

    const rows: CanonicalRow[] = [];
    grid.rows.forEach((cells, k) => {
      const cell = (i: number) => (i < 0 ? "" : (cells[i] ?? "").replace(/\s+/g, " ").trim());
      if (cells.every((c) => c.trim() === "")) return;
      const printedDate = cell(iDate);
      const narration = cell(iNarr);
      const credit = cell(iCredit) ? parseAmount(cell(iCredit)) : ZERO;
      const debit = cell(iDebit) ? parseAmount(cell(iDebit)) : ZERO;
      const balance = cell(iBalance) ? parseAmount(cell(iBalance)) : null;
      // the amount as printed: the side that moved money, else whichever is printed
      const printedAmount = debit?.gt(0) && !credit?.gt(0) ? cell(iDebit) : cell(iCredit) || cell(iDebit);
      const what = `Line ${k + 1} (${[printedDate, narration, printedAmount].filter(Boolean).join(", ")})`;
      const date = parseDate(printedDate, "DD-MMM-YYYY") ?? parseDate(printedDate, "auto");
      if (!date) {
        warnings.push(`${what}: could not read its date; skipped`);
        return;
      }
      if (credit === null || debit === null) {
        warnings.push(`${what}: could not read its amount; skipped`);
        return;
      }
      const inCredit = credit.gt(0);
      const inDebit = debit.gt(0);
      if (inCredit === inDebit) {
        warnings.push(`${what}: ${inCredit ? "an amount under both Credit and Debit" : "no amount"}, so could not tell what it moved; skipped`);
        return;
      }
      const amount: Dec = inCredit ? credit : debit;
      const mark = cell(iMark).toUpperCase();
      if ((mark.startsWith("C") && inDebit) || (mark.startsWith("D") && inCredit)) {
        warnings.push(`${what}: marked ${mark} but its amount is under ${inCredit ? "Credit" : "Debit"}; read by its column, though it may be misread`);
      }
      const { type, known } = ppfLineType(narration, inCredit);
      if (!known) warnings.push(`${what}: narration "${narration}" not recognised; read as a ${inCredit ? "deposit" : "withdrawal"} by its column`);
      if (balance === null) warnings.push(`${what}: could not read its balance`);
      const raw: Record<string, string> = {};
      h.forEach((name, i) => {
        raw[name] = cell(i);
      });
      rows.push({
        tradeDate: date,
        type,
        amount,
        fees: ZERO,
        taxes: ZERO,
        currency,
        narration,
        ...(balance !== null ? { balance } : {}),
        rowIndex: k,
        raw,
      });
    });

    // every line's printed balance follows from the one before it, or a line is missing or misread
    for (const b of balanceContinuity(rows).breaks) {
      warnings.push(`Line ${b.rowIndex + 1} (${b.tradeDate}, ${b.narration}): the statement prints a balance of ${showMoney(b.statement, currency)}, the lines before it add up to ${showMoney(b.computed, currency)}; a line may be missing or misread`);
    }
    base.rows = rows;
    return base;
  },
};
