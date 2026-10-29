// Statement chain: when several statements of one account are imported together, each
// one's implied opening balance must equal the previous one's closing balance. A mismatch means
// a month is missing, a file is from another account, or the parser lost rows in one of them.

import type { IsoDate } from "@/core/model/dates";
import type { Dec } from "@/core/model/decimal";
import { checkpointFromRows, openingBalanceFromRows } from "./toTransactions";
import type { CanonicalRow } from "./types";

export interface ChainLink {
  name: string;
  from: IsoDate;
  to: IsoDate;
  rows: number;
  /** Balance before the first row, as the statement implies it. */
  opening: Dec;
  /** Balance after the last row. */
  closing: Dec;
}

export interface ChainBreak {
  /** The statement whose closing balance is not carried forward. */
  before: ChainLink;
  /** The statement that opens with a different balance. */
  after: ChainLink;
  /** after.opening − before.closing. */
  delta: Dec;
  /** The later statement starts on or before the earlier one ends. */
  overlap: boolean;
}

export interface StatementChain {
  /** Statements with a running balance, oldest first. */
  links: ChainLink[];
  breaks: ChainBreak[];
}

export function statementChain(files: readonly { name: string; rows: readonly CanonicalRow[] }[], opts: { liability?: boolean } = {}): StatementChain {
  const links: ChainLink[] = [];
  for (const f of files) {
    if (f.rows.length === 0) continue;
    const opening = openingBalanceFromRows(f.rows, opts);
    const closing = checkpointFromRows(f.rows);
    if (!opening || !closing) continue;
    let to = f.rows[0]!.tradeDate;
    for (const r of f.rows) if (r.tradeDate > to) to = r.tradeDate;
    links.push({ name: f.name, from: opening.firstRowDate, to, rows: f.rows.length, opening: opening.balance, closing: closing.balance });
  }
  links.sort((a, b) => (a.from < b.from ? -1 : a.from > b.from ? 1 : a.to < b.to ? -1 : a.to > b.to ? 1 : 0));
  const breaks: ChainBreak[] = [];
  for (let i = 1; i < links.length; i++) {
    const before = links[i - 1]!;
    const after = links[i]!;
    const delta = after.opening.minus(before.closing);
    const overlap = after.from <= before.to;
    if (!delta.isZero() || overlap) breaks.push({ before, after, delta, overlap });
  }
  return { links, breaks };
}
