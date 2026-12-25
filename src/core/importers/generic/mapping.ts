// Column mapping: Grid → CanonicalRow[]. Also the heuristic that proposes a mapping
// for an unseen layout. Pure functions.

import { ZERO, type Dec } from "@/core/model/decimal";
import type { AccountType, TransactionType } from "@/core/model/enums";
import type { CanonicalRow, Grid } from "../types";
import { inferDateFormat, parseAmount, parseAmountDetailed, parseDate, type DateFormat } from "./parse";
import { quantity as showUnits } from "@/strings/format";
import { paidToSomebody } from "@/core/spending/party";

export type AmountMapping =
  /** Separate debit and credit columns (HDFC, Canara, BOI…). */
  | { mode: "debit_credit"; debit: string; credit: string }
  /**
   * One amount column. An explicit "Cr"/"Dr" marker on the cell always wins; otherwise
   * `debitIsNegative` says which sign is a debit (true: bank exports with −ve debits;
   * false: card statements where spends are plain positives).
   */
  | { mode: "signed"; column: string; debitIsNegative: boolean }
  /** One unsigned amount column plus a type column whose values in `debitValues` mark debits (Axis "DR"/"CR"). */
  | { mode: "typed"; column: string; typeColumn: string; debitValues: string[] };

export interface TypeRule {
  /** Regex source tested against the narration; first match wins. */
  pattern: string;
  /** Regex flags; defaults to "i". */
  flags?: string;
  type: TransactionType;
  /** Only applies to rows flowing this way; a "FEE" rule should not catch a fee *reversal* credit. */
  direction?: "debit" | "credit";
}

export interface ColumnMapping {
  version: 1;
  /** 0-based header row in the source sheet (passed to parseFile). */
  headerRow: number;
  /** 0-based sheet row of the first data row; defaults to headerRow + 1. */
  dataStartRow?: number;
  sheet?: string | number;
  date: string;
  dateFormat: DateFormat;
  amount: AmountMapping;
  balance?: string;
  /** A column beside the balance that says whether it is "Dr" (overdrawn, negative) or "Cr". */
  balanceTypeColumn?: string;
  narration?: string;
  /** Further columns appended to the narration with a space (DBS splits it over Ref1/Ref2/Ref3). */
  narrationExtra?: string[];
  quantity?: string;
  price?: string;
  fees?: string;
  taxes?: string;
  symbol?: string;
  isin?: string;
  name?: string;
  currency: string;
  typeRules?: TypeRule[];
  /** Regex (flags "i") on the row's cells joined with a space; matching rows are skipped. */
  skipRowPattern?: string;
}

export interface MappingError {
  /** Index into `grid.rows`; −1 for mapping-level problems (missing column, bad regex). */
  rowIndex: number;
  message: string;
}

export interface ApplyResult {
  rows: CanonicalRow[];
  errors: MappingError[];
}

type Direction = "debit" | "credit";

/** Rows whose first cell / narration starts like this and lack a date or amount are footers, not errors. */
const FOOTER_RE =
  /^(total|grand\s*total|sub\s*total|opening|closing|statement\s+summary|balance\s+(b\/f|c\/f|brought|carried|forward)|\*|generated|end\s+of|page\s+\d|note[s:]|disclaimer|this\s+is\s+a)/i;

function isBlank(c: string | undefined): boolean {
  return c === undefined || c.trim() === "";
}

function compileRegex(source: string, flags: string | undefined, what: string, errors: MappingError[]): RegExp | null {
  try {
    return new RegExp(source, flags ?? "i");
  } catch (e) {
    errors.push({ rowIndex: -1, message: `Invalid ${what} regex /${source}/: ${(e as Error).message}` });
    return null;
  }
}

export function defaultTypeFor(direction: Direction, accountType: AccountType): TransactionType {
  if (accountType === "credit_card") return direction === "debit" ? "CARD_SPEND" : "CARD_PAYMENT";
  return direction === "debit" ? "WITHDRAWAL" : "DEPOSIT";
}

type AmountResult = { ok: true; magnitude: Dec; direction: Direction } | { ok: false; error?: string };

/** "Dr." → "dr": a type cell compared without case, spaces or a trailing full stop. */
function normMarker(v: string): string {
  return v.trim().toLowerCase().replace(/\.$/, "");
}

