// The app's one market refresh per database: the Market page's refreshes, prices fetched for new instruments and the
// refresh before a snapshot all queue here, so two never run against the same db at once.
import type { Db } from "@/core/db/drizzle";
import { createRefreshRunner, type RefreshRunner } from "@/core/market";
import { refreshWithFollowUps } from "@/core/holdings/afterRefresh";
import { withDecisionsHeld } from "@/core/decisions/journal";
import { httpGet } from "@/platform/http";

const runners = new WeakMap<Db, RefreshRunner>();

export function marketRunner(db: Db): RefreshRunner {
  let r = runners.get(db);
  if (!r) {
    r = createRefreshRunner(db, (opts) => refreshWithFollowUps(db, httpGet, opts));
    runners.set(db, r);
  }
  return r;
}

/**
 * Runs `fn` that replaces the data (Start over, Restore) alone: after the refresh in progress, with the refreshes queued behind
 * it dropped, and holding the ledger lock and then the decision journal's, so no late price, split, setting, rebuild or
 * decision (a goal or a setting saved meanwhile, which takes no ledger lock) lands on the replaced data.
 */
export function replacingData<T>(db: Db, fn: () => Promise<T>): Promise<T> {
  return marketRunner(db).runAlone(() => withDecisionsHeld(db, fn));
}
