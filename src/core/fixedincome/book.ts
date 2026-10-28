// Booking fixed-income holdings into the ledger: instrument with terms, the opening
// position, and the accrual price series. Core-level (DB, no UI) so it is testable
// with testDb() and reusable by importers.

import type { Db } from "@/core/db/drizzle";
import type { Instrument, Price, Transaction } from "@/core/db/schema";
import { ONE, ZERO, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import type { InstrumentKind } from "@/core/model/enums";
import * as repo from "@/core/repo";
import { depositValueOn, unitValueOn, accrualPriceSeries, priceDecimals } from "./accrual";
import { buildPositionBook } from "@/core/engine/positions";
import { serialiseTerms, termsOf, withTerms, type FixedIncomeTerms, parseTerms, referenceMatches } from "./terms";

export type Booking = "opening_balance" | "buy";

export interface NewFixedIncomeHolding {
  accountId: string;
  name: string;
  terms: FixedIncomeTerms;
  isin?: string | null;
  /** Bonds: number of units held. FDs are always one unit. */
  units?: Dec;
  /**
   * "opening_balance": position at cost, no cash leg (the money left the bank directly, which the bank
   * statement already shows). "buy": also debits the account's cash, for platforms that hold a wallet.
   */
  booking: Booking;
  tradeDate?: IsoDate;
  currency?: string;
  /** Use "sdi" for Wint-style securitised debt; otherwise derived from terms.kind. */
  instrumentKind?: Extract<InstrumentKind, "fd" | "bond" | "sdi">;
  notes?: string | null;
}

export interface BookedHolding {
  instrument: Instrument;
  transaction: Transaction;
  priceRows: number;
}

function slug(s: string | undefined, fallback: string): string {
  const t = (s ?? "").toUpperCase().replace(/[^A-Z0-9]+/g, "").slice(0, 12);
  return t || fallback;
}

/** Stable symbol when there is no ISIN: FD-<ISSUER>-<start> / BOND-<ISSUER>-<maturity>. */
export function fixedIncomeSymbol(t: FixedIncomeTerms, isin?: string | null): string {
  if (isin && isin.trim()) return isin.trim().toUpperCase();
  return t.kind === "fd" ? `FD-${slug(t.issuer, "FD")}-${t.startDate}` : `BOND-${slug(t.issuer, "BOND")}-${t.maturityDate}`;
}

/**
 * A bank's printed terms (its deposit summary) replace what an open deposit was booked with
 * (defaults, an implied rate) when they differ, and the accrual series is rebuilt. A deposit
 * that already closed in the ledger keeps its own figures. Returns true when something changed.
 */
export async function applyPrintedTerms(db: Db, instrument: Instrument, printed: Record<string, string>): Promise<boolean> {
  const current = termsOf(instrument);
  const next = parseTerms(printed, current?.kind ?? "fd");
  if (!current || !next) return false;
  const closed = (await repo.listTransactions(db, { instrumentId: instrument.id, type: "MATURITY" }, { limit: 1, offset: 0 })).total > 0;
  if (closed) return false;
  const sameSchedule = (current.instalment?.toFixed() ?? null) === (next.instalment?.toFixed() ?? null) && (current.months ?? null) === (next.months ?? null) && (current.unit ?? "deposit") === (next.unit ?? "deposit");
  const same = current.rate.eq(next.rate) && current.maturityDate === next.maturityDate && current.startDate === next.startDate && current.principal.eq(next.principal) && sameSchedule;
  if (same) return false;
  // keep the ledger's full deposit number when the printed one only masks it
  const reference = current.reference && next.reference && referenceMatches(current.reference, next.reference) && !current.reference.includes("X") ? current.reference : (next.reference ?? current.reference);
  const merged: FixedIncomeTerms = {
    ...current,
    kind: next.kind,
    principal: next.principal,
    rate: next.rate,
    startDate: next.startDate,
    maturityDate: next.maturityDate,
    payout: next.payout,
    compounding: next.compounding,
    ...(next.instalment !== undefined ? { instalment: next.instalment } : {}),
    ...(next.months !== undefined ? { months: next.months } : {}),
    ...(next.unit !== undefined ? { unit: next.unit } : {}),
    ...(reference ? { reference } : {}),
  };
  const updated = await repo.updateInstrument(db, instrument.id, {
    identifiers: { ...instrument.identifiers, ...serialiseTerms(merged) },
    notes: `${instrument.notes ? `${instrument.notes} ` : ""}Terms replaced by the bank's printed deposit summary (rate ${next.rate.toFixed()}%, matures ${next.maturityDate}).`,
  });
  await rebuildAccrualPrices(db, updated);
  return true;
}

export async function createFixedIncomeHolding(db: Db, input: NewFixedIncomeHolding): Promise<BookedHolding> {
  const t = input.terms;
  const currency = input.currency ?? "INR";
  // an RD is an FD-kind instrument whose terms say "rd"
  const kind: InstrumentKind = input.instrumentKind ?? (t.kind === "rd" ? "fd" : t.kind);
  const quantity = t.kind === "fd" ? ONE : (input.units ?? ONE);
  const instrument = await repo.createInstrument(db, {
    kind,
    name: input.name,
    symbol: fixedIncomeSymbol(t, input.isin),
    isin: input.isin?.trim() ? input.isin.trim().toUpperCase() : null,
    exchange: null,
    currency,
    assetClass: "debt",
    subClass: t.kind === "fd" ? "FD" : kind === "sdi" ? "SDIs" : "Bonds",
    geography: "india",
    liquidity: t.kind === "fd" ? "locked" : "illiquid",
    identifiers: serialiseTerms(t),
    priceSource: "accrual",
    // a statement VALUATION overrides the accrual; manualValued makes the engine look there first and fall back to the accrual price series.
    manualValued: true,
    notes: input.notes ?? null,
  });
  const tradeDate = input.tradeDate ?? t.startDate;
  const transaction = await repo.createTransaction(db, {
    accountId: input.accountId,
    instrumentId: instrument.id,
    type: input.booking === "buy" ? "BUY" : "OPENING_BALANCE",
    tradeDate,
    quantity,
    price: t.principal.div(quantity),
    amount: t.principal,
    fees: ZERO,
    taxes: ZERO,
    currency,
    narration: `${t.kind === "fd" ? "FD" : "Bond"} ${input.name}${t.issuer ? ` (${t.issuer})` : ""}`,
    notes: null,
  });
  const priceRows = await rebuildAccrualPrices(db, instrument);
  return { instrument, transaction, priceRows };
}

/** Replace terms (and optionally name/ISIN) and rewrite the accrual series. */
export async function updateFixedIncomeHolding(
  db: Db,
  instrumentId: string,
  patch: { name?: string; isin?: string | null; terms: FixedIncomeTerms; notes?: string | null },
): Promise<{ instrument: Instrument; priceRows: number }> {
  const existing = await repo.getInstrument(db, instrumentId);
  if (!existing) throw new Error("Instrument not found");
  const instrument = await repo.updateInstrument(db, instrumentId, {
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.isin !== undefined ? { isin: patch.isin?.trim() ? patch.isin.trim().toUpperCase() : null } : {}),
    ...(patch.notes !== undefined ? { notes: patch.notes } : {}),
    identifiers: withTerms(existing.identifiers, patch.terms),
  });
  const priceRows = await rebuildAccrualPrices(db, instrument);
  return { instrument, priceRows };
}