/** The values a typed column may use for a credit; anything that is neither these nor one of the mapping's debit values is an error. */
const CREDIT_MARKERS = new Set(["cr", "c", "credit", "deposit"]);
/** What a balance Dr/Cr column writes for an overdrawn (negative) balance. */
const DEBIT_MARKERS = new Set(["dr", "d", "debit"]);

function typedDirection(value: string, m: Extract<AmountMapping, { mode: "typed" }>): Direction | null {
  const v = normMarker(value);
  if (v === "") return null;
  if (m.debitValues.some((dv) => normMarker(dv) === v)) return "debit";
  return CREDIT_MARKERS.has(v) ? "credit" : null;
}

/**
 * What a blank type cell means: when every marked row of the column carries the same one marker (a card statement
 * that writes "CR" on credits only), a blank is the other direction; otherwise a blank says nothing.
 */
function blankTypedDirection(grid: Grid, m: Extract<AmountMapping, { mode: "typed" }>, amountCol: number, typeCol: number): Direction | null {
  const seen = new Set<string>();
  for (const cells of grid.rows) {
    if (parseAmount(cells[amountCol] ?? "") === null) continue;
    const v = normMarker(cells[typeCol] ?? "");
    if (v !== "") seen.add(v);
  }
  if (seen.size !== 1) return null;
  const only = typedDirection([...seen][0]!, m);
  return only === "debit" ? "credit" : only === "credit" ? "debit" : null;
}

function resolveAmount(cells: readonly string[], m: AmountMapping, cols: Record<string, number>, blankTyped: Direction | null = null): AmountResult {
  switch (m.mode) {
    case "debit_credit": {
      const dp = parseAmountDetailed(cells[cols.debit!] ?? "");
      const cp = parseAmountDetailed(cells[cols.credit!] ?? "");
      const d = dp?.value ?? null;
      const c = cp?.value ?? null;
      if (d === null && c === null) return { ok: false };
      if (d !== null && c !== null && !d.isZero() && !c.isZero()) {
        return { ok: false, error: `Both debit (${showUnits(d)}) and credit (${showUnits(c)}) present` };
      }
      // A cell that prints its own side ("2,000.00 Dr", "5,000.00 Cr") is that side, whichever column it is in.
      // An unmarked negative figure flips the column's meaning: HDFC prints a reversed card charge or failed ATM
      // withdrawal as "-1.00" under Withdrawal, i.e. money coming back (and a negative deposit is a debit).
      const side = (p: NonNullable<typeof dp>, column: Direction): Direction => (p.marker === "dr" ? "debit" : p.marker === "cr" ? "credit" : p.value.isNegative() ? (column === "debit" ? "credit" : "debit") : column);
      if (dp && d !== null && !d.isZero()) return { ok: true, magnitude: d.abs(), direction: side(dp, "debit") };
      if (cp && c !== null && !c.isZero()) return { ok: true, magnitude: c.abs(), direction: side(cp, "credit") };
      return { ok: true, magnitude: ZERO, direction: d !== null && c === null ? "debit" : "credit" };
    }
    case "signed": {
      const p = parseAmountDetailed(cells[cols.column!] ?? "");
      if (p === null) return { ok: false };
      let direction: Direction;
      if (p.marker === "dr") direction = "debit";
      else if (p.marker === "cr") direction = "credit";
      else if (m.debitIsNegative) direction = p.value.isNegative() ? "debit" : "credit";
      else direction = p.value.isNegative() ? "credit" : "debit";
      return { ok: true, magnitude: p.value.abs(), direction };
    }
    case "typed": {
      const v = parseAmount(cells[cols.column!] ?? "");
      if (v === null) return { ok: false };
      const cell = (cells[cols.typeColumn!] ?? "").trim();
      const direction = cell === "" ? blankTyped : typedDirection(cell, m);
      if (direction === null) return { ok: false, error: cell === "" ? "No debit/credit marker on the row" : `Unrecognised debit/credit marker "${cell}"` };
      return { ok: true, magnitude: v.abs(), direction };
    }
  }
}

/**
 * Apply a saved mapping to a parsed grid.
 *
 * - Rows with neither a parsable date nor a parsable amount are skipped silently
 *   (wrapped narration continuations, blank lines); so are rows that look like
 *   footers/totals/opening-balance lines and lack one of the two.
 * - Rows with a date but no amount (or vice versa) are reported in `errors`.
 * - Missing required columns (date, amount) abort with a rowIndex −1 error;
 *   missing optional columns are reported and ignored.
 */
