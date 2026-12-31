// The To settle list: open items ranked by the money at stake, what is still to import, what the user
// accepted, and what settled lately. Reading it records what was seen (so a settled item can be shown); applying a
// suggestion is the only other write, and only when the user asks.

import type { Db } from "@/core/db/drizzle";
import { ZERO, type Dec } from "@/core/model/decimal";
import { today, type IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { updateFixedIncomeHolding } from "@/core/fixedincome/book";
import { readItems } from "./items";
import { comparePlan, standings } from "./stage";
import { loadAccepted, readSettled, recordSeen, type Acceptance, type SettledItem } from "./state";
import type { OpenItem, OpenItemKind, Suggestion } from "./types";
import { t } from "@/strings";

export * from "./types";
export { acceptItem, reopenItem, REOPEN_TOLERANCE, SETTLED_SHOWN_DAYS, type Acceptance, type SettledItem } from "./state";
export { openItems } from "./items";
export { sourceStage, isPending, itemState, itemIsOf, type SourceStage, type ItemState, type SettleOf } from "./stage";
export { guideById, planGroupLabel } from "./catalogue";

export interface SettleList {
  /** Mismatches, doubts and gaps not accepted: largest INR at stake first, those without an amount after. */
  open: OpenItem[];
  /** Sources and accounts still to import that no open item asks about: most money seen going there first, then by title. */
  plan: OpenItem[];
  /** Of the open items and the plan, those accepted before that have moved since: how they were accepted, by item id. */
  reopened: Readonly<Record<string, Acceptance>>;
  /** What to import next, by its own name: of all still to import and not accepted, the one most money went to. */
  nextImport: string | null;
  accepted: { item: OpenItem; acceptance: Acceptance }[];
  settled: SettledItem[];
  /**
   * Over `open`: how many; the measured money in INR (differences from statements, money moved with no record); the value
   * resting on unverified bases in INR; how many carry an amount in a currency with no INR rate; how many sources to import.
   */
  totals: { count: number; measuredInr: Dec; unverifiedInr: Dec; withoutInr: number; plan: number };
}

const KIND_RANK: Record<OpenItemKind, number> = { mismatch: 0, doubt: 1, gap: 2, plan: 3 };

/**
 * Measured money first (a difference from a statement, money moved with no record), largest first; then value resting on an
 * unverified basis, largest first; then items without an amount. The two measures are not comparable: a definite ₹1,830
 * difference is a known error, while ₹25L of unconfirmed holdings is a value of which some part may be wrong.
 */
export function rankOpen(items: readonly OpenItem[]): OpenItem[] {
  const tier = (i: OpenItem) => (i.atStake === null ? 2 : i.atStake.measure === "unverified" ? 1 : 0);
  return [...items].sort((a, b) => {
    const byTier = tier(a) - tier(b);
    if (byTier !== 0) return byTier;
    const x = a.atStake?.inr ?? null;
    const y = b.atStake?.inr ?? null;
    if (x !== null && y !== null && !x.eq(y)) return y.cmp(x);
    if ((x === null) !== (y === null)) return x === null ? 1 : -1;
    return KIND_RANK[a.kind] - KIND_RANK[b.kind] || a.title.localeCompare(b.title);
  });
}

export async function settleList(db: Db, asOf: IsoDate = today()): Promise<SettleList> {
  const { items, withdrawn } = await readItems(db, asOf);
  const accepted = await loadAccepted(db);
  const standing = standings(items, accepted);
  // only today's list is recorded: a past "as of" on Reconcile is a view, and must not settle today's items or drop what the
  // user accepted
  const settled = asOf >= today() ? await recordSeen(db, standing.map((x) => x.item), asOf, withdrawn) : await readSettled(db, asOf);
  const open: OpenItem[] = [];
  const plan: OpenItem[] = [];
  const kept: SettleList["accepted"] = [];
  const reopened: Record<string, Acceptance> = {};
  for (const { item, state } of standing) {
    if (state.s === "accepted") {
      kept.push({ item, acceptance: state.acceptance });
      continue;
    }
    if (state.s === "reopened") reopened[item.id] = state.was;
    if (item.kind === "plan") plan.push(item);
    else open.push(item);
  }
  const ranked = rankOpen(open);
  let measuredInr = ZERO;
  let unverifiedInr = ZERO;
  let withoutInr = 0;
  // a holding two items question (no price, and not confirmed by a depository statement) is counted once in the total
  const countedHoldings = new Set<string>();
  for (const i of ranked) {
    if (!i.atStake) continue;
    if (i.atStake.inr === null) withoutInr++;
    else if (i.atStake.measure === "unverified") {
      const parts = i.atStake.holdings;
      if (!parts) unverifiedInr = unverifiedInr.plus(i.atStake.inr);
      else
        for (const [key, inr] of Object.entries(parts)) {
          if (countedHoldings.has(key)) continue;
          countedHoldings.add(key);
          unverifiedInr = unverifiedInr.plus(inr);
        }
    } else measuredInr = measuredInr.plus(i.atStake.inr);
  }
  plan.sort(comparePlan);
  const answered = new Set(kept.map((k) => k.item.id));
  const next = items.filter((i) => i.kind === "plan" && !answered.has(i.id) && !(i.askedBy && answered.has(i.askedBy))).sort(comparePlan)[0];
  kept.sort((a, b) => b.acceptance.acceptedAt.localeCompare(a.acceptance.acceptedAt));
  return { open: ranked, plan, reopened, nextImport: next?.importName ?? null, accepted: kept, settled, totals: { count: ranked.length, measuredInr, unverifiedInr, withoutInr, plan: plan.length } };
}

/** Apply a derived fix the user chose. What it applies stays marked assumed where it was. */
export async function applySuggestion(db: Db, s: Suggestion): Promise<string> {
  const a = s.action;
  if (a.type === "bond_terms") {
    const inst = await repo.getInstrument(db, a.instrumentId);
    if (!inst) throw new Error(t("reconcile.items.errors.instrumentGone"));
    // kept in the instrument's notes as written today; nothing reads it back
    const note = t("fixedincome.note.suggestionApplied", { basis: s.basis });
    if (!inst.priceSource) await repo.updateInstrument(db, inst.id, { priceSource: "accrual" });
    const { priceRows } = await updateFixedIncomeHolding(db, inst.id, { terms: a.terms, notes: inst.notes ? `${inst.notes} ${note}` : note });
    return t("reconcile.items.termsSaved", { name: inst.name, count: priceRows });
  }
  throw new Error(t("reconcile.items.errors.unknownSuggestion"));
}
export { sourceDue, nextPeriodEnd, addMonths, dueStatusLabel, DUE_STATUS_LABELS, OVERDUE_AFTER_DAYS, type DueStatus, type SourceDue, type GuideDue } from "./due";
export { sourcesOverview, statementsDue, dueNow, whatTheAppReads, sourceGroupOf, SOURCE_GROUPS, sourceStatusLabel, SOURCE_STATUS_LABELS, MAX_GAPS, type SourcesOverview, type SourceGroup, type SourceRow, type SourceAccount, type SourceFile, type SourceGap, type SourceStatus, type SourceGroupId, type Reader, type ReaderGroup, type ReadFormat } from "./sources";
