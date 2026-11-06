// CAMS / KFintech consolidated account statement (detailed), PDF.
//
// The statement is a sequence of folio blocks:
//   Folio No: 12345678 / 0            PAN: XXXXX1234X  KYC: OK
//   101TSDG-INF123A01234-Some Fund - Direct Plan - Growth (Advisor: DIRECT) Registrar : CAMS
//   Opening Unit Balance: 0.000
//   dd-MMM-yyyy  Description                 Amount     Units     Price      Unit Balance
//   dd-MMM-yyyy  *** Stamp Duty ***          0.25
//   Closing Unit Balance: 270.738  NAV on 30-Jun-2024: INR 125.1234  Valuation on 30-Jun-2024: INR 33,873.79
//
// Parsing is text-based (lines rebuilt from pdf.js positions, columns read as the
// numeric tail of the line) rather than geometry-based, because CAMS and KFintech
// place columns differently and both change their templates over the years.
// Transaction lines are the only lines that start with a date, and their numeric
// columns always carry decimals (amount .2, units .3, NAV .4), which is what
// separates them from numbers inside descriptions ("Instalment 3 of 36").
//
// Emitted:
//   BUY       purchase / SIP / switch-in / IDCW reinvestment (units, NAV)
//   SELL      redemption / SWP / switch-out (|units|, NAV)
//   DIVIDEND  IDCW payout; reinvested IDCW is DIVIDEND + BUY sharing raw.groupId
//   TAX       "*** Stamp Duty ***", "*** STT Paid ***" (amount, no units)
// Switch-out and switch-in legs share raw.groupId so the engine can treat the pair
// as one event even though they sit in different scheme blocks: legs are paired
// after the pass, same date and amounts within 0.1% (the switch-in is net of stamp
// duty, 0.005%), nearest amount first.
// One holding checkpoint per scheme from the Closing Unit Balance line.

