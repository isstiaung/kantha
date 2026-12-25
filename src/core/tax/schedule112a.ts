// Schedule 112A of the income-tax return for one financial year: its rows, and the CSV file the department's return utility
// takes. Pure TS: no DB, no Tauri, no DOM. Built ON gains.ts: the rows are its lines with charge 112A and
// term long, nothing is worked out a second time, and the schedule's balance is checked against its figure.
//
// THE FILE (from the templates and the "HelpCSV" and "Schedule 112A" sheets inside the utilities, read 25 Dec 2026):
//   one header row copied from the template, then one row of 14 cells per entry, comma-separated, CRLF line ends, no dates.
//     1a  BE (bought on or before 31 Jan 2018) or AE (after)
//     2   ISIN; INNOTAVAILAB when there is none; INNOTREQUIRD on the combined AE row
//     3   name, letters and digits only, at most 125; CONSOLIDATED on the combined AE row
//     4   units                  up to 4 decimals; blank on the combined AE row
//     5   sale price per unit    up to 4 decimals; blank on the combined AE row
//     6   full value of consideration: ROUND(4 × 5) where 4 and 5 are given, else the total, whole rupees
//     7   cost without indexation: higher of 8 and 9, whole rupees
//     8   cost of acquisition    up to 4 decimals
//     9   lower of 6 and 11 (BE), whole rupees; 0 for AE
//     10  value per unit on 31 Jan 2018, up to 4 decimals; blank for AE
//     11  ROUND(4 × 10), whole rupees; 0 for AE
//     12  expenditure on the transfer, up to 4 decimals
//     13  ROUND(7 + 12)
//     14  6 − 13
//   Rounding is the sheet's own ROUND: half away from zero.
//
// CHOICES:
//   - Lots bought on or before 31 Jan 2018 are listed scrip-wise (BE), ONE ROW PER ISIN for the year: units, sale value, cost,
//     31 Jan 2018 value and expenses of all its lots and sales are summed, and columns 5 and 10 are the totals divided by the
//     units (so a split after 2018 or two sale prices still give the right totals). The law compares cost, 31 Jan 2018 value
//     and sale value LOT BY LOT; one combined row gives the same cost only when its lots fall on the same side of both
//     comparisons. Where they do not, the ISIN gets one row per side instead (at most four: the lower of value and sale price
//     is the value or the sale price, and the cost is above it or not), so the schedule never states a cost the law does not give.
//   - Lots bought after 31 Jan 2018 (AE) are one combined row, as the utility's help says, or one row per ISIN for whoever
//     prefers that (`after2018: "scripwise"`; the help describes only the combined row, so that form carries a reason code).
//   - A lot whose 31 Jan 2018 value is missing is NOT in the file: it is listed in `missing` and the schedule is incomplete.
//   - Expenditure (column 12) is what the ledger took off the sale: its fees and taxes, as gains.ts has them.
//   - Years: the layout is assessment year 2026-27's (financial year 2025-26). Later years have no form yet: the same layout
//     is written, with a reason code. Financial year 2024-25's form had one more field (sold before, or on or after, 23 Jul
//     2024) and its utility carries no CSV template and no word of that column in its help, so no file is written for it;
//     earlier years' utilities were not read, so none for them either. The rows are given for every year.

import type { Instrument } from "@/core/db/schema";
import { Decimal, ZERO, type Dec } from "@/core/model/decimal";
import type { NeedKind, TaxLine, TaxYear } from "./gains";

export type Itr112AForm = "ITR-2" | "ITR-3";

/** The financial year (by its starting year) whose return the layout below is of. */
export const SCHEDULE_112A_LAYOUT_FY = 2025;

/**
 * The header row of each form's CSV template, copied byte for byte from the template inside the department's Excel utility
 * (the ITR-2 cells are quoted and hold a line break before "(Col n)"; the spacing is the template's own).
 */
