// HDFC Bank NetBanking "Fixed Deposit Summary" PDF: one row per live deposit with the bank's
// printed terms (account number, principal, maturity amount and date, rate, start date). No
// transactions and no month-end values: it exists to give open deposits their real terms.

import { serialiseTerms, type FixedIncomeTerms } from "@/core/fixedincome/terms";
import type { BespokeParser, InstrumentSeen, ParseInput, ParseOptions, ParseResult } from "../bespoke/types";
import { parseAmount, parseDate } from "../generic/parse";
import { gridFromCells } from "../generic/parseFile";
import { isPdf } from "../loadGrid";
import { extractPdfPages } from "../pdf/extract";
import { pdfPageLines, pdfPagesToCells } from "../pdf/table";

const SIGNATURE = ["Account No", "Principal Amount", "Maturity Amount", "Maturity Date", "Rate of Interest", "Deposit Start Date"];

export const hdfcFdSummary: BespokeParser = {
  id: "hdfc_fd_summary",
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
      const reference = (r[iAcct] ?? "").replace(/\D/g, "");
      if (reference.length < 6) return; // the Total line, wrapped fragments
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
      const terms: FixedIncomeTerms = {
        kind: "fd",
        principal,
        rate,
        startDate,
        maturityDate,
        compounding: "quarterly",
        payout: maturityValue.gt(principal) ? "cumulative" : "quarterly",
        issuer: "HDFC Bank",
        reference,
        unit: "deposit",
      };
      const tail = reference.slice(-5);
      instrumentsSeen.push({ symbol: `FD-${tail}`, name: `FD ${tail} · HDFC Bank`, kind: "fd", currency, terms: serialiseTerms(terms) });
    });
    if (instrumentsSeen.length === 0) warnings.push("No deposits found in the summary");
    return { rows: [], warnings, checkpoints: [], instrumentsSeen };
  },
};
