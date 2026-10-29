// EquityList ESOP grant export (CSV/XLSX): one row per grant with
//   grant id, grant date, quantity, strike, strike currency, vesting start,
//   cliff months, vesting months, (vesting frequency), expiry, (ticker, company)
//
// Emits per grant:
//   GRANT  on the grant date: quantity, price = strike, amount = quantity × strike
//          (the notional exercise cost), currency = strike currency. raw.vesting holds
//          the full tranche schedule as JSON so the engine can project the unvested
//          remainder (unvested ESOP is shown as "projected", excluded from
//          net worth; vested is valued at max(0, FMV − strike) × qty).
//   VEST   one per tranche dated ≤ asOf (today by default). Unvested tranches are
//          not rows — they are derived as GRANT.quantity − Σ VEST.quantity.
// Vesting model: nothing until the cliff, then `cliff/total` of the grant, then
// equal steps (monthly by default) with cumulative rounding so the last tranche
// absorbs the remainder. A different schedule in the real export replaces this.

import { ZERO, type Dec } from "@/core/model/decimal";
import { today, type IsoDate } from "@/core/model/dates";
import { parseDate } from "../generic/parse";
import type { CanonicalRow } from "../types";
import { addMonths, cellAt, dec, emptyResult, finishResult, findColumn, gridFor, isBlankRow, isPdfInput, rawOf } from "../bespoke/helpers";
import type { BespokeParser, ParseInput } from "../bespoke/types";

interface Cols {
  grantId: number;
  grantDate: number;
  quantity: number;
  strike: number;
  strikeCurrency: number;
  vestingStart: number;
  cliffMonths: number;
  vestingMonths: number;
  frequency: number;
  expiry: number;
  ticker: number;
  company: number;
  status: number;
  grantType: number;
}

function columns(headers: readonly string[]): Cols {
  return {
    grantId: findColumn(headers, ["grant id", "grant no", "grant number", "id", /grant (id|no|number|ref)/]),
    grantDate: findColumn(headers, ["grant date", "date of grant", /grant(ed)? date|date of grant/]),
    quantity: findColumn(headers, ["quantity", "options granted", "granted", "number of options", "qty", "shares", /quantity|options granted|granted|no of options|number of/]),
    strike: findColumn(headers, ["strike price", "strike", "exercise price", /strike|exercise price/]),
    strikeCurrency: findColumn(headers, ["strike currency", "currency", /currency/]),
    vestingStart: findColumn(headers, ["vesting start date", "vesting start", "vesting commencement date", "vest start", /vesting (start|commencement)|vest start/]),
    cliffMonths: findColumn(headers, ["cliff months", "cliff", /cliff/]),
    vestingMonths: findColumn(headers, ["vesting period months", "vesting months", "vesting period", "vesting duration", /vesting (period|months|duration)|total vesting/]),
    frequency: findColumn(headers, ["vesting frequency", "frequency", /frequency|vesting interval|vesting schedule/]),
    expiry: findColumn(headers, ["expiry date", "expiry", "expiration date", /expir/]),
    ticker: findColumn(headers, ["ticker", "symbol", /ticker|symbol/]),
    company: findColumn(headers, ["company", "company name", "employer", "issuer", /company|employer|issuer/]),
    status: findColumn(headers, [/status/]),
    grantType: findColumn(headers, ["grant type", "type", "plan", /grant type|option type|^type$|plan/]),
  };
}

const HEADERS = { required: [/grant/, /strike|exercise price/, /quantity|options|qty|granted/] };

function detectScore(input: ParseInput): number {
  if (isPdfInput(input)) return 0;
  const grid = gridFor(input, HEADERS);
  if (!grid) return 0;
  const c = columns(grid.headers);
  if (c.grantDate < 0 || c.quantity < 0 || c.strike < 0) return 0;
  let score = 0.7;
  if (c.grantId >= 0) score += 0.1;
  if (c.vestingStart >= 0 || c.vestingMonths >= 0 || c.cliffMonths >= 0) score += 0.1;
  if (c.expiry >= 0) score += 0.05;
  if (/equitylist|grant|esop/i.test(input.filename)) score += 0.05;
  return Math.min(1, score);
}

export interface VestTranche {
  date: IsoDate;
  quantity: Dec;
}

export interface VestingTerms {
  quantity: Dec;
  vestingStart: IsoDate;
  cliffMonths: number;
  vestingMonths: number;
  /** Months between tranches after the cliff: 1 monthly, 3 quarterly, 12 annually. */
  stepMonths: number;
}

/** Tranche schedule under the cliff-then-steps model described in the header comment. */
export function vestingSchedule(t: VestingTerms): VestTranche[] {
  if (t.vestingMonths <= 0) return [{ date: t.vestingStart, quantity: t.quantity }];
  const step = t.stepMonths > 0 ? t.stepMonths : 1;
  const months: number[] = [];
  let m = t.cliffMonths > 0 ? t.cliffMonths : step;
  while (m < t.vestingMonths) {
    months.push(m);
    m += step;
  }
  months.push(t.vestingMonths);
  const out: VestTranche[] = [];
  let vested = ZERO;
  for (const mm of months) {
    const cumulative = mm >= t.vestingMonths ? t.quantity : t.quantity.times(mm).div(t.vestingMonths).floor();
    const tranche = cumulative.minus(vested);
    if (tranche.gt(0)) out.push({ date: addMonths(t.vestingStart, mm), quantity: tranche });
    vested = cumulative;
  }
  return out;
}

