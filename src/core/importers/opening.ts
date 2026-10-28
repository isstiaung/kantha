// Opening-balance plugs.
//
// A bank statement that starts mid-history implies a balance before its first row. The import
// records it as an OPENING_BALANCE cash row dated the day before, tagged with the balance it
// reproduces (`raw.impliedBalance`) and the statement's first row date (`raw.firstRowDate`).
// Statements arrive newest-first in practice (a portal's 3-year window now, e-mailed monthly
// statements or a branch printout later), so when rows dated on/before a plug land on the
// ledger, every such plug is re-derived: plug = implied balance − ledger cash just before it.
// A zero plug stays as a zero row (the statements join up; deleting the older import later re-derives
// it); a non-zero one is the visible gap.

import type { Db } from "@/core/db/drizzle";
import type { Transaction } from "@/core/db/schema";
import { buildPositionBook } from "@/core/engine/positions";
import type { IsoDate } from "@/core/model/dates";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { hashRows, type HashedRow } from "./hash";
import type { CanonicalRow } from "./types";

export interface ImpliedOpening {
  /** Day before the first row: the plug's trade date. */
  date: IsoDate;
  /** Balance the statement shows before its first row. */
  balance: Dec;
  firstRowDate: IsoDate;
}

export function openingNarration(o: { firstRowDate: IsoDate | null }): string {
  return o.firstRowDate ? `Opening balance before statement starting ${o.firstRowDate}` : "Opening balance";
}

/** The canonical row that plugs the gap before a statement's first row. */
export function openingRow(o: ImpliedOpening, currency: string): CanonicalRow {
  return {
    tradeDate: o.date,
    type: "OPENING_BALANCE",
    amount: o.balance,
    fees: ZERO,
    taxes: ZERO,
    currency,
    narration: openingNarration(o),
    rowIndex: -1,
    raw: { impliedBalance: o.balance.toFixed(), firstRowDate: o.firstRowDate },
  };
}

/** Hashed under `<source>:opening` so a re-import of the same statement skips it; null when already recorded. */
export async function hashedOpeningRow(db: Db, source: string, accountId: string, o: ImpliedOpening, currency: string): Promise<HashedRow | null> {
  const row = openingRow(o, currency);
  const [hash] = await hashRows(`${source}:opening`, accountId, [row]);
  if (!hash) return null;
  if ((await repo.existingHashes(db, [hash])).size > 0) return null;
  return { row, hash };
}

export interface OpeningPlug {
  id: string;
  date: IsoDate;
  currency: string;
  /** What the row currently adds to cash. */
  amount: Dec;
  /** Balance the statement showed before its first row; equals `amount` for plugs recorded before anything preceded them. */
  impliedBalance: Dec;
  firstRowDate: IsoDate | null;
}

function asPlug(t: Transaction): OpeningPlug {
  const raw = (t.raw ?? {}) as Record<string, unknown>;
  const implied = typeof raw.impliedBalance === "string" && raw.impliedBalance !== "" ? D(raw.impliedBalance) : t.amount;
  const first = typeof raw.firstRowDate === "string" && raw.firstRowDate !== "" ? raw.firstRowDate : null;
  return { id: t.id, date: t.tradeDate, currency: t.currency, amount: t.amount, impliedBalance: implied, firstRowDate: first };
}

function isCashPlug(t: Transaction): boolean {
  return t.type === "OPENING_BALANCE" && t.instrumentId === null;
}

/** Cash plugs on the account dated on/after `from`: the ones rows from `from` onwards would precede. Oldest first. */
export async function openingPlugsFrom(db: Db, accountId: string, from: IsoDate): Promise<OpeningPlug[]> {
  const { rows } = await repo.listTransactions(db, { accountId, type: "OPENING_BALANCE", from }, { limit: 10_000, offset: 0, sort: { by: "tradeDate", dir: "asc" } });
  return rows.filter(isCashPlug).map(asPlug);
}

export interface PlugChange {
  date: IsoDate;
  currency: string;
  impliedBalance: Dec;
  /** Ledger cash just before the plug, from everything else on the account. */
  ledger: Dec;
  before: Dec;
  /** Zero when the statements join up: the row stays (at zero) so a later deletion of the older statement can bring it back. */
  after: Dec;
}

function cashBefore(txns: readonly Transaction[], accountId: string, currency: string, date: IsoDate, excludeId: string): Dec {
  const book = buildPositionBook(
    txns.filter((t) => t.id !== excludeId),
    date,
  );
  const pos = book.positions().find((p) => p.accountId === accountId && p.instrumentId === null && p.currency === currency);
  return pos ? pos.quantity : ZERO;
}

/**
 * Re-derive every cash plug on the account dated on/after `from`, oldest first, so that the
 * ledger just before each plug plus the plug equals the balance its statement showed.
 * Returns what changed; untouched plugs are not listed.
 */
export async function rederiveOpeningPlugs(db: Db, accountId: string, from: IsoDate): Promise<PlugChange[]> {
  const plugs = await openingPlugsFrom(db, accountId, from);
  if (plugs.length === 0) return [];
  let txns = (await repo.listTransactions(db, { accountId }, { limit: 1_000_000, offset: 0, sort: { by: "tradeDate", dir: "asc" } })).rows;
  const changes: PlugChange[] = [];
  for (const plug of plugs) {
    const ledger = cashBefore(txns, accountId, plug.currency, plug.date, plug.id);
    const after = plug.impliedBalance.minus(ledger);
    if (after.eq(plug.amount)) continue;
    const base = { date: plug.date, currency: plug.currency, impliedBalance: plug.impliedBalance, ledger, before: plug.amount };
    const narration = after.isZero()
      ? `${openingNarration(plug)} (the earlier statements reach exactly this balance: nothing to add)`
      : `${openingNarration(plug)} (statement shows ${plug.impliedBalance.toFixed(2)}, earlier rows reach ${ledger.toFixed(2)})`;
    const updated = await repo.updateTransaction(db, plug.id, { amount: after, narration });
    txns = txns.map((t) => (t.id === plug.id ? updated : t));
    changes.push({ ...base, after });
  }
  return changes;
}