export function applyMapping(grid: Grid, mapping: ColumnMapping, ctx: { accountType: AccountType }): ApplyResult {
  const errors: MappingError[] = [];
  const rows: CanonicalRow[] = [];

  const col = (name: string | undefined, label: string, required: boolean): number => {
    if (name === undefined || name === "") {
      if (required) errors.push({ rowIndex: -1, message: `Mapping has no ${label} column` });
      return -1;
    }
    const i = grid.headers.indexOf(name);
    if (i < 0) errors.push({ rowIndex: -1, message: `${label} column "${name}" not found in headers` });
    return i;
  };

  const dateCol = col(mapping.date, "date", true);
  const amountCols: Record<string, number> = {};
  const am = mapping.amount;
  if (am.mode === "debit_credit") {
    amountCols.debit = col(am.debit, "debit", true);
    amountCols.credit = col(am.credit, "credit", true);
  } else if (am.mode === "signed") {
    amountCols.column = col(am.column, "amount", true);
  } else {
    amountCols.column = col(am.column, "amount", true);
    amountCols.typeColumn = col(am.typeColumn, "type", true);
  }
  const required = [dateCol, ...Object.values(amountCols)];
  if (required.some((i) => i < 0)) return { rows, errors };

  const blankTyped = am.mode === "typed" ? blankTypedDirection(grid, am, amountCols.column!, amountCols.typeColumn!) : null;
  const balanceCol = col(mapping.balance, "balance", false);
  const balanceTypeCol = col(mapping.balanceTypeColumn, "balance Dr/Cr", false);
  const narrCol = col(mapping.narration, "narration", false);
  const narrExtraCols = (mapping.narrationExtra ?? []).map((n) => col(n, "narration", false)).filter((i) => i >= 0);
  const qtyCol = col(mapping.quantity, "quantity", false);
  const priceCol = col(mapping.price, "price", false);
  const feesCol = col(mapping.fees, "fees", false);
  const taxesCol = col(mapping.taxes, "taxes", false);
  const symbolCol = col(mapping.symbol, "symbol", false);
  const isinCol = col(mapping.isin, "isin", false);
  const nameCol = col(mapping.name, "name", false);

  const rules = (mapping.typeRules ?? [])
    .map((r) => ({ re: compileRegex(r.pattern, r.flags, "type rule", errors), type: r.type, direction: r.direction }))
    .filter((r): r is { re: RegExp; type: TransactionType; direction: TypeRule["direction"] } => r.re !== null);
  const skipRe = mapping.skipRowPattern ? compileRegex(mapping.skipRowPattern, "i", "skipRowPattern", errors) : null;

  const text = (cells: readonly string[], i: number): string | undefined => {
    if (i < 0) return undefined;
    const t = (cells[i] ?? "").replace(/\s+/g, " ").trim();
    return t === "" ? undefined : t;
  };
  const magnitude = (cells: readonly string[], i: number): Dec | undefined => {
    if (i < 0) return undefined;
    return parseAmount(cells[i] ?? "")?.abs();
  };

  const startOffset = Math.max(0, (mapping.dataStartRow ?? grid.headerRow + 1) - (grid.headerRow + 1));

  for (let i = startOffset; i < grid.rows.length; i++) {
    const cells = grid.rows[i]!;
    if (cells.every(isBlank)) continue;
    if (skipRe && skipRe.test(cells.join(" "))) continue;

    const date = parseDate(cells[dateCol] ?? "", mapping.dateFormat);
    const amount = resolveAmount(cells, am, amountCols, blankTyped);
    const narration = [text(cells, narrCol), ...narrExtraCols.map((i) => text(cells, i))].filter((t): t is string => t !== undefined).join(" ") || undefined;
    const firstCell = cells.find((c) => !isBlank(c))?.trim() ?? "";
    const footerish = FOOTER_RE.test(firstCell) || (narration !== undefined && FOOTER_RE.test(narration));

    if (date === null) {
      // No usable date: a footer/continuation line unless it carries an amount and doesn't look like one.
      if (!amount.ok && !amount.error) continue;
      if (footerish) continue;
      errors.push({ rowIndex: i, message: `Unparsable date "${(cells[dateCol] ?? "").trim()}"` });
      continue;
    }
    if (!amount.ok) {
      if (amount.error) errors.push({ rowIndex: i, message: amount.error });
      else if (!footerish) errors.push({ rowIndex: i, message: `Unparsable amount in row dated ${date}` });
      continue;
    }

    let type: TransactionType | undefined;
    // a bank's transfer line that names the other side is a payment to them: "charge" or "fees" in it is what the payer
    // typed, never the bank's word, so no rule makes it the bank's own fee
    const toSomebody = ctx.accountType === "bank" && amount.direction === "debit" && paidToSomebody(narration ?? null);
    for (const r of rules) {
      if (r.direction !== undefined && amount.ok && r.direction !== amount.direction) continue;
      if (r.type === "FEE" && toSomebody) continue;
      if (r.re.test(narration ?? "")) {
        type = r.type;
        break;
      }
    }
    type ??= defaultTypeFor(amount.direction, ctx.accountType);

    const raw: Record<string, string> = {};
    grid.headers.forEach((h, j) => {
      raw[h] = cells[j] ?? "";
    });

    const symbol = text(cells, symbolCol);
    const isin = text(cells, isinCol);
    const name = text(cells, nameCol);
    const instrumentRef =
      symbol !== undefined || isin !== undefined || name !== undefined
        ? {
            ...(symbol !== undefined ? { symbol } : {}),
            ...(isin !== undefined ? { isin } : {}),
            ...(name !== undefined ? { name } : {}),
          }
        : undefined;

    let balance = balanceCol >= 0 ? (parseAmount(cells[balanceCol] ?? "") ?? undefined) : undefined;
    if (balance !== undefined && balanceTypeCol >= 0) {
      const side = normMarker(cells[balanceTypeCol] ?? "");
      if (DEBIT_MARKERS.has(side)) balance = balance.abs().negated();
      else if (CREDIT_MARKERS.has(side)) balance = balance.abs();
    }
    const quantity = magnitude(cells, qtyCol);
    const price = magnitude(cells, priceCol);

    rows.push({
      tradeDate: date,
      type,
      amount: amount.magnitude,
      ...(quantity !== undefined ? { quantity } : {}),
      ...(price !== undefined ? { price } : {}),
      fees: magnitude(cells, feesCol) ?? ZERO,
      taxes: magnitude(cells, taxesCol) ?? ZERO,
      currency: mapping.currency,
      ...(narration !== undefined ? { narration } : {}),
      ...(instrumentRef ? { instrumentRef } : {}),
      ...(balance !== undefined ? { balance } : {}),
      rowIndex: i,
      raw,
    });
  }

  return { rows, errors };
}

