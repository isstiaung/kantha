// Zerodha Console → Reports → Tax P&L (XLSX), one workbook per financial year or part of one.
// Sheets: "Tradewise Exits from <from>", "Equity and Non Equity", "Mutual Funds", "F&O",
// "Currency", "Commodity", "Other Debits and Credits", "Open Positions as of …" (×2),
// "Dividends & Interest", "Ledger Balances". Every sheet opens with a client block, then a title
// line "… from YYYY-MM-DD to YYYY-MM-DD".
//
// What we take from it and why:
//   FEE / TAX       each segment sheet's "Charges" table (Account Head | Amount): brokerage,
//                   exchange charges, SEBI fees, IPFT, clearing → FEE; STT, stamp duty, GST → TAX.
//                   One row per head, dated the period's last day. The tradebook has no charges and
//                   the ledger parser skips the settlement lines that carry them, so this is the
//                   only place the cash leg of trading costs comes from. The table's own
//                   "Other Credits & Debits" line is the net of the dated sheet below and is skipped.
//   FEE             every dated line of "Other Debits and Credits" (demat AMC, DP charges,
//                   delayed-payment charges, Coin subscription, smallcase fees); a credit is a
//                   reversal and comes out as a negative FEE, as in the ledger parser.
//   checkpoints     "Ledger Balances" → Zerodha's opening balance (dated the day before the period)
//                   and closing balance (the period's last day), as balance checkpoints.
//   reportedIncome  "Dividends & Interest": each dividend (ex-date) and interest payment (record
//                   date) per instrument, with ISIN. Paid to the bank, never to this ledger,
//                   so they are not rows here; core/income matches them to bank credits.
//   lots            "Tradewise Exits": every sold lot with its entry date, cost and proceeds, per section
//                   (intraday skipped: bought and sold the same day, the tradebook has both). The ledger may
//                   never have seen the entry — a bonus, a demerger, a unit dividend, a transfer in — and
//                   reconstruction books it from here.
//   skipped         open positions (empty for cash segments) and the realised-profit / turnover summaries:
//                   the engine computes lots from the tradebook.
// A re-download for the same or an overlapping period replaces the earlier import (`period`).

import { ZERO, type Dec } from "@/core/model/decimal";
import { addDays, type IsoDate } from "@/core/model/dates";
import { parseDate } from "../generic/parse";
import { sheetCells } from "../generic/parseFile";
import type { CanonicalRow } from "../types";
import { dec, emptyResult, finishResult, isPdfInput } from "../bespoke/helpers";
import type { BespokeParser, ParseInput, ReportedIncome, ReportedLot } from "../bespoke/types";
import { withHints, zerodhaHints } from "../accountHints";
import { ZERODHA_ACCOUNT_LINES } from "../hash";
import { money as showMoney } from "@/strings/format";

const SEGMENT_SHEETS: { name: RegExp; label: string }[] = [
  { name: /^equity( and non equity)?$/i, label: "Equity" },
  { name: /^mutual funds?$/i, label: "Mutual Funds" },
  { name: /^f&o$/i, label: "F&O" },
  { name: /^currency$/i, label: "Currency" },
  { name: /^commodity$/i, label: "Commodity" },
];
const PERIOD_RE = /\bfrom\s+(\S+)\s+to\s+(\S+)\s*$/i;
/** Charge heads that are a tax rather than a fee. */
const TAX_HEAD_RE = /\bgst\b|stamp duty|securities transaction tax|\bstt\b|\btax\b/i;
/** A dated "other debit" that is a pure tax line (not "charges … with GST", which is a fee). */
const TAX_LINE_RE = /^(stt|securities transaction tax|stamp duty|tds)\b/i;
const ISIN_RE = /^[A-Z]{2}[A-Z0-9]{9}[0-9]$/;

type Cells = string[][];
const cell = (row: readonly string[] | undefined, i: number): string => (row?.[i] ?? "").trim();
const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9&]+/g, " ").trim();

interface Workbook {
  names: string[];
  sheet(match: RegExp): Cells | null;
}