/** Write the daily accrual series from start to maturity. Returns the number of rows written (0 when terms are incomplete). */
export async function rebuildAccrualPrices(db: Db, instrument: Instrument): Promise<number> {
  const t = termsOf(instrument);
  if (!t) return 0;
  // a payout deposit's printed balance is its principal (interest leaves the deposit): not a value to steer by
  const anchorable = t.payout === "cumulative" || t.payout === "at_maturity";
  const printed = anchorable ? (await repo.allCheckpoints(db)).filter((c) => c.kind === "holding" && c.instrumentId === instrument.id && c.value !== null && c.value.gt(0) && c.date >= t.startDate && c.date <= t.maturityDate) : [];
  // the units the ledger actually holds on each printed date (an RD: the instalments really paid), so the printed value lands on the right per-unit price
  const own = printed.length > 0 ? (await repo.listTransactions(db, { instrumentId: instrument.id }, { limit: 100_000, offset: 0 })).rows : [];
  const anchors = printed.map((c) => {
    const pos = buildPositionBook(own, c.date).positions().find((p) => p.instrumentId === instrument.id);
    return { date: c.date, value: c.value!, ...(pos && pos.quantity.gt(0) ? { units: pos.quantity } : {}) };
  });
  const rows = anchorAccrualSeries(t, accrualPriceSeries(instrument, t.startDate, t.maturityDate), anchors);
  // the old series goes first: terms that shortened the maturity must not leave stale prices past it
  await repo.deletePricesBySource(db, instrument.id, "accrual");
  if (rows.length > 0) await repo.upsertPrices(db, rows);
  return rows.length;
}

/**
 * The bank's printed month-end values (holding checkpoints) are the truth for a deposit's value:
 * from each such date on, the modelled series is scaled so it passes through the printed figure
 * and keeps accruing at the contract rate from there. Dates before the first anchor keep the
 * model. Unit prices are scaled, so the whole deposit (units × price) hits the printed value.
 */
export function anchorAccrualSeries(t: FixedIncomeTerms, rows: Price[], anchors: readonly { date: IsoDate; value: Dec; units?: Dec }[]): Price[] {
  // a payout deposit prints its principal as the balance; scaling by that would value it below principal after each payout
  if (anchors.length === 0 || !(t.payout === "cumulative" || t.payout === "at_maturity")) return rows;
  const sorted = [...anchors].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
  const scales: { from: IsoDate; factor: Dec }[] = [];
  for (const a of sorted) {
    // with the ledger's units known, aim the per-unit price at value ÷ units; else at the modelled whole-deposit value
    const modelUnit = unitValueOn(t, a.date);
    const model = a.units ? modelUnit.times(a.units) : depositValueOn(t, a.date);
    if (model.lte(0) || modelUnit.lte(0)) continue;
    scales.push({ from: a.date, factor: a.value.div(model) });
  }
  if (scales.length === 0) return rows;
  return rows.map((r) => {
    let factor: Dec | null = null;
    for (const s of scales) if (s.from <= r.date) factor = s.factor;
    return factor === null ? r : { ...r, price: r.price.times(factor).toDecimalPlaces(priceDecimals(t)) };
  });
}