// ---------------------------------------------------------------------------
// suggestMapping

const TYPE_VOCAB = new Set(["dr", "cr", "dr.", "cr.", "d", "c", "debit", "credit", "w", "withdrawal", "deposit"]);
const DEBIT_VALUE_RE = /^(dr\.?|d|debit|w|withdrawal)$/i;
const TYPE_HEADER_RE =
  /^(dr\s*[\/|-]\s*cr|cr\s*[\/|-]\s*dr|d\s*[\/|-]\s*c|c\s*[\/|-]\s*d|type|txn\.?\s*type|tran(saction)?\.?\s*type|debit\s*[\/|-]\s*credit|credit\s*[\/|-]\s*debit|(dr\/cr|cr\/dr)?\s*indicator)$/i;

const DATE_RE = /date|\bdt\b|\bdt\.$/i;
const DEBIT_RE = /withdraw|debit|\bdr\b|\bdr\.$/i;
const CREDIT_RE = /deposit|credit|\bcr\b|\bcr\.$/i;
const AMOUNT_RE = /amount|\bamt\b|\bamt\.$/i;
const BALANCE_RE = /balance|\bbal\b|\bbal\.$/i;
const NARRATION_RE = /narration|description|particulars|details|remarks|transaction|memo|\bdesc\b/i;
const NOT_NARRATION_RE = /date|\bdt\b|amount|\bamt\b|type|\bref|chq|cheque|\bno\.?$|number|\bid$|balance/i;
const QTY_RE = /\bqty\b|quantity|units/i;
const PRICE_RE = /price|\brate\b|\bnav\b/i;
const ISIN_RE = /isin/i;
const SYMBOL_RE = /symbol|ticker|scrip\s*code|trading\s*symbol/i;
const NAME_RE = /scheme\s*name|instrument|security\s*name|scrip\s*name|stock\s*name|fund\s*name|company/i;
const FEES_RE = /\bfees?\b|charges|brokerage|commission/i;
const TAXES_RE = /\btax(es)?\b|\bstt\b|\bgst\b|\btds\b|stamp/i;
const IDENTIFIER_RE = /\bref|chq|cheque|\bno\.?$|number|\bid$|utr|rrn|account/i;
const ISIN_SHAPE_RE = /^[A-Z]{2}[A-Z0-9]{9}\d$/;