/** Sheets are read lazily and once; detect() only needs the names. */
function openWorkbook(input: ParseInput): Workbook {
  const first = sheetCells(input.bytes, input.filename);
  const cache = new Map<string, Cells>();
  return {
    names: first.sheetNames,
    sheet(match) {
      const name = first.sheetNames.find((n) => match.test(n.trim()));
      if (name === undefined) return null;
      let c = cache.get(name);
      if (!c) {
        c = sheetCells(input.bytes, input.filename, name).cells;
        cache.set(name, c);
      }
      return c;
    },
  };
}

function periodOf(cells: Cells | null): { from: IsoDate; to: IsoDate } | null {
  for (const row of cells ?? []) {
    const m = cell(row, 0).match(PERIOD_RE);
    if (!m) continue;
    const from = parseDate(m[1]!, "auto");
    const to = parseDate(m[2]!, "auto");
    if (from && to) return { from, to };
  }
  return null;
}

function detectScore(input: ParseInput): number {
  if (isPdfInput(input)) return 0;
  if (!/\.(xlsx|xls|xlsm)$/i.test(input.filename)) return 0;
  let names: string[];
  try {
    names = openWorkbook(input).names.map((n) => n.trim().toLowerCase());
  } catch {
    return 0;
  }
  const has = (re: RegExp) => names.some((n) => re.test(n));
  if (!has(/^tradewise exits/) && !has(/^ledger balances$/)) return 0;
  let score = 0.6;
  if (has(/^other debits and credits$/)) score += 0.15;
  if (has(/^dividends? (&|and) interest$/)) score += 0.1;
  if (has(/^equity and non equity$/)) score += 0.1;
  if (/tax\s*-?\s*p\s*&?\s*n?l|taxpnl/i.test(input.filename)) score += 0.05;
  return Math.min(1, score);
}