export const SCHEDULE_112A_HEADERS: Readonly<Record<Itr112AForm, { assessmentYear: string; utility: string; template: string; header: string }>> = {
  "ITR-2": {
    assessmentYear: "2026-27",
    utility: "ITR2_AY_26-27_V1.5",
    template: "112A & 115AD/CSV_112A.csv",
    header:
      '"Share/Unit acquired (On or before / after 31st Jan 2018)\n(Col 1a)","ISIN Code\n(Col 2)","Name of the Share/Unit \n(Col 3)","No. of Shares/Units \n(Col 4)","Sale-price per Share/Unit \n(Col 5)",' +
      '"Full Value of Consideration\nIf shares/units are acquired on or before 31st January, 2018 (Total Sale Value) (4*5) or  If  shares/units are acquired after 31st January, 2018 - Please enter Full Value of Consideration\n(Col 6)",' +
      '"Cost of acquisition without indexation (higher of 8 or 9 )\n(Col 7)","Cost of acquisition\n(Col 8)","If the long term capital asset was acquired before 01.02.2018, Lower of 6 & 11\n(Col 9)",' +
      '"Fair Market Value per share/unit as on 31st January,2018\n(Col 10)","Total Fair Market Value as on 31st January, 2018 of capital asset as per section 55(2)(ac)- (4*10)\n(Col 11)",' +
      '"Expenditure wholly and exclusively in connection with transfer\n(Col 12)","Total deductions (7+12)\n(Col 13)","Balance (6-13)  Item 7(a) of LTCG Schedule of ITR2\n(Col 14)"',
  },
  "ITR-3": {
    assessmentYear: "2026-27",
    utility: "ITR3_AY_26-27_V1.4",
    template: "112A & 115AD/CSV_112A and 115AD.csv",
    header:
      "Share/Unit acquired(1a),ISIN Code(2),Name of the Share/Unit(3),No. of Shares/Units(4),Sale-price per Share/Unit(5),Full Value of Consideration(Total Sale Value)(6) = 4 * 5,Cost of acquisition without indexation(7)," +
      'Cost of acquisition(8),If the long term capital asset was acquired before 01.02.2018(9),"Fair Market Value per share/unit as on 31st January,2018(10)",Total Fair Market Value of capital asset as per section 55(2)(ac)(11) = 4 * 10,' +
      "Expenditure wholly and exclusively in connection with transfer(12),Total deductions(13) = 7 + 12,Balance(14) = 6 - 13",
  },
};

export const ISIN_NOT_AVAILABLE = "INNOTAVAILAB";
export const ISIN_NOT_REQUIRED = "INNOTREQUIRD";
export const NAME_CONSOLIDATED = "CONSOLIDATED";
export const NAME_MAX_LENGTH = 125;
const LINE_END = "\r\n";

/** How a financial year's file stands. */
export type Schedule112ALayoutCode =
  | "ok" // the layout is that year's own
  | "form_not_published" // no return form for the year is out yet: written in the latest layout there is
  | "extra_field_not_confirmed" // FY 2024-25: the form had one more field and the utility does not show where the CSV takes it: no file
  | "layout_not_checked" // an earlier year: its utility was not read: no file
  | "before_section_112a"; // before 1 Apr 2018 there was no such schedule: no file

export function schedule112ALayout(fy: number): { code: Schedule112ALayoutCode; file: boolean } {
  if (fy === SCHEDULE_112A_LAYOUT_FY) return { code: "ok", file: true };
  if (fy > SCHEDULE_112A_LAYOUT_FY) return { code: "form_not_published", file: true };
  if (fy === 2024) return { code: "extra_field_not_confirmed", file: false };
  return { code: fy >= 2018 ? "layout_not_checked" : "before_section_112a", file: false };
}

