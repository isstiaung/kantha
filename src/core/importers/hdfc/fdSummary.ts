// HDFC Bank NetBanking "Fixed Deposit Summary" PDF: one row per live deposit with the bank's
// printed terms (account number, principal, maturity amount and date, rate, start date). No
// transactions and no month-end values: it exists to give open deposits their real terms.
// The maturity amount is kept and picks the convention that reproduces it: HDFC's is
// anniversary quarters on actual days (366 in a leap year), the amount rounded down to the rupee.

import { addMonths, fitConvention, maturityGap, maturityValue as modelMaturity } from "@/core/fixedincome/accrual";
import { monthsBetween, serialiseTerms, type FixedIncomeTerms } from "@/core/fixedincome/terms";
import { daysBetween } from "@/core/model/dates";
import type { BespokeParser, InstrumentSeen, ParseInput, ParseOptions, ParseResult } from "../bespoke/types";
import { parseAmount, parseDate } from "../generic/parse";
import { gridFromCells } from "../generic/parseFile";
import { isPdf } from "../loadGrid";
import { extractPdfPages } from "../pdf/extract";
import { pdfPageLines, pdfPagesToCells } from "../pdf/table";
import { money as showMoney, percent } from "@/strings/format";

const SIGNATURE = ["Account No", "Principal Amount", "Maturity Amount", "Maturity Date", "Rate of Interest", "Deposit Start Date"];

export const hdfcFdSummary: BespokeParser = {
  id: "hdfc_fd_summary",
  cashMovements: false,
  label: "HDFC Bank fixed deposit summary (NetBanking PDF)",
  accountTypes: ["bank"],

  async detect(input: ParseInput): Promise<number> {
    if (!isPdf(input.bytes, input.filename)) return 0;
    const pages = await extractPdfPages(input.bytes, input.password !== undefined ? { password: input.password } : {});
    const text = pdfPageLines(pages.slice(0, 1)).flat().join("\n");
    return /Fixed Deposit Summary/i.test(text) && /Maturity\s+Amount|Maturity/.test(text) && /Rate of/i.test(text) ? 0.9 : 0;
  },

  async parse(input: ParseInput, opts: ParseOptions): Promise<ParseResult> {
    const warnings: string[] = [];
    const pages = await extractPdfPages(input.bytes, input.password !== undefined ? { password: input.password } : {});
    const t = pdfPagesToCells(pages, { preferHeaders: [SIGNATURE] });
    const grid = gridFromCells(t.cells, t.headerRow);
    const h = grid.headers;
    const col = (re: RegExp) => h.findIndex((x) => re.test(x));
    const iAcct = col(/account\s*no/i);
    const iPrincipal = col(/principal/i);
    const iMatAmt = col(/maturity\s*amount/i);
    const iMatDate = col(/maturity\s*date/i);
    const iRate = col(/rate\s*of/i);
    const iStart = col(/start\s*date/i);
    const iCcy = col(/^ccy$|currency/i);
    if ([iAcct, iPrincipal, iMatAmt, iMatDate, iRate, iStart].some((i) => i < 0)) {
      warnings.push(`Deposit summary header not recognised: ${h.join(" | ")}`);
      return { rows: [], warnings, checkpoints: [], instrumentsSeen: [] };
    }
    const instrumentsSeen: InstrumentSeen[] = [];
    grid.rows.forEach((r, k) => {
      // a masked number ("50300XXXXX2222", "503001****2222") keeps its mask, as X, so it still lines up digit for digit
      const reference = (r[iAcct] ?? "").replace(/[^0-9Xx*]/g, "").replace(/[x*]/g, "X");
      if (reference.length < 6 || (reference.match(/\d/g) ?? []).length < 4) return; // the Total line, wrapped fragments
      const principal = parseAmount(r[iPrincipal] ?? "");
      const maturityValue = parseAmount(r[iMatAmt] ?? "");
      const maturityDate = parseDate((r[iMatDate] ?? "").trim(), "auto");
      const startDate = parseDate((r[iStart] ?? "").trim(), "auto");
      const rate = parseAmount(r[iRate] ?? "");
      if (!principal || !maturityValue || !maturityDate || !startDate || !rate) {
        warnings.push(`Row ${k + 1}: could not read every term (${[r[iPrincipal], r[iMatAmt], r[iMatDate], r[iRate], r[iStart]].join(" | ")})`);
        return;
      }
      const currency = (r[iCcy] ?? "").trim() || opts.accountCurrency;
      const cumulative = maturityValue.gt(principal);
      const printed: FixedIncomeTerms = {
        kind: "fd",
        principal,
        rate,
        startDate,
        maturityDate,
        compounding: "quarterly",
        payout: cumulative ? "cumulative" : "quarterly",
        issuer: "HDFC Bank",
        reference,
        unit: "deposit",
        // the summary prints no tenure: start to maturity, in whole months when it is that
        ...termOf(startDate, maturityDate),
        // a payout deposit's maturity amount is its principal; a cumulative one's is what the convention must reproduce
        ...(cumulative ? { maturityAmount: maturityValue } : {}),
      };
      const terms = fitConvention(printed);
      const gap = maturityGap(terms);
      const tail = reference.slice(-5);
      if (gap && !gap.isZero()) {
        warnings.push(`Deposit …${tail}: the bank prints ${showMoney(maturityValue, currency)} at maturity, but ${percent(rate, rate.decimalPlaces())} from ${startDate} to ${maturityDate} gives ${showMoney(modelMaturity(terms), currency)} under every convention the app knows; the printed terms are kept and the difference is shown on the deposit`);
      }
      instrumentsSeen.push({ symbol: `FD-${tail}`, name: `FD ${tail} · HDFC Bank`, kind: "fd", currency, terms: serialiseTerms(terms) });
    });
    if (instrumentsSeen.length === 0) warnings.push("No deposits found in the summary");
    return { rows: [], warnings, checkpoints: [], instrumentsSeen };
  },
};

/** The term from start to maturity: whole months when it is that, else months and the days left over. */
function termOf(startDate: string, maturityDate: string): { termMonths: number; termDays?: number } {
  let months = Math.max(0, monthsBetween(startDate, maturityDate));
  if (months > 0 && addMonths(startDate, months) > maturityDate) months--;
  const days = daysBetween(addMonths(startDate, months), maturityDate);
  return days > 0 ? { termMonths: months, termDays: days } : { termMonths: months };
}
