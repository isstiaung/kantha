// Axis Bank, one source for both exports the bank offers:
//   - the e-mailed monthly *relationship* statement (PDF): savings table, Deposit(s) summary,
//     Interest Earned, cards, and the Forex card's own table;
//   - the NetBanking XLS export of the savings account.
// The target account decides what is read: an INR account gets the savings table (through
// the verified `axis_savings_pdf` / `axis_savings` presets), a foreign-currency account gets the
// Forex card table in that currency. Every relationship statement also carries the Deposit(s)
// summary: each deposit becomes an instrument with its printed terms (rate, principal, term, end
// date) and a month-end valuation checkpoint, so the deposit scanner can book it with the real
// terms instead of implying them.

import { addMonths, fitConvention } from "@/core/fixedincome/accrual";
import { serialiseTerms, type FixedIncomeTerms } from "@/core/fixedincome/terms";
import type { IsoDate } from "@/core/model/dates";
import { D } from "@/core/model/decimal";
import type { AccountHint, BespokeParser, InstrumentSeen, ParsedCheckpoint, ParseInput, ParseOptions, ParseResult } from "../bespoke/types";
import { identifiersOf, IFSC_RE, last4Of, linesBeforeRows, numbersInText, openingText } from "../accountHints";
import { applyMapping } from "../generic/mapping";
import { parseAmount, parseDate } from "../generic/parse";
import { gridFromCells } from "../generic/parseFile";
import { isPdf } from "../loadGrid";
import { extractPdfPages, type PdfPage } from "../pdf/extract";
import { pdfPageLines, pdfPagesToCells } from "../pdf/table";
import { BANK_SKIP_ROW, BANK_TYPE_RULES, BUILTIN_PRESETS, matchBuiltinPreset, toColumnMapping, type BuiltinPreset } from "../presets/builtin";
import type { CanonicalRow, Grid } from "../types";
import { percent } from "@/strings/format";

const PERIOD_RE = /Relationship Statement for the period from:?\s*(\d{2}-\d{2}-\d{4})\s+to\s+(\d{2}-\d{2}-\d{4})/i;
/** "Prime CRN : EUR" or, in an earlier layout, "Primary CRN : EUR": the card's own currency. */
const CARD_CURRENCY_RE = /Prim(?:e|ary) CRN\s*:\s*([A-Z]{3})\b/;
/** "XXXXXXXXXXXX0002 City UTIB0000001 000000001 EUR 125.50 Cr." — the card's month-end balance in its summary block. */
const SUMMARY_BALANCE_RE = /\b([A-Z]{3})\s+([\d,]+\.\d{2})\s+(Cr|Dr)\.?\s*$/;
/** "9XXXXXXXXX0004 RD 6.1 INR 4,000.00 1,58,304.00 20,281.00 36/0 08-06-2025" — the bank masks the middle of the deposit number. */
const DEPOSIT_ROW_RE = /^([0-9X]{8,20})\s+([A-Z]{2,8})\s+(\d+(?:\.\d+)?)\s+([A-Z]{3})\s+([\d,]+\.\d{2})\s+([\d,]+\.\d{2})\s+([\d,]+\.\d{2})\s+(\d+)\/(\d+)\s+(\d{2}-\d{2}-\d{4})$/;
/** The Forex card table across the generator's layouts ("Txn" wraps to "Txn CRN" in an earlier one). */
const FOREX_SIGNATURES = [
  ["Date", "Transaction Detail", "Txn CRN", "Withdrawal", "Deposits", "Balance"],
  ["Date", "Transaction Details", "Txn", "Withdrawal", "Deposits", "Balance"],
];
const FOREX_PRESET: BuiltinPreset = {
  id: "axis_forex_card_pdf",
  institution: "Axis Bank",
  label: "Axis Bank Forex card (relationship statement)",
  accountType: "bank",
  confidence: "known",
  headerSignature: ["Date", "Transaction Detail", "Withdrawal", "Deposits", "Balance"],
  mapping: {
    version: 1,
    date: "Date",
    dateFormat: "DD-MM-YYYY",
    amount: { mode: "debit_credit", debit: "Withdrawal", credit: "Deposits" },
    balance: "Balance",
    narration: "Transaction Detail",
    typeRules: BANK_TYPE_RULES,
    skipRowPattern: BANK_SKIP_ROW,
  },
};

