// One-off: stored rows take the dedupe identity `hashRows` uses now (direction for the type, one key for the sources
// that read the same cash statement), so a database imported before keeps deduping the files it already holds.

import type { Db } from "@/core/db/drizzle";
import type { Transaction } from "@/core/db/schema";
import { Decimal, type Dec } from "@/core/model/decimal";
import { TRANSACTION_TYPES, type TransactionType } from "@/core/model/enums";
import * as repo from "@/core/repo";
import { parseAmount } from "./generic/parse";
import { dedupeSource, hashRow, identityKey, legacyHashRow, narratedHashRow, ZERODHA_ACCOUNT_LINES } from "./hash";
import type { CanonicalRow } from "./types";

export interface RehashResult {
  /** Rows whose stored hash was recognised and rewritten. */
  rehashed: number;
  /** Rows with a hash this could not reproduce (edited since import, or written by other code): left as they are. */
  unrecognised: number;
}

/** The key and row a stored row hashes under today: Zerodha's account lines under their shared key, a funds-statement row without its balance. */
function currentIdentity(t: Transaction, source: string, row: CanonicalRow): { source: string; row: CanonicalRow } {
  const base = source.split(":")[0];
  const { balance: _balance, ...unbalanced } = row;
  const fromLedger = base === "zerodha_ledger";
  const shared = (fromLedger && (t.type === "FEE" || t.type === "TAX")) || (base === "zerodha_taxpnl" && (t.raw as Record<string, unknown> | null)?.sheet === "Other Debits and Credits");
  return { source: shared ? ZERODHA_ACCOUNT_LINES : source, row: fromLedger || shared ? unbalanced : row };
}

function asRow(t: Transaction, type: TransactionType, balance: Dec | undefined): CanonicalRow {
  return {
    tradeDate: t.tradeDate,
    type,
    amount: t.amount,
    fees: t.fees,
    taxes: t.taxes,
    currency: t.currency,
    ...(t.narration !== null ? { narration: t.narration } : {}),
    ...(balance !== undefined ? { balance } : {}),
    rowIndex: 0,
    raw: {},
  };
}

/** The running balances a stored row may have carried: the mapped balance column first, then every figure in its raw cells. */
function balanceCandidates(t: Transaction, balanceHeader: string | undefined): (Dec | undefined)[] {
  const raw = (t.raw ?? {}) as Record<string, unknown>;
  const out: (Dec | undefined)[] = [];
  const seen = new Set<string>();
  const add = (v: Dec | null | undefined) => {
    if (v === null || v === undefined || seen.has(v.toFixed())) return;
    seen.add(v.toFixed());
    out.push(v);
  };
  if (balanceHeader !== undefined && typeof raw[balanceHeader] === "string") add(parseAmount(raw[balanceHeader] as string));
  out.push(undefined);
  for (const v of Object.values(raw)) {
    if (typeof v === "string") add(parseAmount(v));
    else if (typeof v === "number" && Number.isFinite(v)) add(new Decimal(v));
  }
  return out;
}

/**
 * Rewrite every imported row's hash under the current identity. A row's stored hash is first reproduced under the old
 * one (its batch's source, or `<source>:opening`; its type, or any type it was imported as before a later retype; a
 * balance from its raw cells; its occurrence), which gives back what the hash was made of. Rows of one identity are
 * numbered in import order, as `hashRows` numbers them within a file, and a number already taken moves to the next.
 * Rows whose hash cannot be reproduced keep it. Idempotent: a rewritten hash is not an old one.
 */
export async function rehashStoredRows(db: Db): Promise<RehashResult> {
  const batches = (await repo.listImportBatches(db)).slice().sort((a, b) => (a.importedAt < b.importedAt ? -1 : a.importedAt > b.importedAt ? 1 : 0));
  const byBatch = new Map<string, Transaction[]>();
  for (const t of await repo.allTransactions(db)) {
    if (!t.importBatchId || !t.sourceRowHash) continue;
    byBatch.set(t.importBatchId, [...(byBatch.get(t.importBatchId) ?? []), t]);
  }

  const matched: { t: Transaction; source: string; row: CanonicalRow; occurrence: number }[] = [];
  const kept = new Set<string>();
  let unrecognised = 0;
  for (const b of batches) {
    const rows = byBatch.get(b.id) ?? [];
    const mapping = b.params.mapping as { balance?: unknown } | undefined;
    const balanceHeader = typeof mapping?.balance === "string" ? mapping.balance : undefined;
    const same = new Map<string, number>();
    const looseKey = (t: Transaction) => `${t.tradeDate}|${t.amount.toFixed()}|${t.narration ?? ""}`;
    for (const t of rows) same.set(looseKey(t), (same.get(looseKey(t)) ?? 0) + 1);
    const found: typeof matched = [];
    for (const t of rows) {
      const occurrences = same.get(looseKey(t)) ?? 1;
      const balances = balanceCandidates(t, balanceHeader);
      const tryTypes = async (types: readonly TransactionType[]) => {
        for (const source of [b.source, `${b.source}:opening`])
          for (const type of types)
            for (const balance of balances)
              for (let k = 0; k < occurrences; k++) {
                const row = asRow(t, type, balance);
                // the hash before the direction identity, the older one (the narration of a row with a running balance in
                // it), or the one it brought (a database rehashed already)
                if ((await legacyHashRow(source, t.accountId, row, k)) === t.sourceRowHash || (await hashRow(source, t.accountId, row, k)) === t.sourceRowHash || (balance !== undefined && (await narratedHashRow(source, t.accountId, row, k)) === t.sourceRowHash)) return { t, source, row, occurrence: k };
              }
        return null;
      };
      const hit = (await tryTypes([t.type])) ?? (await tryTypes(TRANSACTION_TYPES.filter((x) => x !== t.type)));
      if (hit) found.push(hit);
      else {
        unrecognised += 1;
        kept.add(t.sourceRowHash!);
      }
    }
    // a batch's rows in file order: by occurrence among identical rows, then as stored
    matched.push(...found.map((f, i) => ({ f, i })).sort((x, y) => x.f.occurrence - y.f.occurrence || x.i - y.i).map((x) => x.f));
  }

  const next = new Map<string, number>();
  const taken = new Set(kept);
  const plan: { id: string; hash: string }[] = [];
  for (const m of matched) {
    // a funds-statement row carries no running balance now, and Zerodha's account lines hash under their shared key
    const { source, row } = currentIdentity(m.t, m.source, m.row);
    const key = JSON.stringify([dedupeSource(source), m.t.accountId, identityKey(row)]);
    let k = next.get(key) ?? 0;
    let hash = await hashRow(source, m.t.accountId, row, k);
    while (taken.has(hash)) hash = await hashRow(source, m.t.accountId, row, ++k);
    next.set(key, k + 1);
    taken.add(hash);
    if (hash !== m.t.sourceRowHash) plan.push({ id: m.t.id, hash });
  }
  // two passes: a new hash may be another row's old one, and the column is unique
  for (const p of plan) await repo.updateTransaction(db, p.id, { sourceRowHash: `rehash:${p.id}` });
  for (const p of plan) await repo.updateTransaction(db, p.id, { sourceRowHash: p.hash });
  return { rehashed: plan.length, unrecognised };
}