import { ZERO, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import { parseAmount, parseDate } from "../generic/parse";
import type { CanonicalRow } from "../types";
import { allLines, emptyResult, finishResult, isPdfInput, pagesText, pdfPagesFor, type TextLine } from "../bespoke/helpers";
import type { BespokeParser, ParseInput, ParseResult } from "../bespoke/types";

const DMY = /^(\d{1,2}-[A-Za-z]{3}-\d{4})\b/;
const ISIN_RE = /\b(INF[A-Z0-9]{9})\b/;
const FOLIO_RE = /Folio\s*No\.?\s*:?\s*([0-9][0-9\/ -]*[0-9]|[0-9])/i;
const PERIOD_RE = /(\d{2}-[A-Za-z]{3}-\d{4})\s+To\s+(\d{2}-[A-Za-z]{3}-\d{4})/i;
/** A numeric column cell: optional parentheses/minus, digits with grouping, mandatory decimals. */
const NUM_TOKEN = /^\(?-?[\d,]*\.\d+\)?$/;
/**
 * A line that cannot be a wrapped description: dated lines, table headers, folio/scheme
 * metadata and the statement's own page furniture (title, investor contact, page numbers),
 * which repeats at the top of every page right where a continuation would sit.
 */
const NOT_WRAP_RE =
  /\d{1,2}-[A-Za-z]{3}-\d{4}|Unit\s+Balance|Registrar|Folio|^Date\b|^Page\b|Nominee|PAN\b|KYC|Consolidated\s+Account\s+Statement|\bEmail\b|\bMobile\b|\bPhone\b|Statement\s+Period|Portfolio\s+Summary|^Total\b|www\./i;

interface Scheme {
  isin: string;
  name: string;
  amfi?: string;
  advisor?: string;
  registrar?: string;
}

function parseSchemeLine(text: string): Scheme | null {
  const m = text.match(ISIN_RE);
  if (!m || m.index === undefined) return null;
  const isin = m[1]!;
  const before = text.slice(0, m.index).trim().replace(/-$/, "").trim();
  const after = text.slice(m.index + isin.length).replace(/^\s*-\s*/, "");
  const advisor = after.match(/\(Advisor\s*:\s*([^)]*)\)/i)?.[1]?.trim();
  const registrar = after.match(/Registrar\s*:\s*([A-Za-z]+)/i)?.[1];
  const cut = after.search(/\(Advisor|Registrar\s*:|\bISIN\b/i);
  const name = (cut >= 0 ? after.slice(0, cut) : after).trim().replace(/[-\s]+$/, "");
  const scheme: Scheme = { isin, name };
  if (/^[A-Z0-9]{3,12}$/i.test(before)) scheme.amfi = before;
  if (advisor) scheme.advisor = advisor;
  if (registrar) scheme.registrar = registrar.toUpperCase();
  return scheme;
}

interface TxnLine {
  date: IsoDate;
  description: string;
  /** Up to four numeric columns, left to right: amount, units, price, unit balance. */
  nums: Dec[];
}

function parseTxnLine(text: string): TxnLine | null {
  const m = text.match(DMY);
  if (!m) return null;
  const date = parseDate(m[1]!, "DD-MMM-YYYY");
  if (!date) return null;
  const tokens = text.slice(m[0].length).trim().split(/\s+/).filter(Boolean);
  const nums: Dec[] = [];
  while (tokens.length > 0 && nums.length < 4) {
    const t = tokens[tokens.length - 1]!;
    if (!NUM_TOKEN.test(t)) break;
    const v = parseAmount(t);
    if (v === null) break;
    nums.unshift(v);
    tokens.pop();
  }
  return { date, description: tokens.join(" "), nums };
}

type Kind = "BUY" | "SELL" | "DIVIDEND" | "DIVIDEND_REINVEST" | "SWITCH_OUT" | "SWITCH_IN" | "TAX" | "UNKNOWN";

function classify(description: string, units: Dec | null): Kind {
  const d = description.toLowerCase();
  if (units === null && /stamp duty|\bstt\b|\btds\b|\btax\b/.test(d)) return "TAX";
  if (/switch[\s-]*out|lateral shift[\s-]*out|switch over out/.test(d)) return "SWITCH_OUT";
  if (/switch[\s-]*in|lateral shift[\s-]*in|switch over in/.test(d)) return "SWITCH_IN";
  if (/idcw|dividend/.test(d)) return /reinvest/.test(d) ? "DIVIDEND_REINVEST" : "DIVIDEND";
  if (/redemption|redeem|\bswp\b|systematic withdrawal|repurchase/.test(d)) return "SELL";
  if (/purchase|\bsip\b|systematic investment|subscription|investment|allotment|lumpsum|instal/.test(d)) return "BUY";
  if (units !== null && !units.isZero()) return units.isNegative() ? "SELL" : "BUY";
  return "UNKNOWN";
}

/**
 * The keyword's leg, corrected by the sign of the units. A rejected or reversed purchase
 * is printed with the purchase wording and negative amount and units ("Purchase - Rejected
 * (999.95) (8.205)"): it undoes an earlier BUY, so it is a SELL, never a second purchase.
 * A flipped switch leg loses its pairing (the counter-leg was reversed too).
 */
function legForSign(kind: Kind, units: Dec | null): Kind {
  if (units === null || units.isZero()) return kind;
  if ((kind === "BUY" || kind === "SWITCH_IN") && units.isNegative()) return "SELL";
  if ((kind === "SELL" || kind === "SWITCH_OUT") && !units.isNegative()) return "BUY";
  return kind;
}

function detectScore(text: string): number {
  if (!/Consolidated\s+Account\s+Statement/i.test(text)) return 0;
  const unitBalance = /(Opening|Closing)\s+Unit\s+Balance/i.test(text);
  // An NSDL/CDSL CAS also says "Consolidated Account Statement" and lists MF folios,
  // but it is a holdings snapshot: demat ids and no unit-balance ledger.
  if (/\bDP\s*ID\b/i.test(text) && !unitBalance) return 0;
  let score = 0;
  if (/Folio\s*No/i.test(text)) score += 0.3;
  if (unitBalance) score += 0.4;
  if (/Registrar\s*:/i.test(text) || /\b(CAMS|KFINTECH|KFin)\b/i.test(text)) score += 0.2;
  return score >= 0.5 ? Math.min(1, score + 0.1) : 0;
}

export const camsKfintechCas: BespokeParser = {
  id: "cams_cas",
  label: "CAMS / KFintech consolidated MF statement (PDF)",
  accountTypes: ["mf_folio_set"],

  async detect(input: ParseInput) {
    if (!isPdfInput(input)) return 0;
    const pages = await pdfPagesFor(input); // may throw PdfPasswordError — by design
    return detectScore(pagesText(pages, 3));
  },

  async parse(input, opts) {
    const result = emptyResult();
    if (!isPdfInput(input)) {
      result.warnings.push("Not a PDF");
      return result;
    }
    const pages = await pdfPagesFor(input);
    const lines = allLines(pages);
    const currency = opts.accountCurrency || "INR";
    parseLines(lines, currency, result);
    // every folio at every fund house: one account of fund folios
    result.accountHints = [{ institution: "CAMS / KFintech", accountType: "mf_folio_set", part: "fund folios" }];
    return finishResult(result);
  },
};

/** Exposed for tests: the whole state machine over already-extracted lines. */
export function parseLines(lines: readonly TextLine[], currency: string, result: ParseResult): void {
  let periodEnd: IsoDate | undefined;
  let folio: string | undefined;
  let scheme: Scheme | undefined;
  let openingUnits: Dec | null = null;
  let running: Dec = ZERO;
  let rowIndex = 0;
  let lastRow: CanonicalRow | undefined; // for wrapped description continuation
  // Everything printed above the first folio (title, investor name and address) is page
  // furniture that repeats on later pages; none of it is a wrapped description.
  const furniture = new Set<string>();
  const key = (t: string) => t.replace(/\s+/g, " ").trim().toLowerCase();

  const schemeLabel = () => `${scheme?.name ?? "?"} [${scheme?.isin ?? "?"}] folio ${folio ?? "?"}`;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const text = line.text;

    if (!periodEnd) {
      const pm = text.match(PERIOD_RE);
      if (pm) periodEnd = parseDate(pm[2]!, "DD-MMM-YYYY") ?? undefined;
    }

    if (folio === undefined) furniture.add(key(text));

    const fm = text.match(FOLIO_RE);
    if (fm) {
      folio = fm[1]!.replace(/\s+/g, "");
      scheme = undefined;
      lastRow = undefined;
      continue;
    }

    if (/^Opening\s+Unit\s+Balance/i.test(text)) {
      openingUnits = parseAmount(text.replace(/^Opening\s+Unit\s+Balance\s*:?\s*/i, "").split(/\s+/)[0] ?? "") ?? ZERO;
      running = openingUnits;
      if (!openingUnits.isZero()) {
        result.warnings.push(`${schemeLabel()}: opens with ${openingUnits.toFixed()} units — statement does not cover the full history; enter an OPENING_BALANCE`);
      }
      lastRow = undefined;
      continue;
    }

    if (/^Closing\s+Unit\s+Balance/i.test(text)) {
      // The closing line sometimes wraps: pull the next line in when it carries the NAV/valuation.
      let full = text;
      const next = lines[i + 1];
      if (next && !/Valuation|Market\s+Value/i.test(full) && /NAV\s+on|Valuation|Market\s+Value/i.test(next.text)) {
        full = `${full} ${next.text}`;
        i++;
      }
      const closing = parseAmount(full.match(/Closing\s+Unit\s+Balance\s*:?\s*([\d,().-]+)/i)?.[1] ?? "");
      const navM = full.match(/NAV\s+on\s+(\d{2}-[A-Za-z]{3}-\d{4})\s*:?\s*(?:INR|Rs\.?)?\s*([\d,.]+)/i);
      const valM = full.match(/(?:Valuation|Market\s+Value)(?:\s+on\s+(\d{2}-[A-Za-z]{3}-\d{4}))?\s*:?\s*(?:INR|Rs\.?)?\s*([\d,.]+)/i);
      const date = (valM?.[1] && parseDate(valM[1], "DD-MMM-YYYY")) || (navM?.[1] && parseDate(navM[1], "DD-MMM-YYYY")) || periodEnd;
      if (scheme && date) {
        const cp: (typeof result.checkpoints)[number] = { date, kind: "holding", instrumentRef: { isin: scheme.isin, name: scheme.name }, currency };
        if (closing !== null) cp.quantity = closing;
        const value = valM ? parseAmount(valM[2] ?? "") : null;
        if (value !== null) cp.value = value;
        result.checkpoints.push(cp);
        if (closing !== null && closing.minus(running).abs().gt("0.0015")) {
          result.warnings.push(`${schemeLabel()}: closing units ${closing.toFixed()} ≠ opening + transactions ${running.toFixed()}; some lines may be missing or misread`);
        }
      } else {
        result.warnings.push(`Closing balance line without a scheme context: "${text}"`);
      }
      lastRow = undefined;
      continue;
    }

    const txn = parseTxnLine(text);
    if (txn) {
      if (txn.nums.length === 0) continue; // dated info lines (nominee/address updates)
      if (!scheme || !folio) {
        result.warnings.push(`Transaction before any folio/scheme header, skipped: "${text}"`);
        continue;
      }
      const [amount, units, price] = [txn.nums[0]!, txn.nums[1] ?? null, txn.nums[2] ?? null];
      const keyword = classify(txn.description, units);
      const kind = legForSign(keyword, units);
      if (kind !== keyword) {
        result.warnings.push(`${schemeLabel()}: "${txn.description}" on ${txn.date} carries ${units!.toFixed()} units; booked as ${kind} (a reversal), not ${keyword}`);
      }
      const base = {
        tradeDate: txn.date,
        fees: ZERO,
        taxes: ZERO,
        currency,
        instrumentRef: { isin: scheme.isin, name: scheme.name },
        rowIndex,
      };
      const raw = (extra: Record<string, string> = {}): Record<string, string> => {
        const r: Record<string, string> = { folio: folio!, isin: scheme!.isin, scheme: scheme!.name, description: txn.description, line: text, page: String(line.page), ...extra };
        if (scheme!.amfi) r.amfi = scheme!.amfi;
        if (scheme!.registrar) r.registrar = scheme!.registrar;
        return r;
      };
      // Folio + ISIN in the narration keep dedupe hashes unique: a stamp-duty line is otherwise
      // identical across schemes bought on the same day, and a longer CAS may add schemes in between.
      const narration = `${txn.description} (folio ${folio}, ${scheme.isin})`;
      const push = (row: CanonicalRow) => {
        result.rows.push(row);
        lastRow = row;
      };
      const unitRow = (type: "BUY" | "SELL", groupId?: string): CanonicalRow => {
        const row: CanonicalRow = { ...base, type, amount: amount.abs(), fees: ZERO, taxes: ZERO, narration, raw: raw(groupId ? { groupId } : {}) };
        if (units !== null) row.quantity = units.abs();
        if (price !== null) row.price = price;
        return row;
      };

      switch (kind) {
        case "TAX":
          // A reversed stamp duty is printed negative; TAX keeps the sign (a refund, the sanctioned exception in enums.ts).
          push({ ...base, type: "TAX", amount, narration, raw: raw() });
          break;
        case "BUY":
          push(unitRow("BUY"));
          break;
        case "SELL":
          push(unitRow("SELL"));
          break;
        case "SWITCH_OUT":
          push(unitRow("SELL", "switch-out"));
          break;
        case "SWITCH_IN":
          push(unitRow("BUY", "switch-in"));
          break;
        case "DIVIDEND":
          push({ ...base, type: "DIVIDEND", amount: amount.abs(), narration, raw: raw() });
          break;
        case "DIVIDEND_REINVEST": {
          // Income received and immediately reinvested: cash +amount then −amount, position +units.
          const groupId = `idcw:${folio}:${scheme.isin}:${txn.date}:${amount.abs().toFixed(2)}`;
          push({ ...base, type: "DIVIDEND", amount: amount.abs(), narration, raw: raw({ groupId }) });
          push(unitRow("BUY", groupId));
          break;
        }
        case "UNKNOWN":
          result.warnings.push(`${schemeLabel()}: unrecognised line skipped: "${text}"`);
          continue;
      }
      if (units !== null) running = running.plus(units);
      rowIndex++;
      continue;
    }

    // A line with no date, no numbers and no keywords right after a transaction, on the same
    // page, is a wrapped description ("Switch Out - To Some Very Long Fund Name - Direct Plan").
    // Page furniture is excluded, or a transaction that ends a page would absorb the next
    // page's title and its hash would depend on pagination.
    if (lastRow && scheme && lastRow.raw.page === String(line.page) && !NOT_WRAP_RE.test(text) && !furniture.has(key(text)) && !/\d\.\d/.test(text) && text.length < 80) {
      lastRow.narration = `${lastRow.raw.description} ${text} (folio ${folio}, ${scheme.isin})`;
      lastRow.raw.description = `${lastRow.raw.description} ${text}`;
      continue;
    }
    lastRow = undefined;

    const sch = parseSchemeLine(text);
    if (sch) {
      scheme = sch;
      openingUnits = null;
      running = ZERO;
      continue;
    }
  }
  pairSwitches(result.rows);
}

/** Give each switch-out the groupId of its switch-in (same day, amount within 0.1%, closest first); unpaired legs keep a solitary id. */
function pairSwitches(rows: CanonicalRow[]): void {
  const outs = rows.filter((r) => r.raw.groupId === "switch-out");
  const ins = rows.filter((r) => r.raw.groupId === "switch-in");
  let n = 0;
  for (const out of outs) {
    let best: CanonicalRow | undefined;
    let bestDiff: Dec | undefined;
    for (const inn of ins) {
      if (inn.tradeDate !== out.tradeDate || inn.raw.groupId !== "switch-in") continue;
      const diff = inn.amount.minus(out.amount).abs();
      if (diff.gt(out.amount.times("0.001"))) continue;
      if (!bestDiff || diff.lt(bestDiff)) {
        best = inn;
        bestDiff = diff;
      }
    }
    const id = `switch:${out.tradeDate}:${++n}`;
    out.raw.groupId = id;
    if (best) best.raw.groupId = id;
  }
  for (const inn of ins) if (inn.raw.groupId === "switch-in") inn.raw.groupId = `switch:${inn.tradeDate}:${++n}`;
}
