// Which days an account's own statements cover: the other side of a transfer can be created only where no
// statement of that account exists, and a created side that a covering statement does not show is disproved.
//
// A cash-listing statement covers its whole period, not just the days it has rows on: a quiet month in a savings account
// is still a month the statement shows. The period is the one the parser read, else from EDGE_DAYS before the statement's
// first row (a period starts on or before it) to its closing balance (the period's end, exactly), or EDGE_DAYS after its
// last row when it prints none. Two statements with days between them cover those days too when they join exactly: the
// later one's opening plug is zero, or the ledger without any created counterpart reaches both statements' closing
// balances to the paisa (no money moved in between, or the later balance would differ). A created counterpart in the gap
// does not help the join: it is what is being tested. A statement-gap adjustment in between leaves the gap open.

import type { Checkpoint, ImportBatch, Transaction } from "@/core/db/schema";
import { sourceListsCashMovements } from "@/core/importers/bespoke/registry";
import type { IsoDate } from "@/core/model/dates";
import { Decimal, type Dec } from "@/core/model/decimal";

export interface CoveredSpan {
  from: IsoDate;
  to: IsoDate;
}

/** The period a statement's batch params carry (`commitImport` stores the parser's `period`). */
function periodOfBatch(params: Record<string, unknown>): CoveredSpan | null {
  const p = params.period as { from?: unknown; to?: unknown } | undefined;
  return p && typeof p.from === "string" && typeof p.to === "string" ? { from: p.from, to: p.to } : null;
}