/** One row of the schedule: the figures as the file states them (rounded as the utility rounds), by column. */
export interface Schedule112ARow {
  /** Column 1a. */
  acquired: "BE" | "AE";
  /** Column 2, as written. */
  isin: string;
  /** Column 3, as written. */
  name: string;
  /** Column 4; null: left blank (the combined row). */
  units: Dec | null;
  /** Column 5; null: left blank. */
  salePrice: Dec | null;
  /** Column 6. */
  saleValue: Dec;
  /** Column 7. */
  costForTax: Dec;
  /** Column 8. */
  cost: Dec;
  /** Column 9. */
  lowerOfSaleAndFmv: Dec;
  /** Column 10; null: left blank (bought after 31 Jan 2018). */
  fmvPerUnit: Dec | null;
  /** Column 11. */
  fmvTotal: Dec;
  /** Column 12. */
  expenses: Dec;
  /** Column 13. */
  deductions: Dec;
  /** Column 14. */
  balance: Dec;
  /** The 14 cells as the file has them. */
  cells: string[];
  /** The instrument (`taxKey` and id); null on the combined row. */
  instrumentKey: string | null;
  instrumentId: string | null;
  /** How many of the foundation's lines (a sale's lot each) the row adds up, and their gain for tax to the paisa. */
  lines: number;
  gainForTax: Dec;
}

/** Lots left out of the file because their 31 Jan 2018 value is not known, per instrument and reason. */
export interface Schedule112AMissing {
  instrumentKey: string;
  instrumentId: string;
  /** `fmv_2018`: no value given. `fmv_2018_restructured`: the units came out of another holding after 31 Jan 2018 and no rule gives their value. */
  kind: Extract<NeedKind, "fmv_2018" | "fmv_2018_restructured">;
  lots: number;
  /** Units sold, as they are sold. */
  units: Dec;
  /** What the foundation took for these lots meanwhile (on actual cost): in its totals, not in the file. */
  gainForTax: Dec;
}

export type Schedule112AReason =
  | "after2018_scripwise_not_in_help" // AE rows one per ISIN: the utility's help describes only the combined row
  | "isin_split_into_rows" // an ISIN has more than one BE row, because its lots fall on different sides of the law's comparison
  | "negative_expense_dropped" // a sale's fees and taxes came to less than nothing: column 12 cannot be negative, so it is 0 there
  | "no_rows"; // nothing was sold under s.112A as long-term that year

export interface Schedule112AOptions {
  /** Lots bought after 31 Jan 2018: one combined row (default), or one row per ISIN. */
  after2018?: "consolidated" | "scripwise";
}

export interface Schedule112A {
  fy: number;
  after2018: "consolidated" | "scripwise";
  rows: Schedule112ARow[];
  /** Sums of the rows' columns 6, 7, 8, 9, 11, 12, 13 and 14. */
  totals: Pick<Schedule112ARow, "saleValue" | "costForTax" | "cost" | "lowerOfSaleAndFmv" | "fmvTotal" | "expenses" | "deductions" | "balance">;
  missing: Schedule112AMissing[];
  /** False when a lot was left out for want of its 31 Jan 2018 value. */
  complete: boolean;
  /**
   * The schedule against the foundation: `schedule` is the rows' column 14 summed; `foundation` the year's net long-term
   * s.112A gain for tax before set-off and the exemption; `leftOut` the part of it that belongs to the lots in `missing`.
   * `difference` = schedule + leftOut − foundation: nothing but the file's rounding (whole rupees, four decimals a unit),
   * which `tolerance` bounds.
   */
  crossCheck: { schedule: Dec; foundation: Dec; leftOut: Dec; difference: Dec; tolerance: Dec; ok: boolean };
  layout: Schedule112ALayoutCode;
  reasons: Schedule112AReason[];
}

type NamedInstrument = Pick<Instrument, "isin" | "name">;

const round = (d: Dec, places: number): Dec => d.toDecimalPlaces(places, Decimal.ROUND_HALF_UP);
const floor0 = (d: Dec): Dec => Decimal.max(d, ZERO);
const plain = (d: Dec | null): string => (d === null ? "" : d.toFixed());

function isinCell(i: NamedInstrument | undefined): string {
  const isin = i?.isin?.trim().toUpperCase() ?? "";
  return /^IN[0-9A-Z]{10}$/.test(isin) ? isin : ISIN_NOT_AVAILABLE;
}

