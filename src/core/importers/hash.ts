// Row hashing for dedupe. SHA-256 via WebCrypto: works in Node ≥ 20 and WebKit.

import type { CanonicalRow } from "./types";

export interface HashedRow {
  row: CanonicalRow;
  hash: string;
}

export async function sha256Hex(input: string): Promise<string> {
  const digest = await globalThis.crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}

/** The fields that make two rows "the same transaction" for dedupe purposes. */
function identityParts(row: CanonicalRow): [string, string, string, string, string] {
  return [row.tradeDate, row.type, row.amount.toFixed(), row.narration ?? "", row.balance?.toFixed() ?? ""];
}

/**
 * Stable hash of one row. `occurrence` is the k-th (0-based) identical row within the
 * same file, so two genuinely identical UPI payments on one day both survive while a
 * re-import of the same statement maps onto the same hashes.
 */
export function hashRow(source: string, accountId: string, row: CanonicalRow, occurrence: number): Promise<string> {
  return sha256Hex(JSON.stringify([source, accountId, ...identityParts(row), occurrence]));
}

/** Hash every row of a file, numbering identical rows by their order of appearance. */
export function hashRows(source: string, accountId: string, rows: readonly CanonicalRow[]): Promise<string[]> {
  const seen = new Map<string, number>();
  return Promise.all(
    rows.map((row) => {
      const key = JSON.stringify(identityParts(row));
      const k = seen.get(key) ?? 0;
      seen.set(key, k + 1);
      return hashRow(source, accountId, row, k);
    }),
  );
}

export function partitionByHash(
  rows: readonly CanonicalRow[],
  hashes: readonly string[],
  existing: ReadonlySet<string>,
): { fresh: HashedRow[]; duplicates: HashedRow[] } {
  if (rows.length !== hashes.length) throw new Error(`partitionByHash: ${rows.length} rows but ${hashes.length} hashes`);
  const fresh: HashedRow[] = [];
  const duplicates: HashedRow[] = [];
  rows.forEach((row, i) => {
    const hash = hashes[i]!;
    (existing.has(hash) ? duplicates : fresh).push({ row, hash });
  });
  return { fresh, duplicates };
}
