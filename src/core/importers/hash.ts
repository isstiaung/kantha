// Row hashing for dedupe. SHA-256 via WebCrypto: works in Node ≥ 20 and WebKit.

import type { TransactionType } from "@/core/model/enums";
import type { CanonicalRow } from "./types";
import { t } from "@/strings";
import { money } from "@/strings/format";

export interface HashedRow {
  row: CanonicalRow;
  hash: string;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** Types that take money out of the account and types that bring it in (sign conventions in core/model/enums.ts). */
const DEBIT_TYPES: ReadonlySet<TransactionType> = new Set(["BUY", "WITHDRAWAL", "FEE", "TAX", "CARD_SPEND"]);
const CREDIT_TYPES: ReadonlySet<TransactionType> = new Set(["SELL", "DIVIDEND", "INTEREST", "COUPON", "DEPOSIT", "CARD_PAYMENT", "MATURITY"]);

/**
 * What the statement says of a row's type: the way its money moved. A cash type stands for its direction, so a
 * changed type rule (SALARY → INTEREST) re-imports onto the same rows; the types that move no cash (splits, bonuses,
 * opening plugs, grants, rewards) keep their own name.
 */
export function identityDirection(type: TransactionType): string {
  return DEBIT_TYPES.has(type) ? "debit" : CREDIT_TYPES.has(type) ? "credit" : type;
}

/**
 * Sources that read the same cash statement hash under one key, so a file imported through a bespoke parser that
 * wraps a preset (Axis: `axis_relationship` over `axis_savings`) dedupes against the same file mapped by the column
 * mapper ("generic"), and the other way round; likewise Canara's PPF statement PDF (`canara_ppf`) and its CSV mapped with the
 * PPF preset. A bank's own reader in an add-on is added here too: a statement read through the column mapper before it came is then not
 * booked twice. A suffix (":opening") is kept.
 */
export const CASH_STATEMENT_SOURCES: ReadonlySet<string> = new Set(["generic", "axis_relationship", "canara_ppf"]);
const CASH_STATEMENT_KEY = "cash_statement";

export function dedupeSource(source: string): string {
  const i = source.indexOf(":");
  const base = i < 0 ? source : source.slice(0, i);
  return CASH_STATEMENT_SOURCES.has(base) ? CASH_STATEMENT_KEY + (i < 0 ? "" : source.slice(i)) : source;
}

/** Rows of Zerodha's account (demat AMC, DP charges, gateway fees) that its funds statement and its Tax P&L both list. */
export const ZERODHA_ACCOUNT_LINES = "zerodha_account_lines";

/**
 * The fields that make two rows "the same transaction" for dedupe purposes. A row that prints the account's running balance is
 * pinned by it: the same day, direction, amount and balance are the same moment of the account, whatever the narration says
 * (two downloads of one statement break a long narration at different places). A row with no balance keeps its narration.
 */
function identityParts(row: CanonicalRow): [string, string, string, string, string] {
  // a row the source gives an id of its own is known by it (with its type, asset and units), not by its words
  return [row.tradeDate, identityDirection(row.type), row.amount.toFixed(), row.balance !== undefined ? "" : (row.identity ?? row.narration ?? ""), row.balance?.toFixed() ?? ""];
}

/** The older identity: the narration counted on a row with a running balance too. */
function narratedIdentityParts(row: CanonicalRow): [string, string, string, string, string] {
  return [row.tradeDate, identityDirection(row.type), row.amount.toFixed(), row.narration ?? "", row.balance?.toFixed() ?? ""];
}

/**
 * Stable hash of one row. `occurrence` is the k-th (0-based) identical row within the
 * same file, so two genuinely identical UPI payments on one day both survive while a
 * re-import of the same statement maps onto the same hashes.
 */
export function hashRow(source: string, accountId: string, row: CanonicalRow, occurrence: number): Promise<string> {
  return sha256Hex(JSON.stringify([dedupeSource(source), accountId, ...identityParts(row), occurrence]));
}

/** The older hash of a row (its narration in the identity even with a running balance); the same as `hashRow` for a row without one. */
export function narratedHashRow(source: string, accountId: string, row: CanonicalRow, occurrence: number): Promise<string> {
  return sha256Hex(JSON.stringify([dedupeSource(source), accountId, ...narratedIdentityParts(row), occurrence]));
}

/** The identity of a row as `hashRows` numbers it: rows with the same key in one file are told apart by occurrence. */
export function identityKey(row: CanonicalRow): string {
  return JSON.stringify(identityParts(row));
}

/** The identity of a row as `hashRows` numbered it while the narration always counted. */
export function narratedIdentityKey(row: CanonicalRow): string {
  return JSON.stringify(narratedIdentityParts(row));
}

/**
 * The hash a row had before the identity took its direction (the type itself in the identity, the source as given). Only the one-off rehash of
 * stored rows uses it, to recognise a row's stored hash and recover its balance and occurrence.
 */
export function legacyHashRow(source: string, accountId: string, row: CanonicalRow, occurrence: number): Promise<string> {
  return sha256Hex(JSON.stringify([source, accountId, row.tradeDate, row.type, row.amount.toFixed(), row.narration ?? "", row.balance?.toFixed() ?? "", occurrence]));
}

/** Hash every row of a file, numbering identical rows by their order of appearance; a row another source lists too hashes under its shared key. */
export function hashRows(source: string, accountId: string, rows: readonly CanonicalRow[]): Promise<string[]> {
  const seen = new Map<string, number>();
  return Promise.all(
    rows.map((row) => {
      const key = identityKey(row);
      const k = seen.get(key) ?? 0;
      seen.set(key, k + 1);
      return hashRow(row.dedupeAs ?? source, accountId, row, k);
    }),
  );
}

/** The sources a row read under `source` may have been stored with under the legacy identity. */
function legacySources(source: string): string[] {
  const i = source.indexOf(":");
  const base = i < 0 ? source : source.slice(0, i);
  const suffix = i < 0 ? "" : source.slice(i);
  return CASH_STATEMENT_SOURCES.has(base) ? [...CASH_STATEMENT_SOURCES].map((s) => s + suffix) : [source];
}

/**
 * Each row's legacy hashes (type in the identity, the source as given), numbered within the file as `hashRows` numbered
 * them then, under every source the row may have been stored with. A stored row the one-off rehash could not reproduce
 * (re-typed or re-worded since import) still carries one of these, so a re-import of its file still finds it.
 */
export async function legacyHashRows(source: string, accountId: string, rows: readonly CanonicalRow[]): Promise<string[][]> {
  const out: string[][] = rows.map(() => []);
  for (const src of legacySources(source)) {
    const seen = new Map<string, number>();
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      const key = JSON.stringify([row.tradeDate, row.type, row.amount.toFixed(), row.narration ?? "", row.balance?.toFixed() ?? ""]);
      const k = seen.get(key) ?? 0;
      seen.set(key, k + 1);
      out[i]!.push(await legacyHashRow(src, accountId, row, k));
    }
  }
  // a row with a running balance stored under the older identity carries its narration in its hash: numbered within the file as then
  if (rows.some((r) => r.balance !== undefined)) {
    const seen = new Map<string, number>();
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]!;
      const key = narratedIdentityKey(row);
      const k = seen.get(key) ?? 0;
      seen.set(key, k + 1);
      if (row.balance !== undefined) out[i]!.push(await narratedHashRow(row.dedupeAs ?? source, accountId, row, k));
    }
  }
  return out;
}

