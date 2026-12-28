// Generic fixed-income holdings table (Stable Money / Wint Wealth portfolio exports,
// bank FD advices typed into a sheet). Layouts vary, so this maps columns
// by what their headings say and reports low confidence. A platform whose layout is
// known has a reader of its own.
//
// Each holding becomes an OPENING_BALANCE at cost dated its start date (position at
// cost, no cash leg: the bank statement already shows the money leaving), with the
// terms attached to `instrumentsSeen[].terms` and `raw.terms` so the mapping step can
// create the instrument with its identifiers.

import { ONE, ZERO, type Dec } from "@/core/model/decimal";
import type { CanonicalRow, Grid } from "@/core/importers/types";
import { parseDate } from "@/core/importers/generic/parse";
import type { BespokeParser, InstrumentSeen, ParseInput, ParseOptions, ParseResult } from "@/core/importers/bespoke/types";
import { cell, findHeaderRe, gridFor, isBlankRow, magnitude, rawOf, safeGrid } from "@/core/importers/readerKit";
import { serialiseTerms, type Compounding, type CouponFrequency, type FixedIncomeKind, type FixedIncomeTerms, type Payout } from "@/core/fixedincome/terms";
import { fixedIncomeSymbol } from "@/core/fixedincome/book";

const RE = {
  issuer: /issuer|\bbank\b|institution|company|borrower|originator/i,
  product: /product|scheme|\bname\b|instrument|description|security|\bbond\b|\bfd\b|deposit name/i,
  type: /^type$|product type|instrument type|category|asset type|^kind$/i,
  principal: /principal|invested|investment amount|amount invested|deposit amount|purchase amount|^amount$|^cost$|investment$/i,
  rate: /\brate\b|yield|coupon|ytm|xirr|interest(?!.*(date|payment|frequency|type))/i,
  startDate: /(start|booking|invest|invested|purchase|value|issue|open|deposit|allot).*date|^date of (investment|purchase|booking|allotment|deposit|issue)|^(start|booking|invested|issued|purchased) on$|^start$|^booked$/i,
  maturityDate: /matur|end date|redemption|due date|close/i,
  principalFrequency: /principal.*(repay|frequency|schedule)|(repay|frequency).*principal|amortis/i,
  payout: /payout|interest payment|interest frequency|frequency|compounding|interest type|interest option/i,
  units: /units|\bqty\b|quantity|no\.? of/i,
  faceValue: /face|\bpar\b/i,
  isin: /isin/i,
  tenure: /tenure|tenor|duration|period/i,
};

interface Cols {
  issuer: number;
  product: number;
  type: number;
  principal: number;
  rate: number;
  startDate: number;
  maturityDate: number;
  payout: number;
  principalFrequency: number;
  units: number;
  faceValue: number;
  isin: number;
}

function columns(grid: Grid): Cols {
  const h = grid.headers;
  const isDateCol = (i: number) => /date|\bon$/i.test(h[i] ?? "");
  const maturity = findHeaderRe(h, RE.maturityDate);
  const start = h.findIndex((x, i) => i !== maturity && RE.startDate.test(x) && !RE.maturityDate.test(x));
  const rate = h.findIndex((x) => RE.rate.test(x) && !/tds|tax/i.test(x) && !RE.maturityDate.test(x));
  const principal = h.findIndex((x, i) => RE.principal.test(x) && !isDateCol(i) && !/value|current|matur|frequency|repay/i.test(x));
  const principalFrequency = findHeaderRe(h, RE.principalFrequency);
  return {
    issuer: findHeaderRe(h, RE.issuer),
    product: h.findIndex((x) => RE.product.test(x) && !RE.issuer.test(x) && !RE.type.test(x)),
    type: findHeaderRe(h, RE.type),
    principal,
    rate,
    startDate: start,
    maturityDate: maturity,
    payout: h.findIndex((x, i) => i !== principalFrequency && RE.payout.test(x)),
    principalFrequency,
    units: findHeaderRe(h, RE.units),
    faceValue: findHeaderRe(h, RE.faceValue),
    isin: findHeaderRe(h, RE.isin),
  };
}