/** How far a statement's unprinted period may reach past its first row (or its last, without a closing balance). */
export const EDGE_DAYS = 10;
const shift = (iso: IsoDate, days: number): IsoDate => new Date(Date.parse(`${iso}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

const isMirror = (t: Transaction) => !!(t.raw as Record<string, unknown> | null)?.mirrorOf;
const isPlug = (t: Transaction) => t.type === "OPENING_BALANCE" && t.instrumentId === null && (t.raw as Record<string, unknown> | null)?.impliedBalance !== undefined;
const dayNumber = (iso: IsoDate): number => Math.round(Date.parse(`${iso}T00:00:00Z`) / 86_400_000);

/** A row the app wrote (a created counterpart, a plug, a settlement, a reconstruction, a fund event's row): never a statement or a hand entry. */
export function writtenByApp(t: Transaction): boolean {
  const raw = (t.raw as Record<string, unknown> | null) ?? {};
  return ["mirrorOf", "standsOn", "settles", "redeems", "reconstructed", "impliedBalance", "adjustment", "fundEvent", "overnightOf", "overnightPut"].some((k) => raw[k] !== undefined);
}

/** Per account, the merged spans its cash-listing statements cover. */
export function statementCoverage(
  batches: readonly ImportBatch[],
  transactions: readonly Transaction[],
  checkpoints: readonly Checkpoint[],
  /** Whether the ledger, without created counterparts, reaches the account's printed balance on that date. */
  reconciledAt: (accountId: string, date: IsoDate) => boolean = () => false,
): Map<string, CoveredSpan[]> {
  const cash = new Map(batches.filter((b) => b.accountId && sourceListsCashMovements(b.source)).map((b) => [b.id, b]));
  const spans = new Map<string, CoveredSpan[]>();
  const rowsOf = new Map<string, { first: IsoDate; last: IsoDate }>();
  const closingOf = new Map<string, IsoDate>();
  for (const t of transactions) {
    if (!t.importBatchId || !cash.has(t.importBatchId) || isMirror(t) || isPlug(t)) continue;
    const e = rowsOf.get(t.importBatchId);
    if (!e) rowsOf.set(t.importBatchId, { first: t.tradeDate, last: t.tradeDate });
    else {
      if (t.tradeDate < e.first) e.first = t.tradeDate;
      if (t.tradeDate > e.last) e.last = t.tradeDate;
    }
  }
  for (const c of checkpoints) {
    if (c.kind !== "balance" || !c.importBatchId || !cash.has(c.importBatchId)) continue;
    const prev = closingOf.get(c.importBatchId);
    if (!prev || c.date > prev) closingOf.set(c.importBatchId, c.date);
  }
  for (const [id, b] of cash) {
    // the period a report prints, or the days a list of dated lines says it covers
    const period = periodOfBatch(b.params) ?? periodOfBatch({ period: b.params.covers });
    const rows = rowsOf.get(id);
    const closing = closingOf.get(id);
    const from = period?.from ?? (rows ? shift(rows.first, -EDGE_DAYS) : closing ?? null);
    let to = period?.to ?? closing ?? (rows ? shift(rows.last, EDGE_DAYS) : null);
    if (!from || !to) continue;
    // a period printed past the day the file was imported (a year's report downloaded mid-year) covers no day after that one:
    // the days after it are not looked at yet
    const importedOn = typeof b.importedAt === "string" ? b.importedAt.slice(0, 10) : null;
    if (period && importedOn && to > importedOn) to = importedOn < from ? from : importedOn;
    spans.set(b.accountId!, [...(spans.get(b.accountId!) ?? []), { from, to, closing: closing ?? null } as CoveredSpan]);
  }
  // exact joins: the opening a later statement printed (its plug's impliedBalance, whatever amount the plug was re-derived to)
  // against the closing balance the earlier statement printed
  const plugs = new Map<string, { date: IsoDate; implied: Dec | null; gap: boolean }[]>();
  for (const t of transactions) {
    if (!isPlug(t)) continue;
    const raw = t.raw as Record<string, unknown>;
    const implied = typeof raw.impliedBalance === "string" ? new Decimal(raw.impliedBalance) : null;
    plugs.set(t.accountId, [...(plugs.get(t.accountId) ?? []), { date: t.tradeDate, implied, gap: raw.adjustment === "statement_gap" || raw.adjustment === "closed" }]);
  }
  const printed = new Map<string, Dec>();
  for (const c of checkpoints) if (c.kind === "balance" && c.value !== null) printed.set(`${c.accountId}|${c.date}`, c.value);
  const out = new Map<string, CoveredSpan[]>();
  for (const [accountId, list] of spans) {
    const sorted = [...list].sort((a, b) => a.from.localeCompare(b.from));
    const merged: CoveredSpan[] = [];
    for (const s of sorted) {
      const last = merged[merged.length - 1];
      if (last && s.from <= last.to) {
        if (s.to > last.to) {
          last.to = s.to;
          (last as CoveredSpan & { closing?: IsoDate | null }).closing = (s as CoveredSpan & { closing?: IsoDate | null }).closing ?? null;
        }
        continue;
      }
      if (last && dayNumber(s.from) - dayNumber(last.to) <= 1) {
        last.to = s.to;
        (last as CoveredSpan & { closing?: IsoDate | null }).closing = (s as CoveredSpan & { closing?: IsoDate | null }).closing ?? null;
        continue;
      }
      // the later statement joins the earlier one exactly: its opening plug (the day before its first row) is zero, and no
      // statement-gap adjustment sits in between
      const between = last ? (plugs.get(accountId) ?? []).filter((p) => p.date >= last.to && p.date <= s.to) : [];
      const lastClosing = (last as (CoveredSpan & { closing?: IsoDate | null }) | undefined)?.closing ?? null;
      const thisClosing = (s as CoveredSpan & { closing?: IsoDate | null }).closing ?? null;
      const closedAt = lastClosing !== null ? printed.get(`${accountId}|${lastClosing}`) : undefined;
      // the later statement printed its opening: it joins exactly when that is the earlier one's closing
      const opening = between.find((p) => p.implied !== null && !p.gap);
      const printedJoin = opening !== undefined && closedAt !== undefined && opening.implied!.minus(closedAt).abs().lt("0.005") && !between.some((p) => p.gap);
      // no printed opening (a statement landing on rows already there records none): the ledger without created rows reaches
      // both closings
      const balancesJoin = opening === undefined && last !== undefined && lastClosing !== null && thisClosing !== null && !between.some((p) => p.gap) && reconciledAt(accountId, lastClosing) && reconciledAt(accountId, thisClosing);
      if (last && (printedJoin || balancesJoin)) {
        last.to = s.to;
        (last as CoveredSpan & { closing?: IsoDate | null }).closing = thisClosing;
        continue;
      }
      merged.push({ ...s });
    }
    out.set(accountId, merged.map((m) => ({ from: m.from, to: m.to })));
  }
  return out;
}

/**
 * The statements there were as of a date: one whose period starts on or before it, or, with no period, one with a row or
 * a printed balance dated on or before it. One that has nothing dated at all (no period, no rows, no balances) is kept. The
 * rows and checkpoints given may be cut to the date already: a batch that holds rows (its row count) but none of those given
 * is one dated after it.
 */
export function batchesAsOf<B extends Pick<ImportBatch, "id" | "params" | "rowCount">>(batches: readonly B[], txns: readonly Transaction[], checkpoints: readonly Checkpoint[], asOf: IsoDate): B[] {
  const seen = new Set<string>();
  const dated = new Set<string>();
  for (const t of txns) {
    if (!t.importBatchId) continue;
    dated.add(t.importBatchId);
    if (t.tradeDate <= asOf) seen.add(t.importBatchId);
  }
  for (const c of checkpoints) {
    if (!c.importBatchId) continue;
    dated.add(c.importBatchId);
    if (c.date <= asOf) seen.add(c.importBatchId);
  }
  return batches.filter((b) => {
    const period = periodOfBatch(b.params);
    if (period) return period.from <= asOf;
    return seen.has(b.id) || (!dated.has(b.id) && b.rowCount === 0);
  });
}

/** Coverage as of a date: spans that start after it go, and the rest end on it at the latest. */
export function coverageAsOf(coverage: Map<string, CoveredSpan[]>, asOf: IsoDate): Map<string, CoveredSpan[]> {
  const out = new Map<string, CoveredSpan[]>();
  for (const [accountId, spans] of coverage) {
    const cut = spans.filter((s) => s.from <= asOf).map((s) => ({ from: s.from, to: s.to > asOf ? asOf : s.to }));
    if (cut.length > 0) out.set(accountId, cut);
  }
  return out;
}

export function isCovered(coverage: Map<string, CoveredSpan[]>, accountId: string, date: IsoDate): boolean {
  return (coverage.get(accountId) ?? []).some((s) => s.from <= date && date <= s.to);
}