export const zerodhaTaxPnl: BespokeParser = {
  id: "zerodha_taxpnl",
  label: "Zerodha Console Tax P&L (charges, ledger balances, dividends)",
  accountTypes: ["broker"],
  cashMovements: false,

  async detect(input) {
    return detectScore(input);
  },

  async parse(input, opts) {
    const result = emptyResult();
    const currency = opts.accountCurrency || "INR";
    const wb = openWorkbook(input);
    const period = periodOf(wb.sheet(/^ledger balances$/i)) ?? periodOf(wb.sheet(/^tradewise exits/i)) ?? periodOf(wb.sheet(/^other debits and credits$/i));
    if (!period) {
      result.warnings.push('No "… from YYYY-MM-DD to YYYY-MM-DD" period line found; is this a Zerodha Tax P&L workbook?');
      return result;
    }
    result.period = period;
    const income: ReportedIncome[] = [];
    let rowIndex = 0;
    const push = (row: Omit<CanonicalRow, "rowIndex" | "fees" | "taxes" | "currency">) => {
      result.rows.push({ ...row, fees: ZERO, taxes: ZERO, currency, rowIndex: rowIndex++ });
    };

    // -- Charges per segment -------------------------------------------------------------------
    for (const name of wb.names) {
      const seg = SEGMENT_SHEETS.find((s) => s.name.test(name.trim()));
      if (!seg) continue;
      const cells = wb.sheet(new RegExp(`^${name.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`)) ?? [];
      const start = cells.findIndex((r) => norm(cell(r, 0)) === "charges");
      if (start < 0) continue;
      // blank rows separate the blocks; the table ends at "Other Charges", the next section or a line without an amount
      for (let i = start + 1; i < cells.length; i++) {
        const head = cell(cells[i], 0);
        const amountText = cell(cells[i], 1);
        if (head === "" || norm(head) === "account head") continue;
        if (norm(head) === "other charges" || /^symbol$/i.test(head) || /^total\b/i.test(head)) break;
        if (/^other credits? (&|and) debits?/i.test(head)) continue; // net of the dated sheet below
        const amount = dec(amountText);
        if (amount === null) break;
        if (amount.isZero()) continue;
        const type: CanonicalRow["type"] = TAX_HEAD_RE.test(head) ? "TAX" : "FEE";
        // `period` marks the row as a sum over the period (`isPeriodSum`): two downloads of the year differ in it, never in kind
        const raw: Record<string, string> = { sheet: name, segment: seg.label, head, amount: amountText, period: `${period.from} to ${period.to}` };
        if (amount.isNegative()) raw.reversal = "true";
        push({ tradeDate: period.to, type, amount, narration: `${head} · ${seg.label} charges ${period.from} to ${period.to}`, raw });
      }
    }

    // -- Other debits and credits (dated) --------------------------------------------------------
    const other = wb.sheet(/^other debits and credits$/i);
    if (other) {
      let segment = "";
      let dateCol = 1;
      let debitCol = 2;
      let creditCol = 3;
      for (const row of other) {
        const a = cell(row, 0);
        if (a === "") continue;
        if (norm(a) === "particulars") {
          const h = row.map(norm);
          dateCol = Math.max(1, h.findIndex((x) => /posting date|^date$/.test(x)));
          debitCol = Math.max(2, h.findIndex((x) => x === "debit"));
          creditCol = Math.max(3, h.findIndex((x) => x === "credit"));
          continue;
        }
        const date = parseDate(cell(row, dateCol), "auto");
        if (!date) {
          // a section label ("Equity", "Mutual Funds"); the title and client lines look the same and are harmless here
          if (row.slice(1).every((c) => c.trim() === "") && !PERIOD_RE.test(a)) segment = a;
          continue;
        }
        const debit = dec(cell(row, debitCol)) ?? ZERO;
        const credit = dec(cell(row, creditCol)) ?? ZERO;
        const amount = debit.minus(credit);
        if (amount.isZero()) continue;
        const raw: Record<string, string> = { sheet: "Other Debits and Credits", segment, particulars: a, postingDate: cell(row, dateCol), debit: cell(row, debitCol), credit: cell(row, creditCol) };
        if (amount.isNegative()) raw.reversal = "true";
        // the funds statement lists the same line: one row, whichever file comes first
        push({ tradeDate: date, type: TAX_LINE_RE.test(a) ? "TAX" : "FEE", amount, narration: a, raw, dedupeAs: ZERODHA_ACCOUNT_LINES });
      }
    } else {
      result.warnings.push('No "Other Debits and Credits" sheet; demat AMC and DP charges are not in this file');
    }

    // -- Ledger balances ------------------------------------------------------------------------
    const ledger = wb.sheet(/^ledger balances$/i);
    if (ledger) {
      let entity = "";
      for (const row of ledger) {
        const a = cell(row, 0);
        const b = cell(row, 1);
        if (a === "" || PERIOD_RE.test(a) || /^(client id|client name|pan)$/i.test(a)) continue;
        if (b === "") {
          entity = a;
          continue;
        }
        const value = dec(b);
        if (value === null) continue;
        const isMain = /^zerodha$/i.test(entity) || /broking/i.test(entity);
        if (!isMain) {
          if (!value.isZero()) result.warnings.push(`${entity}: ${a.toLowerCase()} of ${showMoney(value, currency)} — that ledger (commodities) is not part of this account`);
          continue;
        }
        if (/^opening/i.test(a)) result.checkpoints.push({ date: addDays(period.from, -1), kind: "balance", value, currency, note: `Zerodha ledger opening balance for ${period.from} to ${period.to}` });
        else if (/^closing/i.test(a)) result.checkpoints.push({ date: period.to, kind: "balance", value, currency, note: `Zerodha ledger closing balance for ${period.from} to ${period.to}` });
      }
      if (!result.checkpoints.some((c) => c.date === period.to)) result.warnings.push('"Ledger Balances" has no Zerodha closing balance; no checkpoint recorded');
    } else {
      result.warnings.push('No "Ledger Balances" sheet; no cash checkpoint recorded');
    }

    // -- Dividends & interest -------------------------------------------------------------------
    const divs = wb.sheet(/^dividends? (&|and) interest$/i);
    if (divs) {
      let mode: ReportedIncome["kind"] | null = null;
      let totals: { DIVIDEND?: Dec; INTEREST?: Dec } = {};
      const sums = { DIVIDEND: ZERO, INTEREST: ZERO };
      for (const row of divs) {
        const a = cell(row, 0);
        if (/^total dividend/i.test(a)) totals = { ...totals, DIVIDEND: dec(cell(row, 1)) ?? undefined };
        if (/^total interest/i.test(a)) totals = { ...totals, INTEREST: dec(cell(row, 1)) ?? undefined };
        if (/^symbol$/i.test(a)) {
          const h = row.map(norm);
          mode = h.some((x) => /ex ?date/.test(x)) ? "DIVIDEND" : h.some((x) => /record date|interest/.test(x)) ? "INTEREST" : null;
          continue;
        }
        if (!mode || a === "") continue;
        const isin = cell(row, 1).toUpperCase();
        const date = parseDate(cell(row, 2), "auto");
        const amount = dec(cell(row, 5));
        if (!date || amount === null) {
          if (ISIN_RE.test(isin)) result.warnings.push(`Dividends & Interest: could not read the ${mode.toLowerCase()} line for ${a} (date "${cell(row, 2)}", amount "${cell(row, 5)}")`);
          else mode = /^(symbol)$/i.test(a) ? mode : null; // a footnote ends the table
          continue;
        }
        const quantity = dec(cell(row, 3));
        const perUnit = dec(cell(row, 4));
        income.push({
          kind: mode,
          date,
          instrumentRef: ISIN_RE.test(isin) ? { symbol: a, isin } : { symbol: a },
          ...(quantity !== null ? { quantity } : {}),
          ...(perUnit !== null ? { perUnit } : {}),
          amount,
          currency,
        });
        sums[mode] = sums[mode].plus(amount);
      }
      for (const kind of ["DIVIDEND", "INTEREST"] as const) {
        const t = totals[kind];
        if (t && !t.minus(sums[kind]).abs().lt("0.01")) result.warnings.push(`Dividends & Interest: ${kind.toLowerCase()} lines add up to ${showMoney(sums[kind], currency)} but the sheet's total is ${showMoney(t, currency)}`);
      }
    }
    if (income.length) result.reportedIncome = income;

    // -- Tradewise exits: sold lots ---------------------------------------------------------
    const exits = wb.sheet(/^tradewise exits/i);
    if (exits) {
      const lots: ReportedLot[] = [];
      let section = "";
      let cols: { isin: number; entry: number; exit: number; qty: number; buy: number; sell: number } | null = null;
      for (const row of exits) {
        const a = cell(row, 0);
        if (a === "") continue;
        if (/^symbol$/i.test(a)) {
          const h = row.map(norm);
          const find = (re: RegExp) => h.findIndex((x) => re.test(x));
          cols = { isin: find(/^isin$/), entry: find(/^entry date$/), exit: find(/^exit date$/), qty: find(/^quantity$/), buy: find(/^buy value$/), sell: find(/^sell value$/) };
          if (cols.entry < 0 || cols.exit < 0 || cols.qty < 0 || cols.buy < 0) cols = null;
          continue;
        }
        if (row.slice(1).every((c) => c.trim() === "")) {
          section = a; // "Equity - Long Term", "Debt Etf", "Mutual Funds", "F&O"…
          cols = null;
          continue;
        }
        if (!cols || /intraday/i.test(section) || /^(f&o|currency|commodity)$/i.test(section.trim())) continue;
        const entryDate = parseDate(cell(row, cols.entry), "auto");
        const exitDate = parseDate(cell(row, cols.exit), "auto");
        const quantity = dec(cell(row, cols.qty));
        const buyValue = dec(cell(row, cols.buy)) ?? ZERO;
        const sellValue = cols.sell >= 0 ? (dec(cell(row, cols.sell)) ?? ZERO) : ZERO;
        if (!entryDate || !exitDate || quantity === null || quantity.lte(0)) continue;
        const isin = cols.isin >= 0 ? cell(row, cols.isin).toUpperCase() : "";
        lots.push({ instrumentRef: ISIN_RE.test(isin) ? { symbol: a, isin } : { symbol: a }, section, entryDate, exitDate, quantity, buyValue, sellValue });
      }
      if (lots.length) result.lots = lots;
    }
    return withHints(finishResult(result), zerodhaHints(input));
  },
};