/** Letters and digits only, at most 125; a name with neither is the ISIN cell's text. */
function nameCell(i: NamedInstrument | undefined, fallback: string): string {
  const name = (i?.name ?? "").replace(/[^A-Za-z0-9]/g, "").slice(0, NAME_MAX_LENGTH);
  return name || fallback;
}

interface Sum {
  lines: number;
  units: Dec;
  sale: Dec;
  cost: Dec;
  fmv: Dec;
  expenses: Dec;
  /** The lots' cost as the law gives it, lot by lot. */
  lawCost: Dec;
  gainForTax: Dec;
}

const emptySum = (): Sum => ({ lines: 0, units: ZERO, sale: ZERO, cost: ZERO, fmv: ZERO, expenses: ZERO, lawCost: ZERO, gainForTax: ZERO });

function add(s: Sum, l: TaxLine, expense: Dec): void {
  s.lines++;
  s.units = s.units.plus(l.units);
  s.sale = s.sale.plus(l.consideration);
  s.cost = s.cost.plus(l.cost);
  s.fmv = s.fmv.plus(l.fmv2018?.total ?? ZERO);
  s.expenses = s.expenses.plus(expense);
  s.lawCost = s.lawCost.plus(l.costForTax ?? l.cost);
  s.gainForTax = s.gainForTax.plus(l.gainForTax);
}

const merge = (sums: readonly Sum[]): Sum =>
  sums.reduce<Sum>(
    (acc, s) => ({
      lines: acc.lines + s.lines,
      units: acc.units.plus(s.units),
      sale: acc.sale.plus(s.sale),
      cost: acc.cost.plus(s.cost),
      fmv: acc.fmv.plus(s.fmv),
      expenses: acc.expenses.plus(s.expenses),
      lawCost: acc.lawCost.plus(s.lawCost),
      gainForTax: acc.gainForTax.plus(s.gainForTax),
    }),
    emptySum(),
  );

/** The row's figures by the utility's own formulas, from exact totals. */
function rowOf(acquired: "BE" | "AE", isin: string, name: string, s: Sum, perUnit: boolean, instrument: { key: string; id: string } | null): Schedule112ARow {
  const units = perUnit ? round(s.units, 4) : null;
  const salePrice = units !== null && units.gt(0) ? round(s.sale.div(s.units), 4) : null;
  const saleValue = floor0(round(units !== null && salePrice !== null ? units.times(salePrice) : s.sale, 0));
  const fmvPerUnit = acquired === "BE" && units !== null && units.gt(0) ? round(s.fmv.div(s.units), 4) : null;
  const fmvTotal = fmvPerUnit !== null ? floor0(round(units!.times(fmvPerUnit), 0)) : ZERO;
  const cost = floor0(round(s.cost, 4));
  const lowerOfSaleAndFmv = acquired === "BE" ? Decimal.min(saleValue, fmvTotal) : ZERO;
  const costForTax = round(Decimal.max(cost, lowerOfSaleAndFmv), 0);
  const expenses = floor0(round(s.expenses, 4));
  const deductions = round(costForTax.plus(expenses), 0);
  const balance = saleValue.minus(deductions);
  const cells = [acquired, isin, name, plain(units), plain(salePrice), plain(saleValue), plain(costForTax), plain(cost), plain(lowerOfSaleAndFmv), plain(fmvPerUnit), plain(fmvTotal), plain(expenses), plain(deductions), plain(balance)];
  return { acquired, isin, name, units, salePrice, saleValue, costForTax, cost, lowerOfSaleAndFmv, fmvPerUnit, fmvTotal, expenses, deductions, balance, cells, instrumentKey: instrument?.key ?? null, instrumentId: instrument?.id ?? null, lines: s.lines, gainForTax: s.gainForTax };
}

/**
 * Schedule 112A for one financial year from the foundation's year (`capitalGains(...).years`): the long-term s.112A lines,
 * lots bought on or before 31 Jan 2018 scrip-wise and the rest combined or scrip-wise. `instruments` gives each line's ISIN
 * and name (the analytics context's `ctx.instruments`).
 */
