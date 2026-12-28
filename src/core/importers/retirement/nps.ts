// NPS transaction statement from Protean (NSDL) CRA, as CSV or as PDF through the
// generic table extractor, flattened to: Date, Particulars, Scheme Name, Units, NAV,
// Amount, Charges. Contributions are BUYs per scheme (quantity = units, price = NAV),
// unit redemptions towards charges are SELL + FEE pairs (net cash zero, units down),
// standalone charges are FEE rows, and "Closing Balance" rows become holding
// checkpoints per scheme.
//
// Scheme symbols are derived, not given by the CRA: NPS-<PFM>-<SCHEME>-<TIER>, e.g.
// "SBI PENSION FUND SCHEME E - TIER I" → NPS-SBI-E-T1. The full name is kept so the
// mapping step can show it and the price fetcher can match NPS Trust NAV files.

import { ZERO, type Dec } from "@/core/model/decimal";
import type { CanonicalRow, Grid } from "@/core/importers/types";
import { parseDate } from "@/core/importers/generic/parse";
import type { BespokeParser, InstrumentSeen, ParseInput, ParseOptions, ParseResult, ParsedCheckpoint } from "@/core/importers/bespoke/types";
import { cell, findHeader, groupIdFor, gridFor, isBlankRow, magnitude, rawOf, safeGrid, signed } from "@/core/importers/readerKit";
import { quantity as showUnits } from "@/strings/format";

const H = {
  date: ["Date", "Transaction Date", "Txn Date", "Value Date"],
  particulars: ["Particulars", "Description", "Narration", "Transaction Type", "Type"],
  scheme: ["Scheme Name", "Scheme", "Fund"],
  units: ["Units", "Unit", "Quantity"],
  nav: ["NAV", "Unit Price", "Price"],
  amount: ["Amount", "Amount (Rs.)", "Amount (INR)", "Value"],
  charges: ["Charges", "Charge", "Fees", "Fee"],
};

const CLOSING_RE = /closing|balance|units held|total units|holding/i;
const SELL_RE = /redemption|redeem|withdraw|switch[- ]?out|deduct/i;
const PFM_CODES: [RegExp, string][] = [
  [/\bSBI\b/i, "SBI"],
  [/\bLIC\b/i, "LIC"],
  [/\bUTI\b/i, "UTI"],
  [/\bHDFC\b/i, "HDFC"],
  [/\bICICI\b/i, "ICICI"],
  [/\bKOTAK\b/i, "KOTAK"],
  [/ADITYA BIRLA|\bABSL\b|BIRLA/i, "ABSL"],
  [/\bTATA\b/i, "TATA"],
  [/\bMAX\b/i, "MAX"],
  [/\bAXIS\b/i, "AXIS"],
  [/\bDSP\b/i, "DSP"],
];

