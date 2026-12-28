// EPFO member passbook (portal XLS download, or the PDF through the generic table
// extractor). Columns: Wage Month, Transaction Date, Transaction Type, Particulars,
// Employee Share, Employer Share, Pension Share, Withdrawals.
//
// Each contribution row is one DEPOSIT of employee + employer share. The pension
// (EPS) share is kept in raw.pensionShare and not booked: the app values the
// account at the passbook's running balance, which excludes EPS (it funds a pension
// formula, not a balance). Annual interest rows are INTEREST, claims are WITHDRAWAL,
// "OB" rows are OPENING_BALANCE, and the Closing Balance row becomes the balance
// checkpoint. The parser checks that its own running total reaches that figure.

import { ZERO, type Dec } from "@/core/model/decimal";
import type { CanonicalRow, Grid } from "@/core/importers/types";
import { parseDate } from "@/core/importers/generic/parse";
import type { BespokeParser, ParseInput, ParseOptions, ParseResult, ParsedCheckpoint } from "@/core/importers/bespoke/types";
import { cell, findHeader, findHeaderRe, gridFor, isBlankRow, magnitude, rawOf, safeGrid } from "@/core/importers/readerKit";
import { money as showMoney } from "@/strings/format";

const H = {
  wageMonth: ["Wage Month", "Month"],
  date: ["Transaction Date", "Date of Credit", "Date", "Txn Date"],
  type: ["Transaction Type", "Type", "Txn Type"],
  particulars: ["Particulars", "Description", "Narration"],
  employee: ["Employee Share", "Employee", "EE Share"],
  employer: ["Employer Share", "Employer", "ER Share"],
  pension: ["Pension Share", "Pension", "EPS"],
  withdrawals: ["Withdrawals", "Withdrawal", "Withdrawal Amount"],
};

const OPENING_RE = /opening balance|^ob\b/i;
const INTEREST_RE = /\bint\b|interest/i;
const CLOSING_RE = /closing balance|^cb\b|^total\b/i;
const WITHDRAWAL_RE = /claim|withdraw|advance|settle|transfer out/i;

interface Cols {
  wageMonth: number;
  date: number;
  type: number;
  particulars: number;
  employee: number;
  employer: number;
  pension: number;
  withdrawals: number;
  /** Separate withdrawal share columns ("Withdrawal Employee Share"…) when the passbook splits them. */
  withdrawalParts: number[];
}

function columns(grid: Grid): Cols {
  const h = grid.headers;
  const withdrawalParts = h.map((x, i) => (/withdraw/i.test(x) && /share|employee|employer|pension/i.test(x) ? i : -1)).filter((i) => i >= 0);
  const notWithdrawal = (i: number) => !/withdraw/i.test(h[i] ?? "");
  const pick = (aliases: string[]) => {
    const i = findHeader(h, aliases);
    return i >= 0 && notWithdrawal(i) ? i : h.findIndex((x, j) => notWithdrawal(j) && aliases.some((a) => x.toLowerCase().startsWith(a.toLowerCase())));
  };
  return {
    wageMonth: findHeader(h, H.wageMonth),
    date: findHeader(h, H.date),
    type: findHeader(h, H.type),
    particulars: findHeader(h, H.particulars),
    employee: pick(H.employee),
    employer: pick(H.employer),
    pension: pick(H.pension),
    withdrawals: withdrawalParts.length > 0 ? -1 : findHeaderRe(h, /^withdrawals?(\s|$)/i),
    withdrawalParts,
  };
}