/** A row is a duplicate when its hash, or one of its legacy hashes (`legacyHashRows`), is already stored. */
export function partitionByHash(
  rows: readonly CanonicalRow[],
  hashes: readonly string[],
  existing: ReadonlySet<string>,
  legacy?: readonly (readonly string[])[],
): { fresh: HashedRow[]; duplicates: HashedRow[] } {
  if (rows.length !== hashes.length) throw new Error(`partitionByHash: ${rows.length} rows but ${hashes.length} hashes`);
  const fresh: HashedRow[] = [];
  const duplicates: HashedRow[] = [];
  rows.forEach((row, i) => {
    const hash = hashes[i]!;
    const stored = existing.has(hash) || (legacy?.[i] ?? []).some((h) => existing.has(h));
    (stored ? duplicates : fresh).push({ row, hash });
  });
  return { fresh, duplicates };
}

/**
 * Rows with no running balance that dedupe against a row of another file. Identical rows are numbered within one file
 * only, and a card statement prints no balance to tell two equal spends apart, so two files each holding one such
 * spend collapse into one row: right for an overlapping download, wrong for two real spends. The preview names them
 * ("possible duplicate: check") without changing the dedupe. `stored` maps a stored row's hash to the file it came from.
 */
export function possibleCrossFileDuplicates(
  files: readonly { filename: string; rows: readonly CanonicalRow[]; hashes: readonly string[] }[],
  stored: ReadonlyMap<string, string> = new Map(),
): string[] {
  const out: string[] = [];
  const earlier = new Map<string, string>();
  for (const f of files) {
    f.rows.forEach((row, i) => {
      const hash = f.hashes[i]!;
      const other = earlier.get(hash) ?? stored.get(hash);
      if (row.balance === undefined && other !== undefined && other !== f.filename) {
        out.push(t("imports.problem.sameRow", { file: f.filename, row: t("imports.rowLabel.row", { date: row.tradeDate, narration: row.narration ?? "", amount: money(row.amount, row.currency) }).replace(/\s+/g, " ").trim(), other }));
      }
    });
    f.rows.forEach((_, i) => {
      if (!earlier.has(f.hashes[i]!)) earlier.set(f.hashes[i]!, f.filename);
    });
  }
  return out;
}
