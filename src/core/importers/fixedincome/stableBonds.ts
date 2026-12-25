// Stable Bonds "Consolidated investment report" (one per financial year; XLSX until late 2026, a PDF since): a header block
// (holder, demat account, period), then the buys, the sells and a "PAYOUT SUMMARY", each a table under its own title row.
// The PDF prints the same three tables: the buys under "TRANSACTIONS SUMMARY" with a bond's name wrapped above and below its
// row, a "Total" line the rows are checked against, the sells under their own header, the payouts running over the page.
//
// A buy is the bond arriving in the demat in kind at what it cost: the money left the bank, whose statement shows it, so
// no cash moves in this account. The cost is the clean price × units ("Total Value"); the interest accrued since the last coupon
// and paid on top ("Accrued at Buy") comes back with the first coupon, and is kept in raw. The demat number goes onto the
// account, which links it to the broker whose demat holds the bonds. A sale is a SELL at its total value; its proceeds go to the
// bank, so the platform's SELL gets a WITHDRAWAL companion like any account that keeps no money. Coupons are left to that broker's reports while the bonds
// sit in a demat (the Zerodha Tax P&L reports each one and the bank statement has the credit); principal repayments are not read
// from here: the redemptions are booked from the bank credits.

import { ZERO, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import { parseDate } from "../generic/parse";
import { sheetCells } from "../generic/parseFile";
import { parseTimestamp } from "../readerKit";
import type { CanonicalRow } from "../types";
import { allLines, dec, emptyResult, finishResult, isPdfInput, pdfPagesFor, type TextLine } from "../bespoke/helpers";
import type { BespokeParser, ParseInput } from "../bespoke/types";
import { money as showMoney, quantity as showUnits } from "@/strings/format";

const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();

/** "19 Nov 2025", "23 July 2025", "2025-08-20", "20/08/2025". */
const MONTHS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

/** "19 Nov 2025", "23 July 2025", "2025-08-20", "20/08/2025", and the PDF's "Nov 19, 2025". */
export function stableDate(s: string): IsoDate | null {
  const t = s.trim();
  if (!t) return null;
  const us = t.match(/^([A-Za-z]{3})[a-z]*\.? (\d{1,2}), (\d{4})$/);
  if (us) {
    const m = MONTHS.indexOf(us[1]!.toLowerCase());
    if (m >= 0) return `${us[3]}-${String(m + 1).padStart(2, "0")}-${us[2]!.padStart(2, "0")}`;
  }
  return parseDate(t, "auto") ?? parseTimestamp(t)?.tradeDate ?? null;
}

function cellsOf(input: ParseInput): string[][] {
  return sheetCells(input.bytes, input.filename).cells.map((r) => r.map((c) => String(c ?? "").trim()));
}

function looksLikeReport(cells: readonly string[][]): boolean {
  const head = cells.slice(0, 15).map((r) => norm(r.join(" "))).join(" | ");
  return /stable bonds/.test(head) && /consolidated investment report/.test(head);
}

/** The table under a section title: its header row's columns by name, and its data rows up to the first blank or total row. */
function table(cells: readonly string[][], title: RegExp): { col: (name: RegExp) => number; rows: { cells: string[]; index: number }[] } | null {
  const at = cells.findIndex((r) => title.test(norm(r[0] ?? "")));
  if (at < 0) return null;
  const headerAt = cells.findIndex((r, i) => i > at && r.some((c) => c));
  if (headerAt < 0) return null;
  const header = cells[headerAt]!.map(norm);
  const rows: { cells: string[]; index: number }[] = [];
  for (let i = headerAt + 1; i < cells.length; i++) {
    const r = cells[i]!;
    if (!r.some((c) => c) || /^total$/i.test(r[0] ?? "") || /^no .* available/i.test(r[0] ?? "")) break;
    rows.push({ cells: r, index: i });
  }
  return { col: (name) => header.findIndex((h) => name.test(h)), rows };
}

/** One buy or sale as the report prints it, whichever file it came in. */
interface Deal {
  index: number;
  date: string;
  isin: string;
  name: string;
  demat: string;
  type: string;
  units: string;
  invested: string;
  accrued: string;
  total: string;
  price: string;
  face: string;
  ytm: string;
}
interface Report {
  period: { from: IsoDate; to: IsoDate } | null;
  /** null: the table is not in the file at all. */
  buys: Deal[] | null;
  sells: Deal[] | null;
  payouts: { count: number; repaid: Dec } | null;
  warnings: string[];
}
const deal = (index: number, p: Partial<Deal>): Deal => ({ index, date: "", isin: "", name: "", demat: "", type: "", units: "", invested: "", accrued: "", total: "", price: "", face: "", ytm: "", ...p });

function reportFromSheet(cells: readonly string[][]): Report {
  const out: Report = { period: null, buys: null, sells: null, payouts: null, warnings: [] };
  const period = cells.find((r) => norm(r[0] ?? "") === "period")?.[1]?.match(/(\d{4}-\d{2}-\d{2})\s*to\s*(\d{4}-\d{2}-\d{2})/);
  if (period) out.period = { from: period[1]!, to: period[2]! };
  const buys = table(cells, /^buy transactions$/);
  if (buys) {
    const c = { date: buys.col(/^date$/), isin: buys.col(/^isin$/), name: buys.col(/^bond name$/), demat: buys.col(/^demat account/), units: buys.col(/^quantity/), invested: buys.col(/^invested amount/), accrued: buys.col(/^accrued at buy/), total: buys.col(/^total value/), price: buys.col(/^price \/ unit/), face: buys.col(/^face value/), ytm: buys.col(/^ytm/) };
    out.buys = buys.rows.map(({ cells: r, index }) => {
      const at = (i: number) => (i >= 0 ? (r[i] ?? "") : "");
      return deal(index, { date: at(c.date), isin: at(c.isin), name: at(c.name), demat: at(c.demat), units: at(c.units), invested: at(c.invested), accrued: at(c.accrued), total: at(c.total), price: at(c.price), face: at(c.face), ytm: at(c.ytm) });
    });
  }
  const sells = table(cells, /^sell transactions$/);
  if (sells) {
    const c = { date: sells.col(/^date$/), isin: sells.col(/^isin/), name: sells.col(/^bond name$/), type: sells.col(/^transaction type$/), units: sells.col(/^quantity/), price: sells.col(/^price \/ unit/), total: sells.col(/^total value/), face: sells.col(/^face value/) };
    out.sells = sells.rows.map(({ cells: r, index }) => {
      const at = (i: number) => (i >= 0 ? (r[i] ?? "") : "");
      return deal(index, { date: at(c.date), isin: at(c.isin), name: at(c.name), type: at(c.type), units: at(c.units), price: at(c.price), total: at(c.total), face: at(c.face) });
    });
  }
  const payouts = table(cells, /^payout summary$/);
  if (payouts && payouts.rows.length > 0) {
    const principal = payouts.col(/^principal repaid/);
    out.payouts = { count: payouts.rows.length, repaid: payouts.rows.reduce((a, { cells: r }) => a.plus(dec(r[principal] ?? "") ?? ZERO), ZERO as Dec) };
  }
  return out;
}

// -- the PDF ---------------------------------------------------------------------------------------------------------------

const PDF_DATE_RE = /^[A-Z][a-z]{2,8}\.? \d{1,2}, \d{4}$/;
const ISIN_RE = /^IN[A-Z0-9]{9}\d$/;
const NUMBER_RE = /^-?[\d,]+(?:\.\d+)?$/;
/** A bond's name wraps onto the lines just above and below its row: this far, in points. */
const NAME_REACH = 9;

function pdfLooksLikeReport(lines: readonly TextLine[]): boolean {
  const text = lines.map((l) => l.text).join(" | ");
  return /CONSOLIDATED INVESTMENT REPORT/i.test(lines.slice(0, 4).map((l) => l.text).join(" ")) && /stable\s*bonds/i.test(text) && /PAYOUT SUMMARY|TRANSACTIONS SUMMARY/i.test(text);
}

function reportFromPdf(lines: readonly TextLine[]): Report {
  const out: Report = { period: null, buys: null, sells: null, payouts: null, warnings: [] };
  const period = lines.find((l) => /^Period:/i.test(l.text))?.text.match(/^Period:\s*(.+?)\s+to\s+(.+)$/i);
  const [from, to] = period ? [stableDate(period[1]!), stableDate(period[2]!)] : [null, null];
  if (from && to) out.period = { from, to };

  const at = (re: RegExp, after = 0) => lines.findIndex((l, i) => i >= after && re.test(l.text));
  const buyTitle = at(/^TRANSACTIONS SUMMARY$/i);
  // the sells' header is one line; the buys' is three, with "Invested" in it
  const sellHead = at(/^Date ISIN Bond Name Transaction Type\b/i, Math.max(buyTitle, 0));
  const payoutTitle = at(/^PAYOUT SUMMARY$/i);
  const end = at(/^HOW TO READ THIS REPORT/i);
  const stop = end >= 0 ? end : lines.length;
  const isRow = (l: TextLine) => PDF_DATE_RE.test(l.items[0]?.str.trim() ?? "") && l.items.some((it) => ISIN_RE.test(it.str.trim()));

  /** A row's cells after its ISIN, and its name: the words on its own line and on the lines its name wrapped onto. */
  const read = (section: readonly TextLine[], l: TextLine) => {
    const items = l.items.map((it) => it.str.trim()).filter(Boolean);
    const isinAt = items.findIndex((x) => ISIN_RE.test(x));
    const rest = items.slice(isinAt + 1);
    const numbers = rest.filter((x) => NUMBER_RE.test(x) || x === "—" || x === "-" || x === "--");
    const words = rest.filter((x) => !numbers.includes(x));
    const around = section.filter((o) => o !== l && o.page === l.page && Math.abs(o.y - l.y) <= NAME_REACH && !isRow(o) && !/^Total\b/i.test(o.text));
    return { date: items[0]!, isin: items[isinAt]!, numbers, words, above: around.filter((o) => o.y < l.y).map((o) => o.text), below: around.filter((o) => o.y > l.y).map((o) => o.text) };
  };
  const nameOf = (r: ReturnType<typeof read>, own: readonly string[]) => [...r.above, ...own, ...r.below].join(" ").replace(/\s+/g, " ").trim();

  if (buyTitle >= 0) {
    const section = lines.slice(buyTitle + 1, sellHead >= 0 ? sellHead : payoutTitle >= 0 ? payoutTitle : stop);
    out.buys = [];
    for (const l of section.filter(isRow)) {
      const r = read(section, l);
      // Demat Account No, then Transaction Type, then eight figures: units, yield, invested, accrued, total value, price, face, acquisition cost
      const demat = r.numbers.find((x) => x.replace(/\D/g, "").length >= 12) ?? "";
      const figures = r.numbers.filter((x) => x !== demat);
      const type = r.words.find((x) => /^(buy|purchase)/i.test(x)) ?? "";
      if (figures.length < 7) {
        out.warnings.push(`A buy dated ${r.date} (${r.isin}) could not be read: ${figures.length} figures where the table has eight; skipped`);
        continue;
      }
      const [units, ytm, invested, accrued, total, price, face] = figures as [string, string, string, string, string, string, string];
      out.buys.push(deal(out.buys.length, { date: r.date, isin: r.isin, name: nameOf(r, r.words.filter((x) => x !== type)), demat, type, units, ytm, invested, accrued, total, price, face }));
    }
    // the table's own Total line: units and invested amount
    const totals = section.find((l) => /^Total\b/i.test(l.text))?.items.map((it) => it.str.trim()).filter((x) => NUMBER_RE.test(x));
    if (totals && totals.length >= 2) {
      const units = out.buys.reduce((a, b) => a.plus(dec(b.units) ?? ZERO), ZERO as Dec);
      const invested = out.buys.reduce((a, b) => a.plus(dec(b.invested) ?? ZERO), ZERO as Dec);
      if (!units.eq(dec(totals[0]) ?? ZERO) || !invested.eq(dec(totals[1]) ?? ZERO)) out.warnings.push(`The buys read (${showUnits(units)} units, ${showMoney(invested)} invested) are not the report's own total (${totals[0]} units, ${totals[1]}): a row was not read`);
    }
  }
  if (sellHead >= 0) {
    const section = lines.slice(sellHead + 1, payoutTitle >= 0 ? payoutTitle : stop);
    out.sells = [];
    for (const l of section.filter(isRow)) {
      const r = read(section, l);
      // Bond Name, Transaction Type, then four figures: units, price, total value, face value
      if (r.numbers.length < 3) {
        out.warnings.push(`A sale dated ${r.date} (${r.isin}) could not be read: ${r.numbers.length} figures where the table has four; skipped`);
        continue;
      }
      const type = [...r.words].reverse().find((x) => /^(sell|sold|sale|redeem|redemption|buy\s*back|maturity)/i.test(x)) ?? "";
      const [units, price, total, face] = r.numbers as [string, string, string, string | undefined];
      out.sells.push(deal(out.sells.length, { date: r.date, isin: r.isin, name: nameOf(r, r.words.filter((x) => x !== type)), type, units, price, total, face: face ?? "" }));
    }
  }
  if (payoutTitle >= 0) {
    // Units, Principal Repaid, Interest before TDS, after TDS, TDS: the table runs over the page under a repeated header
    const rows = lines.slice(payoutTitle + 1, stop).filter(isRow).map((l) => read([], l));
    if (rows.length > 0) out.payouts = { count: rows.length, repaid: rows.reduce((a, r) => a.plus(dec(r.numbers[1] ?? "") ?? ZERO), ZERO as Dec) };
  }
  return out;
}

async function reportOf(input: ParseInput): Promise<Report | null> {
  if (isPdfInput(input)) {
    const lines = allLines(await pdfPagesFor(input));
    return pdfLooksLikeReport(lines) ? reportFromPdf(lines) : null;
  }
  const cells = cellsOf(input);
  return looksLikeReport(cells) ? reportFromSheet(cells) : null;
}

/** A figure as the sheet writes it, so both files leave the same raw: "97,959.15" → "97959.15". */
const plain = (x: string) => dec(x)?.toFixed() ?? x;

export const stableBondsReport: BespokeParser = {
  id: "stable_bonds_report",
  label: "Stable Bonds investment report",
  accountTypes: ["bond_platform", "fd_platform", "broker"],
  cashMovements: false,

  async detect(input) {
    if (!isPdfInput(input) && !/\.xlsx?$/i.test(input.filename)) return 0;
    try {
      return (await reportOf(input)) ? 0.95 : 0;
    } catch {
      return 0;
    }
  },

  async parse(input, opts) {
    const result = emptyResult();
    const report = await reportOf(input);
    if (!report) {
      result.warnings.push("Not a Stable Bonds investment report");
      return result;
    }
    const currency = opts.accountCurrency || "INR";
    if (report.period) result.period = report.period;
    result.warnings.push(...report.warnings);

    const demats = new Set<string>();
    for (const b of report.buys ?? []) {
      const date = stableDate(b.date);
      const units = dec(b.units);
      const total = dec(b.total) ?? dec(b.invested);
      const isin = b.isin.toUpperCase();
      if (!date || !units || units.isZero() || !total || !isin) {
        result.warnings.push(`Row ${b.index + 1}: could not read the buy (date "${b.date}", units "${b.units}", value "${b.total}"); skipped`);
        continue;
      }
      const demat = b.demat.replace(/\D/g, "");
      if (demat.length >= 12) demats.add(demat);
      const price = dec(b.price) ?? total.div(units);
      result.rows.push({
        tradeDate: date,
        type: "DEPOSIT",
        amount: total,
        quantity: units,
        price,
        fees: ZERO,
        taxes: ZERO,
        currency,
        narration: `Bought on Stable Bonds: ${units.toFixed()} × ${b.name || isin} at ${price.toFixed()}`,
        instrumentRef: { isin, symbol: isin, ...(b.name ? { name: b.name } : {}) },
        rowIndex: b.index,
        raw: { source: "stable_bonds", invested: plain(b.invested), accruedAtBuy: plain(b.accrued), faceValue: plain(b.face), ytm: plain(b.ytm) },
      } satisfies CanonicalRow);
    }

    // a sale: the units leave at the price Stable paid; the proceeds go to the bank (the platform keeps no money: its SELL gets
    // the WITHDRAWAL that pairs with the bank's credit), and the sale realises its gain against the buy's cost
    for (const x of report.sells ?? []) {
      const date = stableDate(x.date);
      const units = dec(x.units)?.abs();
      const price = dec(x.price)?.abs() ?? null;
      const total = dec(x.total)?.abs() ?? (units && price ? units.times(price) : null);
      const isin = x.isin.toUpperCase();
      if (!date || !units || units.isZero() || !total || !isin) {
        result.warnings.push(`Row ${x.index + 1}: could not read the sale (date "${x.date}", units "${x.units}", value "${x.total}"); skipped`);
        continue;
      }
      const unitPrice = price ?? total.div(units);
      result.rows.push({
        tradeDate: date,
        type: "SELL",
        amount: total,
        quantity: units,
        price: unitPrice,
        fees: ZERO,
        taxes: ZERO,
        currency,
        narration: `Sold on Stable Bonds: ${units.toFixed()} × ${x.name || isin} at ${unitPrice.toFixed()}`,
        instrumentRef: { isin, symbol: isin, ...(x.name ? { name: x.name } : {}) },
        rowIndex: x.index,
        raw: { source: "stable_bonds", transactionType: x.type, faceValue: plain(x.face) },
      } satisfies CanonicalRow);
    }

    if (report.payouts) {
      result.warnings.push(`${report.payouts.count} coupon payouts left to the broker's own reports and the bank statement: the bonds sit in a demat, whose broker reports each coupon`);
      if (report.payouts.repaid.gt(0)) result.warnings.push(`Principal repaid in the payouts (${showMoney(report.payouts.repaid, currency)}) is booked from the bank credits, as for any bond held here`);
    }

    if (demats.size === 1) result.accountIdentifiers = { demat: [...demats][0]! };
    else if (demats.size > 1) result.warnings.push("The buys name more than one demat account; none was linked");
    // the bond platform's own account; its demat is the broker's it shares
    result.accountHints = [{ institution: "Stable Money", accountType: "bond_platform", ...(demats.size === 1 ? { demat: [...demats][0]! } : {}) }];
    if (!report.buys) result.warnings.push("No Buy Transactions table found");
    return finishResult(result);
  },
};