/** "SBI PENSION FUND SCHEME E - TIER I" → "NPS-SBI-E-T1"; unknown shapes fall back to a slug of the name. */
export function npsSchemeSymbol(name: string): string {
  const n = name.toUpperCase().replace(/\s+/g, " ").trim();
  const pfm = PFM_CODES.find(([re]) => re.test(n))?.[1];
  const scheme = n.match(/SCHEME\s*-?\s*([ECGA])\b/)?.[1] ?? (/TAX\s*SAVER/.test(n) ? "TS" : undefined);
  const tierM = n.match(/TIER\s*-?\s*(II|I|1|2)\b/);
  const tier = tierM ? (tierM[1] === "II" || tierM[1] === "2" ? "T2" : "T1") : undefined;
  // the same scheme bought without a point of presence is its own scheme, with its own NAV ("… TIER II DIRECT")
  const direct = /\bDIRECT$/.test(n) ? "-DIRECT" : "";
  if (pfm && scheme) return `NPS-${pfm}-${scheme}-${tier ?? "T1"}${direct}`;
  const slug = n.replace(/PENSION FUND|SCHEME|LIMITED|LTD|PRIVATE|PVT/g, "").replace(/[^A-Z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 24);
  return `NPS-${slug || "SCHEME"}`;
}

interface Cols {
  date: number;
  particulars: number;
  scheme: number;
  units: number;
  nav: number;
  amount: number;
  charges: number;
}

function columns(grid: Grid): Cols {
  const h = grid.headers;
  return {
    date: findHeader(h, H.date),
    particulars: findHeader(h, H.particulars),
    scheme: findHeader(h, H.scheme),
    units: findHeader(h, H.units),
    nav: findHeader(h, H.nav),
    amount: findHeader(h, H.amount),
    charges: findHeader(h, H.charges),
  };
}

export const npsStatement: BespokeParser = {
  id: "nps_protean_statement",
  label: "NPS transaction statement, Protean CRA (CSV / PDF)",
  accountTypes: ["nps"],

  async detect(input: ParseInput): Promise<number> {
    const grid = await safeGrid(input);
    if (!grid) return 0;
    const c = columns(grid);
    if (c.scheme < 0 || c.units < 0 || c.nav < 0) return 0;
    // Mutual-fund order books (Coin, CAS extracts) also have scheme/units/NAV; an ISIN or folio column marks them as not NPS.
    if (grid.headers.some((h) => /\bisin\b|folio/i.test(h))) return 0;
    const mentionsNps = grid.rows.some((r) => r.some((x) => /pension fund|tier\s*-?\s*i/i.test(x))) || /nps|protean|cra/i.test(input.filename);
    return mentionsNps ? 0.95 : 0.4;
  },

  async parse(input: ParseInput, opts: ParseOptions): Promise<ParseResult> {
    const grid = await gridFor(input);
    const c = columns(grid);
    const warnings: string[] = [];
    const rows: CanonicalRow[] = [];
    const checkpoints: ParsedCheckpoint[] = [];
    const seen = new Map<string, InstrumentSeen>();
    const currency = opts.accountCurrency || "INR";
    if (c.date < 0 || c.scheme < 0 || c.units < 0) {
      warnings.push("Missing Date / Scheme Name / Units columns");
      return { rows, warnings, checkpoints, instrumentsSeen: [] };
    }
    const closingUnits = new Map<string, Dec>();
    const runningUnits = new Map<string, Dec>();
    const bump = (m: Map<string, Dec>, k: string, d: Dec) => m.set(k, (m.get(k) ?? ZERO).plus(d));

    grid.rows.forEach((cells, i) => {
      if (isBlankRow(cells)) return;
      const date = parseDate(cell(cells, c.date), "auto");
      const particulars = cell(cells, c.particulars);
      const schemeName = cell(cells, c.scheme).replace(/\s+/g, " ");
      const units = signed(cell(cells, c.units));
      const nav = c.nav >= 0 ? magnitude(cell(cells, c.nav)) : null;
      const amount = c.amount >= 0 ? magnitude(cell(cells, c.amount)) : null;
      const charges = c.charges >= 0 ? (magnitude(cell(cells, c.charges)) ?? ZERO) : ZERO;
      const raw = rawOf(grid, cells);
      if (!date) {
        if (units && !units.isZero()) warnings.push(`Row ${i + 1}: unparsable date "${cell(cells, c.date)}"; skipped`);
        return;
      }
      const symbol = schemeName ? npsSchemeSymbol(schemeName) : "";
      const ref = symbol ? { symbol, name: schemeName } : undefined;
      if (ref && !seen.has(symbol)) seen.set(symbol, { ...ref, kind: "nps_scheme", currency });
      const base = { tradeDate: date, fees: ZERO, taxes: ZERO, currency, narration: `${particulars}${schemeName ? ` · ${schemeName}` : ""}`, rowIndex: i, raw } as const;

      if (CLOSING_RE.test(particulars)) {
        if (!ref || !units) return void warnings.push(`Row ${i + 1}: closing row without scheme/units; skipped`);
        closingUnits.set(symbol, units);
        checkpoints.push({ date, kind: "holding", instrumentRef: ref, quantity: units, ...(amount ? { value: amount } : {}), currency });
        return;
      }
      if (!ref || !units || units.isZero()) {
        if (charges.gt(0)) {
          rows.push({ ...base, type: "FEE", amount: charges, narration: particulars || "NPS charges" });
          return;
        }
        if (amount && !amount.isZero()) warnings.push(`Row ${i + 1}: amount without scheme/units ("${particulars}"); skipped`);
        return;
      }
      const qty = units.abs();
      const price = nav && !nav.isZero() ? nav : null;
      const value = amount && !amount.isZero() ? amount : price ? qty.times(price) : null;
      if (!value) return void warnings.push(`Row ${i + 1}: no amount or NAV for ${schemeName}; skipped`);

      if (units.lt(0) || SELL_RE.test(particulars)) {
        // Charges recovered by redeeming units: the SELL credits cash and the FEE takes it back.
        const group = charges.gt(0) ? { groupId: groupIdFor("nps", date, symbol, String(i)) } : {};
        bump(runningUnits, symbol, qty.neg());
        rows.push({ ...base, ...group, type: "SELL", quantity: qty, ...(price ? { price } : {}), amount: value, instrumentRef: ref });
        if (charges.gt(0)) rows.push({ ...base, ...group, type: "FEE", amount: charges, narration: `${particulars} (charges)` });
        return;
      }
      bump(runningUnits, symbol, qty);
      rows.push({ ...base, type: "BUY", quantity: qty, ...(price ? { price } : {}), amount: value, fees: charges, instrumentRef: ref });
    });

    for (const [symbol, closing] of closingUnits) {
      const computed = runningUnits.get(symbol) ?? ZERO;
      if (!computed.eq(closing)) warnings.push(`${symbol}: statement closing units ${showUnits(closing)} differ from the sum of rows ${showUnits(computed)}; earlier statements or an opening balance are needed`);
    }
    return { rows, warnings, checkpoints, instrumentsSeen: [...seen.values()] };
  },
};