export function suggestMapping(grid: Grid, ctx: { accountType: AccountType; currency: string }): ColumnMapping {
  const { headers, rows } = grid;
  const used = new Set<number>();

  const samples = (ci: number, n = 50): string[] => {
    const out: string[] = [];
    for (const r of rows) {
      const c = r[ci];
      if (c !== undefined && c.trim() !== "") out.push(c.trim());
      if (out.length >= n) break;
    }
    return out;
  };
  const fraction = (ci: number, pred: (c: string) => boolean): number => {
    const s = samples(ci);
    if (s.length === 0) return 0;
    return s.filter(pred).length / s.length;
  };
  const isNumericCol = (ci: number): boolean =>
    fraction(ci, (c) => parseAmount(c) !== null && parseDate(c, "auto") === null) >= 0.5;
  const dateScore = (ci: number): number => fraction(ci, (c) => parseDate(c, "auto") !== null);

  const pick = (re: RegExp, extra?: (ci: number) => boolean): number => {
    for (let ci = 0; ci < headers.length; ci++) {
      if (used.has(ci)) continue;
      if (!re.test(headers[ci]!)) continue;
      if (extra && !extra(ci)) continue;
      used.add(ci);
      return ci;
    }
    return -1;
  };
  const name = (ci: number): string | undefined => (ci >= 0 ? headers[ci] : undefined);

  // 1. Date: ranked header match, tie-broken by how many cells parse as dates.
  let dateCol = -1;
  {
    const rank = (h: string): number => {
      if (/^date$/i.test(h) || /txn|tran|trans/i.test(h)) return 0;
      if (/value/i.test(h)) return 2;
      return 1;
    };
    let best: { ci: number; rank: number; score: number } | null = null;
    for (let ci = 0; ci < headers.length; ci++) {
      const h = headers[ci]!;
      if (!DATE_RE.test(h)) continue;
      const score = dateScore(ci);
      if (score === 0) continue;
      const r = rank(h);
      if (!best || r < best.rank || (r === best.rank && score > best.score)) best = { ci, rank: r, score };
    }
    if (!best) {
      // No header hint: the column with the most date-like cells.
      let top = 0;
      for (let ci = 0; ci < headers.length; ci++) {
        const s = dateScore(ci);
        if (s > top && s >= 0.5) {
          top = s;
          best = { ci, rank: 9, score: s };
        }
      }
    }
    if (best) {
      dateCol = best.ci;
      used.add(dateCol);
    }
  }

  // 2. Type column (DR/CR indicator): by values, else by header. A Dr/Cr column that belongs to the balance (its
  // header names the balance, or it sits right after the balance column) says the balance's side instead.
  const isBalanceSide = (ci: number): boolean => BALANCE_RE.test(headers[ci]!) || (ci > 0 && BALANCE_RE.test(headers[ci - 1]!) && !AMOUNT_RE.test(headers[ci - 1]!));
  let balanceTypeCol = -1;
  for (let ci = 0; ci < headers.length; ci++) {
    if (used.has(ci) || !isBalanceSide(ci)) continue;
    const s = samples(ci);
    if (s.length > 0 && s.every((v) => /^(dr|cr)\.?$/i.test(v))) {
      balanceTypeCol = ci;
      used.add(ci);
      break;
    }
  }
  let typeCol = -1;
  let debitValues: string[] = [];
  for (let ci = 0; ci < headers.length; ci++) {
    if (used.has(ci)) continue;
    const s = samples(ci);
    if (s.length === 0) continue;
    const allVocab = s.every((v) => TYPE_VOCAB.has(v.toLowerCase()));
    if (allVocab || TYPE_HEADER_RE.test(headers[ci]!)) {
      const distinct = [...new Set(s)];
      const debits = distinct.filter((v) => DEBIT_VALUE_RE.test(v));
      if (debits.length > 0) {
        typeCol = ci;
        debitValues = debits;
        used.add(ci);
        break;
      }
    }
  }

  // 3. Debit / credit / amount / balance — must look numeric.
  const notBalance = (ci: number) => !BALANCE_RE.test(headers[ci]!);
  const debitCol = pick(DEBIT_RE, (ci) => notBalance(ci) && isNumericCol(ci));
  const creditCol = pick(CREDIT_RE, (ci) => notBalance(ci) && isNumericCol(ci));
  const balanceCol = pick(BALANCE_RE, isNumericCol);
  let amountCol = -1;
  if (debitCol < 0 || creditCol < 0) {
    amountCol = pick(AMOUNT_RE, (ci) => notBalance(ci) && isNumericCol(ci));
    if (amountCol < 0 && debitCol < 0 && creditCol < 0) {
      // Any numeric column that isn't an identifier (cheque/ref numbers parse as amounts too).
      amountCol = pick(/./, (ci) => notBalance(ci) && !IDENTIFIER_RE.test(headers[ci]!) && isNumericCol(ci));
    }
  }

  // 4. Narration by header hint; investment-ish extras; then a free-text fallback for narration.
  let narrCol = pick(NARRATION_RE, (ci) => !NOT_NARRATION_RE.test(headers[ci]!) && !isNumericCol(ci));
  const isinCol = pick(ISIN_RE);
  const symbolCol = pick(SYMBOL_RE);
  const nameCol = pick(NAME_RE, (ci) => !isNumericCol(ci));
  const qtyCol = pick(QTY_RE, isNumericCol);
  const priceCol = pick(PRICE_RE, isNumericCol);
  const feesCol = pick(FEES_RE, isNumericCol);
  const taxesCol = pick(TAXES_RE, isNumericCol);
  if (narrCol < 0) {
    // Longest free-text column that isn't numeric, a date, or an identifier (ISIN-shaped, ref no.).
    let bestLen = 8;
    for (let ci = 0; ci < headers.length; ci++) {
      if (used.has(ci) || isNumericCol(ci) || dateScore(ci) >= 0.5 || IDENTIFIER_RE.test(headers[ci]!)) continue;
      const s = samples(ci);
      if (s.length === 0 || s.every((c) => ISIN_SHAPE_RE.test(c))) continue;
      const avg = s.reduce((n, c) => n + c.length, 0) / s.length;
      if (avg > bestLen) {
        bestLen = avg;
        narrCol = ci;
      }
    }
    if (narrCol >= 0) used.add(narrCol);
  }

  // 6. Date format from the first ~20 date cells.
  const dateFormat: DateFormat = dateCol >= 0 ? inferDateFormat(samples(dateCol, 20)) : "auto";

  // 7. Amount mode.
  let amount: AmountMapping;
  if (debitCol >= 0 && creditCol >= 0) {
    amount = { mode: "debit_credit", debit: headers[debitCol]!, credit: headers[creditCol]! };
  } else if (amountCol >= 0 && typeCol >= 0) {
    amount = { mode: "typed", column: headers[amountCol]!, typeColumn: headers[typeCol]!, debitValues };
  } else if (amountCol >= 0) {
    amount = { mode: "signed", column: headers[amountCol]!, debitIsNegative: ctx.accountType !== "credit_card" };
  } else if (debitCol >= 0) {
    amount = { mode: "signed", column: headers[debitCol]!, debitIsNegative: false };
  } else if (creditCol >= 0) {
    amount = { mode: "signed", column: headers[creditCol]!, debitIsNegative: true };
  } else {
    amount = { mode: "signed", column: "", debitIsNegative: ctx.accountType !== "credit_card" };
  }

  const opt = <K extends string>(key: K, ci: number): Partial<Record<K, string>> =>
    ci >= 0 ? ({ [key]: headers[ci]! } as Record<K, string>) : {};

  return {
    version: 1,
    headerRow: grid.headerRow,
    date: name(dateCol) ?? "",
    dateFormat,
    amount,
    ...opt("balance", balanceCol),
    ...(balanceCol >= 0 ? opt("balanceTypeColumn", balanceTypeCol) : {}),
    ...opt("narration", narrCol),
    ...opt("quantity", qtyCol),
    ...opt("price", priceCol),
    ...opt("fees", feesCol),
    ...opt("taxes", taxesCol),
    ...opt("symbol", symbolCol),
    ...opt("isin", isinCol),
    ...opt("name", nameCol),
    currency: ctx.currency,
  };
}