function stepMonthsFor(frequency: string): number {
  const f = frequency.toLowerCase();
  if (/quarter/.test(f)) return 3;
  if (/half|semi/.test(f)) return 6;
  if (/annual|year/.test(f)) return 12;
  return 1;
}

function intCell(s: string): number | null {
  const d = dec(s);
  return d === null ? null : d.toNumber();
}

export const equitylistGrants: BespokeParser = {
  id: "equitylist_grants",
  cashMovements: false,
  label: "EquityList ESOP grants",
  accountTypes: ["esop_plan"],

  async detect(input) {
    return detectScore(input);
  },

  async parse(input, opts) {
    const result = emptyResult();
    const grid = gridFor(input, HEADERS);
    if (!grid) {
      result.warnings.push("Not a tabular file");
      return result;
    }
    const c = columns(grid.headers);
    if (c.grantDate < 0 || c.quantity < 0 || c.strike < 0) {
      result.warnings.push("Missing grant date / quantity / strike column");
      return result;
    }
    const asOf = opts.asOf ?? today();
    let askedForTicker = false;

    grid.rows.forEach((row, rowIndex) => {
      if (isBlankRow(row)) return;
      const sheetRow = grid.headerRow + 2 + rowIndex;
      const grantDate = parseDate(cellAt(row, c.grantDate), "auto");
      const quantity = dec(cellAt(row, c.quantity));
      const strike = dec(cellAt(row, c.strike));
      if (!grantDate || quantity === null || strike === null) {
        if (grantDate || quantity !== null) result.warnings.push(`Row ${sheetRow}: could not parse grant (date/quantity/strike)`);
        return;
      }
      const status = cellAt(row, c.status);
      if (status && /cancel|forfeit|lapsed|expired|terminated/i.test(status)) {
        result.warnings.push(`Row ${sheetRow}: grant status "${status}"; skipped (phase-2 EXPIRE rows)`);
        return;
      }
      const grantId = cellAt(row, c.grantId) || `row${sheetRow}`;
      const currency = (cellAt(row, c.strikeCurrency) || opts.accountCurrency || "USD").toUpperCase();
      const vestingStart = parseDate(cellAt(row, c.vestingStart), "auto") ?? grantDate;
      const cliffMonths = intCell(cellAt(row, c.cliffMonths)) ?? 0;
      const vestingMonths = intCell(cellAt(row, c.vestingMonths)) ?? 0;
      const stepMonths = stepMonthsFor(cellAt(row, c.frequency));
      const expiry = parseDate(cellAt(row, c.expiry), "auto");
      const ticker = (cellAt(row, c.ticker) || opts.ticker || "").toUpperCase();
      const company = cellAt(row, c.company);
      if (!ticker && !askedForTicker) {
        askedForTicker = true;
        result.warnings.push("No ticker column and no ticker given; instrument will be matched by company name only");
      }
      const instrumentRef = ticker
        ? { symbol: ticker, name: company || `${ticker} employee stock options` }
        : { name: company || "Employee stock options" };

      const schedule = vestingSchedule({ quantity: quantity.abs(), vestingStart, cliffMonths, vestingMonths, stepMonths });
      const base = { fees: ZERO, taxes: ZERO, currency, instrumentRef, price: strike, rowIndex };
      const grantRaw = rawOf(grid, row);
      Object.assign(grantRaw, {
        grantId,
        strike: strike.toFixed(),
        strikeCurrency: currency,
        vestingStart,
        cliffMonths: String(cliffMonths),
        vestingMonths: String(vestingMonths),
        stepMonths: String(stepMonths),
        vesting: JSON.stringify(schedule.map((s) => ({ date: s.date, quantity: s.quantity.toFixed() }))),
      });
      if (expiry) grantRaw.expiry = expiry;
      const grantType = cellAt(row, c.grantType);
      if (grantType) grantRaw.grantType = grantType;

      const grant: CanonicalRow = {
        ...base,
        tradeDate: grantDate,
        type: "GRANT",
        quantity: quantity.abs(),
        amount: quantity.abs().times(strike),
        narration: `Grant ${grantId}: ${quantity.abs().toFixed()} options @ ${strike.toFixed()} ${currency}` + (vestingMonths ? `, vests over ${vestingMonths}m` : "") + (cliffMonths ? ` (${cliffMonths}m cliff)` : "") + (expiry ? `, expires ${expiry}` : ""),
        raw: grantRaw,
      };
      result.rows.push(grant);

      schedule.forEach((tranche, k) => {
        if (tranche.date > asOf) return;
        const raw: Record<string, string> = { grantId, strike: strike.toFixed(), strikeCurrency: currency, vestDate: tranche.date, tranche: `${k + 1}/${schedule.length}` };
        if (expiry) raw.expiry = expiry;
        const vest: CanonicalRow = {
          ...base,
          tradeDate: tranche.date,
          type: "VEST",
          quantity: tranche.quantity,
          amount: tranche.quantity.times(strike),
          narration: `Vest ${grantId} ${k + 1}/${schedule.length}: ${tranche.quantity.toFixed()} options`,
          raw,
        };
        result.rows.push(vest);
      });
    });
    return finishResult(result);
  },
};