export function schedule112A(year: Pick<TaxYear, "fy" | "lines" | "needs" | "buckets">, instruments: ReadonlyMap<string, NamedInstrument>, options: Schedule112AOptions = {}): Schedule112A {
  const after2018 = options.after2018 ?? "consolidated";
  const reasons = new Set<Schedule112AReason>();
  const own = year.lines.filter((l) => l.charge === "112A" && l.term === "long");
  const needOf = new Map<string, Schedule112AMissing["kind"]>();
  for (const n of year.needs) if (n.kind === "fmv_2018" || n.kind === "fmv_2018_restructured") needOf.set(`${n.saleTxnId}|${n.acquiredTxnId ?? ""}`, n.kind);

  const before = new Map<string, { id: string; key: string; sides: Map<string, Sum> }>();
  const after = new Map<string, { id: string; key: string; sum: Sum }>();
  const missing = new Map<string, Schedule112AMissing>();
  let leftOut = ZERO;
  for (const l of own) {
    if (l.grandfathered && l.fmv2018 === null) {
      // never written with a guess: listed, and the schedule is incomplete
      const kind = needOf.get(`${l.saleTxnId}|${l.acquiredTxnId ?? ""}`) ?? "fmv_2018";
      const m = missing.get(`${l.instrumentKey}|${kind}`) ?? { instrumentKey: l.instrumentKey, instrumentId: l.instrumentId, kind, lots: 0, units: ZERO, gainForTax: ZERO };
      m.lots++;
      m.units = m.units.plus(l.units);
      m.gainForTax = m.gainForTax.plus(l.gainForTax);
      missing.set(`${l.instrumentKey}|${kind}`, m);
      leftOut = leftOut.plus(l.gainForTax);
      continue;
    }
    let expense = l.consideration.minus(l.proceeds);
    if (expense.lt(0)) {
      reasons.add("negative_expense_dropped");
      expense = ZERO;
    }
    if (l.grandfathered) {
      // which side of the law's two comparisons the lot falls on: lots on one side add up to a row that gives the law's cost
      const fmv = l.fmv2018!.total;
      const lower = Decimal.min(fmv, l.consideration);
      const side = `${fmv.lte(l.consideration) ? "value" : "sale"}|${l.cost.gte(lower) ? "cost" : "lower"}`;
      const entry = before.get(l.instrumentKey) ?? { id: l.instrumentId, key: l.instrumentKey, sides: new Map<string, Sum>() };
      const sum = entry.sides.get(side) ?? emptySum();
      add(sum, l, expense);
      entry.sides.set(side, sum);
      before.set(l.instrumentKey, entry);
    } else {
      const entry = after.get(l.instrumentKey) ?? { id: l.instrumentId, key: l.instrumentKey, sum: emptySum() };
      add(entry.sum, l, expense);
      after.set(l.instrumentKey, entry);
    }
  }

  const rows: Schedule112ARow[] = [];
  const named = (id: string) => {
    const i = instruments.get(id);
    const isin = isinCell(i);
    return { isin, name: nameCell(i, isin) };
  };
  const byName = <T extends { id: string; key: string }>(entries: Iterable<T>): (T & { isin: string; name: string })[] =>
    [...entries].map((e) => ({ ...e, ...named(e.id) })).sort((x, y) => x.name.localeCompare(y.name) || x.isin.localeCompare(y.isin) || x.key.localeCompare(y.key));

  for (const e of byName(before.values())) {
    const sides = [...e.sides.entries()].sort(([x], [y]) => x.localeCompare(y)).map(([, s]) => s);
    const whole = merge(sides);
    // one row when the combined comparison gives the cost the law gives lot by lot; else a row per side, each exact
    const combined = Decimal.max(whole.cost, Decimal.min(whole.fmv, whole.sale));
    const parts = combined.eq(whole.lawCost) ? [whole] : sides;
    if (parts.length > 1) reasons.add("isin_split_into_rows");
    for (const s of parts) rows.push(rowOf("BE", e.isin, e.name, s, true, { key: e.key, id: e.id }));
  }
  if (after2018 === "scripwise") {
    if (after.size > 0) reasons.add("after2018_scripwise_not_in_help");
    for (const e of byName(after.values())) rows.push(rowOf("AE", e.isin, e.name, e.sum, true, { key: e.key, id: e.id }));
  } else if (after.size > 0) {
    rows.push(rowOf("AE", ISIN_NOT_REQUIRED, NAME_CONSOLIDATED, merge([...after.values()].map((e) => e.sum)), false, null));
  }
  if (rows.length === 0) reasons.add("no_rows");

  const total = (pick: (r: Schedule112ARow) => Dec): Dec => rows.reduce((acc, r) => acc.plus(pick(r)), ZERO);
  const totals: Schedule112A["totals"] = {
    saleValue: total((r) => r.saleValue),
    costForTax: total((r) => r.costForTax),
    cost: total((r) => r.cost),
    lowerOfSaleAndFmv: total((r) => r.lowerOfSaleAndFmv),
    fmvTotal: total((r) => r.fmvTotal),
    expenses: total((r) => r.expenses),
    deductions: total((r) => r.deductions),
    balance: total((r) => r.balance),
  };

  // against the foundation: its buckets' net, before any set-off and before the yearly exemption
  const foundation = year.buckets.filter((b) => b.charge === "112A" && b.term === "long").reduce((acc, b) => acc.plus(b.net), ZERO);
  const difference = totals.balance.plus(leftOut).minus(foundation);
  // a row rounds four figures to whole rupees, and two per-unit figures to four decimals
  const tolerance = rows.reduce((acc, r) => acc.plus(3).plus((r.units ?? ZERO).times("0.0001")), ZERO);
  return {
    fy: year.fy,
    after2018,
    rows,
    totals,
    missing: [...missing.values()].sort((x, y) => x.instrumentKey.localeCompare(y.instrumentKey) || x.kind.localeCompare(y.kind)),
    complete: missing.size === 0,
    crossCheck: { schedule: totals.balance, foundation, leftOut, difference, tolerance, ok: difference.abs().lte(tolerance) },
    layout: schedule112ALayout(year.fy).code,
    reasons: [...reasons],
  };
}