function presetById(id: string): BuiltinPreset {
  const p = BUILTIN_PRESETS.find((x) => x.id === id);
  if (!p) throw new Error(`preset ${id} missing`);
  return p;
}

function shiftDays(iso: IsoDate, n: number): IsoDate {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

/** Statement period end ("… for the period from 01-10-2022 to 31-10-2022"). */
export function statementPeriod(lines: readonly string[]): { from: IsoDate; to: IsoDate } | null {
  for (const l of lines) {
    const m = PERIOD_RE.exec(l);
    if (!m) continue;
    const from = parseDate(m[1]!, "DD-MM-YYYY");
    const to = parseDate(m[2]!, "DD-MM-YYYY");
    if (from && to) return { from, to };
  }
  return null;
}

export interface DepositSummaryRow {
  /** As printed: the bank masks the middle digits ("9XXXXXXXXX0004"). */
  reference: string;
  /** Bank product code: RD, RIC, TDGRI… */
  typeCode: string;
  ratePct: import("@/core/model/decimal").Dec;
  currency: string;
  /** FD: the deposit. RD: the monthly instalment. */
  principal: import("@/core/model/decimal").Dec;
  maturityValue: import("@/core/model/decimal").Dec;
  /** Closing balance of the deposit at month end (principal plus accrued interest). */
  outstanding: import("@/core/model/decimal").Dec;
  months: number;
  days: number;
  startDate: IsoDate;
  endDate: IsoDate;
}

/** Deposit(s) summary rows anywhere in the statement's lines. */
export function parseDepositSummary(lines: readonly string[]): DepositSummaryRow[] {
  const out: DepositSummaryRow[] = [];
  for (const line of lines) {
    const m = DEPOSIT_ROW_RE.exec(line.trim());
    if (!m) continue;
    const endDate = parseDate(m[10]!, "DD-MM-YYYY");
    const principal = parseAmount(m[5]!);
    const maturityValue = parseAmount(m[6]!);
    const outstanding = parseAmount(m[7]!);
    if (!endDate || !principal || !maturityValue || !outstanding) continue;
    const months = Number(m[8]);
    const days = Number(m[9]);
    out.push({
      reference: m[1]!,
      typeCode: m[2]!,
      ratePct: D(m[3]!),
      currency: m[4]!,
      principal,
      maturityValue,
      outstanding,
      months,
      days,
      startDate: shiftDays(addMonths(endDate, -months), -days),
      endDate,
    });
  }
  return out;
}

/**
 * Terms as the fixed-income engine stores them; an RD's principal is instalment × months. The printed
 * maturity value and term are kept, and the convention that reproduces the maturity value is picked:
 * Axis's is (1 + r/4)^quarters (an RD: Σ R(1 + r/4)^(j/3)), rounded to the nearest rupee.
 */
export function depositTerms(d: DepositSummaryRow): FixedIncomeTerms {
  const rd = d.typeCode === "RD";
  // a cumulative deposit's maturity value exceeds its principal; equal means the interest is paid out
  const cumulative = rd || d.maturityValue.gt(d.principal);
  return fitConvention({
    kind: rd ? "rd" : "fd",
    principal: rd ? d.principal.times(d.months) : d.principal,
    rate: d.ratePct,
    startDate: d.startDate,
    maturityDate: d.endDate,
    compounding: "quarterly",
    payout: cumulative ? "cumulative" : "quarterly",
    issuer: "Axis Bank",
    reference: d.reference,
    unit: rd ? "rupee" : "deposit",
    ...(rd ? { instalment: d.principal, months: d.months } : {}),
    termMonths: d.months,
    ...(d.days > 0 ? { termDays: d.days } : {}),
    ...(cumulative ? { maturityAmount: d.maturityValue } : {}),
  });
}

function depositHoldings(lines: readonly string[], periodEnd: IsoDate | null, warnings: string[]): { instrumentsSeen: InstrumentSeen[]; checkpoints: ParsedCheckpoint[] } {
  const instrumentsSeen: InstrumentSeen[] = [];
  const checkpoints: ParsedCheckpoint[] = [];
  for (const d of parseDepositSummary(lines)) {
    if (d.currency !== "INR") {
      warnings.push(`Deposit ${d.reference} is in ${d.currency}; foreign-currency deposits are not modelled`);
      continue;
    }
    const rd = d.typeCode === "RD";
    // the bank shows the last five digits; the deposit scanner names its instruments the same way
    const tail = d.reference.replace(/\D/g, "").slice(-5);
    const symbol = `${rd ? "RD" : "FD"}-${tail}`;
    const name = `${rd ? "RD" : "FD"} ${tail} · Axis Bank`;
    if (!instrumentsSeen.some((s) => s.symbol === symbol)) instrumentsSeen.push({ symbol, name, kind: "fd", currency: "INR", terms: serialiseTerms(depositTerms(d)) });
    if (periodEnd) {
      checkpoints.push({
        date: periodEnd,
        kind: "holding",
        instrumentRef: { symbol, name },
        value: d.outstanding,
        currency: "INR",
        // kept with the statement balance as written here (the day as the app keeps a day); where it is shown its day is shown as a day
        note: `Axis deposit summary: ${d.typeCode} at ${percent(d.ratePct, d.ratePct.decimalPlaces())} to ${d.endDate} (${d.months}m ${d.days}d)`,
      });
    } else {
      warnings.push(`Deposit ${d.reference}: no statement period found, so no month-end value was recorded`);
    }
  }
  return { instrumentsSeen, checkpoints };
}

function savingsRows(pages: readonly PdfPage[], warnings: string[]): CanonicalRow[] {
  const preset = presetById("axis_savings_pdf");
  const t = pdfPagesToCells(pages, { preferHeaders: [preset.headerSignature] });
  // other tables in the file are read on purpose elsewhere in this parser; only real trouble is reported
  warnings.push(...t.warnings.filter((w) => !/under another table/.test(w)));
  const grid = gridFromCells(t.cells, t.headerRow);
  if (matchBuiltinPreset(grid, { accountType: "bank" })?.id !== preset.id) {
    warnings.push(`No savings account table found (header read: ${grid.headers.join(" | ")})`);
    return [];
  }
  const { rows, errors } = applyMapping(grid, toColumnMapping(preset, grid, "INR"), { accountType: "bank" });
  for (const e of errors) warnings.push(`Savings row ${e.rowIndex + 1}: ${e.message}`);
  return rows;
}

/** "24.00 24.00" under Withdrawal is the transaction-currency figure then the card-currency one; a lone figure is the card's. */
function pair(cell: string): [string, string] {
  const t = cell.trim().split(/\s+/).filter(Boolean);
  return t.length >= 2 ? [t[0]!, t[t.length - 1]!] : ["", t[0] ?? ""];
}

/** A date wrapped over two lines ("05-02-20" / "19") folds back into one. */
function squeezeDate(cell: string): string {
  const s = cell.replace(/\s+/g, "");
  return parseDate(s, "DD-MM-YYYY") ? s : cell;
}

/** Month-end balance of the account in `currency` from a summary block ("… EUR 125.50 Cr."), null when absent. */
export function summaryBalance(lines: readonly string[], currency: string): import("@/core/model/decimal").Dec | null {
  for (const l of lines) {
    const m = SUMMARY_BALANCE_RE.exec(l);
    if (!m || m[1] !== currency) continue;
    const v = parseAmount(m[2]!);
    if (v) return m[3] === "Dr" ? v.neg() : v;
  }
  return null;
}

function forexRows(pages: readonly PdfPage[], lines: readonly string[], currency: string, warnings: string[], quiet: boolean): CanonicalRow[] {
  const card = lines.map((l) => CARD_CURRENCY_RE.exec(l)?.[1]).find((c): c is string => c !== undefined);
  if (!card) {
    // a month without card transactions prints the summary block but no table
    if (!quiet) warnings.push(`No ${currency} card or account in this statement`);
    return [];
  }
  if (card !== currency) {
    warnings.push(`The Forex card in this statement is in ${card}, not ${currency}`);
    return [];
  }
  const t = pdfPagesToCells(pages, { preferHeaders: FOREX_SIGNATURES });
  warnings.push(...t.warnings.filter((w) => !/under another table/.test(w)));
  const grid = gridFromCells(t.cells, t.headerRow);
  const h = grid.headers;
  const col = (re: RegExp) => h.findIndex((x) => re.test(x));
  const iDate = col(/^date$/i);
  const iNarr = col(/transaction detail/i);
  const iTxn = col(/^txn/i);
  const iW = col(/withdrawal/i);
  const iD = col(/deposit/i);
  const iBal = col(/balance/i);
  if ([iDate, iNarr, iTxn, iW, iD, iBal].some((i) => i < 0)) {
    warnings.push(`Forex card table header not recognised: ${h.join(" | ")}`);
    return [];
  }
  const rows = grid.rows.map((r) => {
    const [wTxn, wPrime] = pair(r[iW] ?? "");
    const [dTxn, dPrime] = pair(r[iD] ?? "");
    return [squeezeDate(r[iDate] ?? ""), r[iNarr] ?? "", r[iTxn] ?? "", wTxn, dTxn, wPrime, dPrime, r[iBal] ?? ""];
  });
  const g: Grid = { headers: ["Date", "Transaction Detail", "Txn CRN", "Txn Withdrawal", "Txn Deposit", "Withdrawal", "Deposits", "Balance"], rows, headerRow: 0 };
  const { rows: out, errors } = applyMapping(g, toColumnMapping(FOREX_PRESET, g, currency), { accountType: "bank" });
  for (const e of errors) warnings.push(`Forex row ${e.rowIndex + 1}: ${e.message}`);
  return out;
}

function sheetRows(grid: Grid, currency: string, warnings: string[]): CanonicalRow[] {
  const preset = matchBuiltinPreset(grid, { accountType: "bank" });
  if (!preset || preset.institution !== "Axis Bank") {
    warnings.push(`Not an Axis Bank export (headers: ${grid.headers.join(" | ")})`);
    return [];
  }
  const { rows, errors } = applyMapping(grid, toColumnMapping(preset, grid, currency), { accountType: "bank" });
  for (const e of errors) warnings.push(`Row ${e.rowIndex + 1}: ${e.message}`);
  return rows;
}

/**
 * The accounts a relationship statement covers: the savings account (its number's tail from "Statement for Account No. …", the
 * branch's IFSC) and, when the statement carries the Forex card (its "Prime CRN : EUR" line), the card in its own currency, its
 * tail from the card's summary line.
 */
export function axisAccountHints(lines: readonly string[]): AccountHint[] {
  // only what the statement prints above its first row: a later section (the credit card's "Card No") or a narration names
  // other numbers, never the savings account's
  const opening = linesBeforeRows(lines);
  const text = opening.join("\n");
  const own = lines.find((l) => /Statement\s+for\s+Account\s+No/i.test(l));
  const savings: AccountHint = { institution: "Axis Bank", accountType: "bank", currency: "INR", part: "savings", ...numbersInText(text) };
  // the summary prints the branch's IFSC under its "IFSC Code" header, on the account's own line
  const ifsc = opening.map((l) => (/UTIB0/.test(l) ? IFSC_RE.exec(l)?.[1] : undefined)).find((x): x is string => x !== undefined);
  if (ifsc) savings.ifsc = ifsc;
  const ownTail = own ? numbersInText(own).last4 : undefined;
  if (ownTail) savings.last4 = ownTail;
  const out: AccountHint[] = [savings];
  const card = lines.map((l) => CARD_CURRENCY_RE.exec(l)?.[1]).find((c): c is string => c !== undefined);
  if (card && card !== "INR") {
    const summary = lines.find((l) => SUMMARY_BALANCE_RE.exec(l)?.[1] === card);
    const tail = summary ? last4Of(summary.trim().split(/\s+/)[0] ?? "") : undefined;
    out.push({ institution: "Axis Bank", accountType: "bank", currency: card, part: "Forex card", ...(tail ? { last4: tail } : {}) });
  }
  return out;
}

/** The hint of the account a statement is imported into (its currency picks the table), as identifiers. */
function identifiersFor(hints: readonly AccountHint[], currency: string): Record<string, string> | undefined {
  const h = hints.find((x) => x.currency === currency);
  const ids = h ? identifiersOf(h) : {};
  return Object.keys(ids).length > 0 ? ids : undefined;
}

export const axisRelationship: BespokeParser = {
  id: "axis_relationship",
  label: "Axis Bank statement (e-mailed relationship PDF or NetBanking XLS)",
  accountTypes: ["bank"],

  async detect(input: ParseInput): Promise<number> {
    if (!isPdf(input.bytes, input.filename)) {
      const p = input.grid ? matchBuiltinPreset(input.grid, { accountType: "bank" }) : null;
      return p && p.institution === "Axis Bank" ? 0.9 : 0;
    }
    const pages = await extractPdfPages(input.bytes, input.password !== undefined ? { password: input.password } : {});
    const text = pdfPageLines(pages.slice(0, 2)).flat().join("\n");
    return PERIOD_RE.test(text) && /axis\s*bank|axisbank|Savings Account\(s\)/i.test(text) ? 0.95 : 0;
  },

  async parse(input: ParseInput, opts: ParseOptions): Promise<ParseResult> {
    const warnings: string[] = [];
    if (!isPdf(input.bytes, input.filename)) {
      if (!input.grid) throw new Error("Axis XLS export: no sheet was parsed");
      const accountHints: AccountHint[] = [{ institution: "Axis Bank", accountType: "bank", currency: "INR", part: "savings", ...numbersInText(await openingText(input, input.grid)) }];
      if (opts.accountCurrency !== "INR") {
        return { rows: [], warnings: [`The Axis XLS export is the INR savings account; nothing in it belongs to a ${opts.accountCurrency} account`], checkpoints: [], instrumentsSeen: [], accountHints };
      }
      const accountIdentifiers = identifiersFor(accountHints, "INR");
      return { rows: sheetRows(input.grid, opts.accountCurrency, warnings), warnings, checkpoints: [], instrumentsSeen: [], accountHints, ...(accountIdentifiers ? { accountIdentifiers } : {}) };
    }
    const pages = await extractPdfPages(input.bytes, input.password !== undefined ? { password: input.password } : {});
    const lines = pdfPageLines(pages).flat();
    const period = statementPeriod(lines);
    const accountHints = axisAccountHints(lines);
    const accountIdentifiers = identifiersFor(accountHints, opts.accountCurrency);
    const ids = accountIdentifiers ? { accountIdentifiers } : {};
    if (opts.accountCurrency !== "INR") {
      const balance = period ? summaryBalance(lines, opts.accountCurrency) : null;
      const rows = forexRows(pages, lines, opts.accountCurrency, warnings, balance !== null);
      const checkpoints: ParsedCheckpoint[] = balance !== null && period ? [{ date: period.to, kind: "balance", value: balance, currency: opts.accountCurrency }] : [];
      return { rows, warnings, checkpoints, instrumentsSeen: [], accountHints, ...ids };
    }
    const rows = savingsRows(pages, warnings);
    const { instrumentsSeen, checkpoints } = depositHoldings(lines, period?.to ?? null, warnings);
    return { rows, warnings, checkpoints, instrumentsSeen, accountHints, ...ids };
  },
};