export const epfoPassbook: BespokeParser = {
  id: "epfo_passbook",
  label: "EPFO member passbook (XLS / PDF)",
  accountTypes: ["epf"],

  async detect(input: ParseInput): Promise<number> {
    const grid = await safeGrid(input);
    if (!grid) return 0;
    const c = columns(grid);
    const shares = (c.employee >= 0 ? 1 : 0) + (c.employer >= 0 ? 1 : 0);
    if (c.wageMonth >= 0 && shares === 2) return 0.95;
    if (shares === 2 && c.pension >= 0) return 0.85;
    if (/epf|passbook/i.test(input.filename) && shares >= 1) return 0.6;
    return 0;
  },

  async parse(input: ParseInput, opts: ParseOptions): Promise<ParseResult> {
    const grid = await gridFor(input);
    const c = columns(grid);
    const warnings: string[] = [];
    const rows: CanonicalRow[] = [];
    const checkpoints: ParsedCheckpoint[] = [];
    const currency = opts.accountCurrency || "INR";
    if (c.date < 0 || c.employee < 0 || c.employer < 0) {
      warnings.push("Missing Transaction Date / Employee Share / Employer Share columns");
      return { rows, warnings, checkpoints, instrumentsSeen: [] };
    }

    let running = ZERO;
    let closing: { date: string; value: Dec; pension: Dec | null } | null = null;
    let openings = 0;

    grid.rows.forEach((cells, i) => {
      if (isBlankRow(cells)) return;
      const particulars = cell(cells, c.particulars);
      const type = cell(cells, c.type).toUpperCase();
      const date = parseDate(cell(cells, c.date), "auto");
      const employee = magnitude(cell(cells, c.employee)) ?? ZERO;
      const employer = magnitude(cell(cells, c.employer)) ?? ZERO;
      const pension = c.pension >= 0 ? (magnitude(cell(cells, c.pension)) ?? ZERO) : ZERO;
      const withdrawalParts = c.withdrawalParts.map((j) => magnitude(cell(cells, j)) ?? ZERO);
      const withdrawal = c.withdrawals >= 0 ? (magnitude(cell(cells, c.withdrawals)) ?? ZERO) : withdrawalParts.reduce((a, b) => a.plus(b), ZERO);
      const shares = employee.plus(employer);
      const raw = { ...rawOf(grid, cells), pensionShare: pension.toFixed() };

      if (CLOSING_RE.test(particulars) || (type === "" && CLOSING_RE.test(cell(cells, 0)))) {
        if (!date) {
          warnings.push(`Row ${i + 1}: closing balance row has no date; checkpoint uses the last transaction date`);
        }
        closing = { date: date ?? "", value: shares, pension: c.pension >= 0 ? pension : null };
        return;
      }
      if (!date) {
        if (shares.gt(0) || withdrawal.gt(0)) warnings.push(`Row ${i + 1}: unparsable date "${cell(cells, c.date)}"; skipped`);
        return;
      }
      const base = { tradeDate: date, fees: ZERO, taxes: ZERO, currency, narration: particulars || type, rowIndex: i, raw } as const;

      if (OPENING_RE.test(particulars) || type === "OB") {
        openings++;
        running = running.plus(shares);
        rows.push({ ...base, type: "OPENING_BALANCE", amount: shares });
        return;
      }
      if (INTEREST_RE.test(particulars) || type === "INT") {
        running = running.plus(shares);
        rows.push({ ...base, type: "INTEREST", amount: shares });
        return;
      }
      if (withdrawal.gt(0) || type === "DR" || WITHDRAWAL_RE.test(particulars)) {
        // Some layouts put the claim in the share columns with type DR instead of a withdrawal column.
        const amount = withdrawal.gt(0) ? withdrawal : shares;
        if (amount.isZero()) return void warnings.push(`Row ${i + 1}: withdrawal row without an amount; skipped`);
        running = running.minus(amount);
        rows.push({ ...base, type: "WITHDRAWAL", amount });
        return;
      }
      if (shares.gt(0)) {
        running = running.plus(shares);
        const wm = c.wageMonth >= 0 ? cell(cells, c.wageMonth) : "";
        rows.push({ ...base, type: "DEPOSIT", amount: shares, narration: particulars || `Contribution${wm ? ` for ${wm}` : ""}` });
        return;
      }
      if (pension.gt(0)) {
        warnings.push(`Row ${i + 1}: pension-only row (${showMoney(pension, currency)}) kept in raw, not booked`);
      }
    });

    if (openings > 1) warnings.push(`${openings} opening-balance rows: when importing several years keep only the earliest, the rest double count`);
    const last = rows[rows.length - 1];
    if (closing !== null) {
      const cb = closing as { date: string; value: Dec; pension: Dec | null };
      const date = cb.date || last?.tradeDate;
      if (date) {
        checkpoints.push({ date, kind: "balance", value: cb.value, currency });
        if (!running.eq(cb.value)) warnings.push(`Passbook closing balance ${showMoney(cb.value, currency)} differs from the sum of rows ${showMoney(running, currency)}; a row may be missing or misread`);
      }
    } else {
      warnings.push(`No closing balance row; computed balance is ${showMoney(running, currency)} (not recorded as a checkpoint)`);
    }
    return { rows, warnings, checkpoints, instrumentsSeen: [] };
  },
};