function kindOf(typeText: string, productText: string): FixedIncomeKind {
  const t = `${typeText} ${productText}`;
  return /bond|ncd|debenture|sdi|securiti[sz]ed|lease|invoice|g-?sec|t-?bill|covered/i.test(t) ? "bond" : "fd";
}

function payoutOf(text: string): Payout | null {
  const t = text.toLowerCase();
  if (!t) return null;
  if (/cumul|reinvest|at ?matur|maturity|compound/.test(t)) return "cumulative";
  if (/month/.test(t)) return "monthly";
  if (/quarter/.test(t)) return "quarterly";
  if (/half|semi/.test(t)) return "half_yearly";
  if (/annual|year/.test(t)) return "yearly";
  return null;
}

function couponFrequencyOf(p: Payout | null): CouponFrequency {
  if (!p || p === "cumulative" || p === "at_maturity") return "at_maturity";
  return p;
}

function compoundingOf(text: string, payout: Payout): Compounding {
  if (/simple/i.test(text)) return "simple";
  if (payout === "cumulative" || payout === "at_maturity") return "quarterly";
  return payout;
}

export const fixedIncomeHoldings: BespokeParser = {
  id: "fixed_income_holdings",
  cashMovements: false,
  label: "Fixed-income holdings table (FD / bond platform export)",
  accountTypes: ["fd_platform", "bond_platform", "bank"],

  /** Capped at 0.5: the layout is guessed from headers, so the user should confirm. */
  async detect(input: ParseInput): Promise<number> {
    const grid = await safeGrid(input);
    if (!grid) return 0;
    const c = columns(grid);
    if (c.maturityDate < 0 || c.rate < 0) return 0;
    if (c.principal < 0) return 0.3;
    const named = c.issuer >= 0 || c.product >= 0 || /stable|wint|fd|bond|fixed|deposit/i.test(input.filename);
    return named ? 0.5 : 0.4;
  },

  async parse(input: ParseInput, opts: ParseOptions): Promise<ParseResult> {
    const grid = await gridFor(input);
    const c = columns(grid);
    const warnings: string[] = [];
    const rows: CanonicalRow[] = [];
    const instrumentsSeen: InstrumentSeen[] = [];
    if (c.maturityDate < 0 || c.principal < 0) {
      warnings.push("Missing maturity date or invested amount column");
      return { rows, warnings, checkpoints: [], instrumentsSeen };
    }
    if (c.startDate < 0) warnings.push("No start/booking date column: rows cannot be dated and are skipped");
    if (c.rate < 0) warnings.push("No rate/yield column: accrual will be flat until terms are edited");
    if (c.payout < 0) warnings.push("No payout/frequency column: FDs assumed cumulative with quarterly compounding, bonds yearly coupons");

    const headerKey = grid.headers.map((h) => h.trim().toLowerCase()).join("|");
    grid.rows.forEach((cells, i) => {
      if (isBlankRow(cells)) return;
      // a report with one table per year repeats its header, and closes each with a total and a title for the next (Wint Wealth)
      if (cells.map((x) => x.trim().toLowerCase()).join("|") === headerKey) return;
      if (cells.some((x) => /^total:?$/i.test(x.trim()))) return;
      if (cells.filter((x) => x.trim()).length <= 1) return;
      const issuer = cell(cells, c.issuer);
      const product = cell(cells, c.product);
      const label = product || issuer || `row ${i + 1}`;
      const principal = magnitude(cell(cells, c.principal));
      const start = c.startDate >= 0 ? parseDate(cell(cells, c.startDate), "auto") : null;
      const maturity = parseDate(cell(cells, c.maturityDate), "auto");
      // the first number in the cell is the rate, however the platform dresses it ("9.25% p.a.", "Rate: 9.25 %")
      const rateFigure = c.rate >= 0 ? /\d+(?:\.\d+)?|\.\d+/.exec(cell(cells, c.rate)) : null;
      const rate = rateFigure ? magnitude(rateFigure[0]) : null;
      if (!principal || principal.isZero()) {
        // a footnote under the table ("Date of report generation:") is not a holding
        if (cells.some((x) => x.trim()) && !/:\s*$/.test(cells.find((x) => x.trim())!.trim())) warnings.push(`${label}: no invested amount; skipped`);
        return;
      }
      if (!start) return void warnings.push(`${label}: no start date; skipped`);
      if (!maturity) return void warnings.push(`${label}: no maturity date; skipped`);
      if (maturity <= start) return void warnings.push(`${label}: maturity ${maturity} is not after start ${start}; skipped`);
      if (!rate || rate.isZero()) warnings.push(`${label}: no rate; set to 0 until edited`);

      // a security with an ISIN is a bond or debenture: a deposit has none
      const kind = cell(cells, c.isin).trim() ? "bond" : kindOf(cell(cells, c.type), product);
      const payoutText = cell(cells, c.payout);
      const payout = payoutOf(payoutText) ?? (kind === "fd" ? "cumulative" : "yearly");
      const units = c.units >= 0 ? magnitude(cell(cells, c.units)) : null;
      const faceValue = c.faceValue >= 0 ? magnitude(cell(cells, c.faceValue)) : null;
      const isin = cell(cells, c.isin).toUpperCase() || null;
      const quantity: Dec = kind === "bond" && units && units.gt(0) ? units : ONE;

      const terms: FixedIncomeTerms = {
        kind,
        principal,
        rate: rate ?? ZERO,
        startDate: start,
        maturityDate: maturity,
        compounding: compoundingOf(payoutText, payout),
        payout,
        ...(issuer ? { issuer } : {}),
      };
      if (kind === "bond") {
        // the face value column is per unit on most sheets, the whole holding's on others (Wint: 4 units, "Face Value" 40000):
        // the one of the two that the invested amount is close to
        const perUnitFace = (f: Dec): Dec => {
          if (quantity.lte(1)) return f;
          const asPerUnit = f.times(quantity).minus(principal).abs();
          const asTotal = f.minus(principal).abs();
          return asTotal.lt(asPerUnit) ? f.div(quantity) : f;
        };
        terms.faceValue = faceValue && faceValue.gt(0) ? perUnitFace(faceValue) : principal.div(quantity);
        terms.couponRate = rate ?? ZERO;
        terms.couponFrequency = couponFrequencyOf(payoutOf(payoutText));
        // how the principal comes back: in instalments ("Quarterly", "Half Yearly", "Annually") or all at maturity
        const repays = c.principalFrequency >= 0 ? cell(cells, c.principalFrequency).trim() : "";
        if (repays) terms.principalFrequency = /matur|bullet|end/i.test(repays) ? "at_maturity" : couponFrequencyOf(payoutOf(repays));
        if (!faceValue) warnings.push(`${label}: no face value; using invested amount ÷ units`);
      }
      const serialised = serialiseTerms(terms);
      const symbol = fixedIncomeSymbol(terms, isin);
      const name = product ? (issuer && !product.includes(issuer) ? `${issuer} ${product}` : product) : `${issuer} ${kind === "fd" ? "FD" : "Bond"}`;
      instrumentsSeen.push({ symbol, ...(isin ? { isin } : {}), name, kind: kind === "fd" ? "fd" : "bond", currency: opts.accountCurrency, terms: serialised });
      rows.push({
        tradeDate: start,
        type: "OPENING_BALANCE",
        amount: principal,
        quantity,
        price: principal.div(quantity),
        fees: ZERO,
        taxes: ZERO,
        currency: opts.accountCurrency,
        narration: `${kind === "fd" ? "FD" : "Bond"} ${name} @ ${terms.rate.toFixed()}% to ${maturity}`,
        instrumentRef: { symbol, ...(isin ? { isin } : {}), name },
        rowIndex: i,
        raw: { ...rawOf(grid, cells), kind, terms: JSON.stringify(serialised) },
      });
    });

    return { rows, warnings, checkpoints: [], instrumentsSeen };
  },
};