export interface Schedule112AFile {
  form: Itr112AForm;
  fy: number;
  layout: Schedule112ALayoutCode;
  /** The whole file; null when no file is written for the year (`layout` says why). */
  text: string | null;
  /** The file as the app's export path takes it (`ExportFile` of src/core/export): a name and the bytes; null with `text`. */
  file: { name: string; bytes: Uint8Array } | null;
  /** False when lots were left out for want of a 31 Jan 2018 value: the file must not be filed as it is. */
  complete: boolean;
  missing: Schedule112AMissing[];
  rows: number;
}

/** "2025-26" for 2025: the year in a file's name is written in code, never from the catalog. */
const fyKey = (fy: number): string => `${fy}-${String((fy + 1) % 100).padStart(2, "0")}`;

/** The schedule as the CSV file of one return form's utility. */
export function schedule112ACsv(schedule: Schedule112A, form: Itr112AForm): Schedule112AFile {
  const layout = schedule112ALayout(schedule.fy);
  const base = { form, fy: schedule.fy, layout: layout.code, complete: schedule.complete, missing: schedule.missing, rows: schedule.rows.length };
  if (!layout.file) return { ...base, text: null, file: null };
  // every cell is letters, digits, a point or a minus sign: nothing to quote
  const text = [SCHEDULE_112A_HEADERS[form].header, ...schedule.rows.map((r) => r.cells.join(","))].join(LINE_END) + LINE_END;
  const name = `schedule-112a-${form === "ITR-2" ? "itr2" : "itr3"}-fy${fyKey(schedule.fy)}.csv`;
  return { ...base, text, file: { name, bytes: new TextEncoder().encode(text) } };
}
