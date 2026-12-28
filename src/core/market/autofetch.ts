// Prices fetch themselves: an instrument that comes into being (an import, + Instrument, a side pocket), that now needs
// earlier history than it has, or whose feed changes is fetched in the background, so no "Refresh all" step is needed for it
// to be valued. Refreshes against one db run one at a time (RefreshRunner).

import type { Db } from "@/core/db/drizzle";
import type { Instrument } from "@/core/db/schema";
import * as repo from "@/core/repo";
import { getMarketSettings, needsEarlierHistory, wantedHistoryStart, type RefreshOptions, type RefreshReport } from "./refresh";
import { feedKey, quietNoFeed } from "./noFeed";
import { sourceIdsFor } from "./resolve";
import { earliestFeedPriceDate } from "./store";
import { ACCRUAL_SOURCE } from "./types";
import { t } from "@/strings";

/** Whether a refresh can price the instrument from a feed: not valued by hand, not accrued from its terms, a source applies. */
export function pricedByFeed(instr: Instrument): boolean {
  return !instr.manualValued && instr.priceSource !== ACCRUAL_SOURCE && sourceIdsFor(instr).length > 0;
}

export interface PricesNeeded {
  instrument: Instrument;
  /** It has prices, but they start after the history it now needs (an earlier tradebook arrived); otherwise it has none. */
  earlier: boolean;
}

/**
 * Of these instruments, the ones a feed can price that have no feed price yet, or whose stored series starts after the history
 * they now need, by the same test the refresh uses to backfill (`needsEarlierHistory`). One no feed listed at its last fetch and
 * that is not held is left out: asking again gets the same answer, and its failure was said once already.
 */
export async function instrumentsNeedingPrices(db: Db, ids: readonly string[]): Promise<PricesNeeded[]> {
  const asked = new Set(ids);
  const settings = await getMarketSettings(db);
  const backfilled = settings.backfilled ?? {};
  const out: PricesNeeded[] = [];
  for (const i of await repo.listInstruments(db)) {
    if (!asked.has(i.id) || !pricedByFeed(i)) continue;
    if (await quietNoFeed(db, i, settings.notFound)) continue;
    const earliest = await earliestFeedPriceDate(db, i.id);
    if (earliest === null) out.push({ instrument: i, earlier: false });
    else if (needsEarlierHistory(await wantedHistoryStart(db, i.id), earliest, backfilled[i.id], sourceIdsFor(i)[0]!)) out.push({ instrument: i, earlier: true });
  }
  return out;
}

/**
 * What is checked after an import: every instrument. The holdings rebuilt after it can re-date rows of instruments the
 * file never named (a year-end balance placing an SGB's reconstructed purchase earlier).
 */
export async function instrumentsToCheckAfterImport(db: Db): Promise<string[]> {
  return (await repo.listInstruments(db)).map((i) => i.id);
}

/** After an edit, whether the instrument's history is fetched again in full: its feed changed and it still has one. */
export function refetchAfterEdit(before: Instrument, after: Instrument): boolean {
  return pricedByFeed(after) && feedKey(before) !== feedKey(after);
}

/** A refresh that was queued when the data was replaced (Start over, Restore): it never ran. */
export class RefreshDropped extends Error {
  constructor() {
    super(t("market.error.refreshDropped"));
    this.name = "RefreshDropped";
  }
}

/**
 * How the refreshes asked for (Refresh all, a row's Refresh, the one before a check) stand, for any page to show: `queued` behind
 * something else, `running` with what it last said and how many instruments are done, or `settled` with the last one's outcome until the next is asked. Prices
 * fetched in the background (`fetchMissing`) are told of where they were asked from, not here.
 */
export type RefreshStatus =
  | { state: "idle" }
  | { state: "queued" }
  | { state: "running"; progress: string | null; at?: { done: number; total: number } }
  | { state: "settled"; report: RefreshReport; error: null }
  | { state: "settled"; report: null; error: unknown };

/** A refresh is on its way: another is not asked for on top of it. */
export const refreshUnderWay = (s: RefreshStatus): boolean => s.state === "queued" || s.state === "running";

/**
 * One market refresh at a time against a db. A refresh asked while another runs waits for it. Instruments asked to be priced
 * meanwhile are fetched together after it, less those that by then have prices (the refresh in progress priced them).
 */
export class RefreshRunner {
  private tail: Promise<unknown> = Promise.resolve();
  private queued: { ids: Set<string>; done: Promise<RefreshReport | null> } | null = null;
  private inFlight = 0;
  /** Bumped by `runAlone`: what was queued before it is dropped when its turn comes. */
  private generation = 0;
  /** Refreshes asked for whose turn has not come. */
  private waiting = 0;
  private current: RefreshStatus = { state: "idle" };
  private readonly listeners = new Set<() => void>();

  constructor(
    private readonly run: (opts: RefreshOptions) => Promise<RefreshReport>,
    /** Which of these still need prices, asked when their turn comes. */
    private readonly needing: (ids: string[]) => Promise<string[]>,
  ) {}

  /** A refresh is running or waiting. */
  get busy(): boolean {
    return this.inFlight > 0;
  }

  /** The same object until it changes. */
  readonly status = (): RefreshStatus => this.current;

  /** Calls `listener` at every change of `status`; returns how to stop. */
  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  private publish(status: RefreshStatus): void {
    this.current = status;
    for (const listener of [...this.listeners]) listener();
  }

  /** One refresh ended: its outcome stands unless another is waiting for its turn. */
  private settle(outcome: RefreshStatus): void {
    this.publish(this.waiting > 0 ? { state: "queued" } : outcome);
  }

  /** A refresh as asked (Refresh all, a row's Refresh, an edited feed): now, or after the one in progress. */
  refresh(opts: RefreshOptions): Promise<RefreshReport> {
    if (this.current.state !== "running") this.publish(this.busy ? { state: "queued" } : { state: "running", progress: null });
    this.waiting++;
    return this.exclusive(
      async () => {
        this.waiting--;
        this.publish({ state: "running", progress: null });
        let said: string | null = null;
        let at: { done: number; total: number } | undefined;
        let over = false;
        // a word said after the end does not bring a finished refresh back to running
        const publish = () => {
          if (!over) this.publish({ state: "running", progress: said, ...(at ? { at } : {}) });
        };
        const onProgress = (progress: string) => {
          said = progress;
          publish();
          opts.onProgress?.(progress);
        };
        const onStep = (done: number, total: number) => {
          at = { done, total };
          publish();
          opts.onStep?.(done, total);
        };
        try {
          const report = await this.run({ ...opts, onProgress, onStep });
          over = true;
          this.settle({ state: "settled", report, error: null });
          return report;
        } catch (error) {
          over = true;
          this.settle({ state: "settled", report: null, error });
          throw error;
        }
      },
      async () => {
        this.waiting--;
        const error = new RefreshDropped();
        this.settle({ state: "settled", report: null, error });
        throw error;
      },
    );
  }

  /** Prices for these instruments, after any refresh in progress. Null when none of them needs any by then. */
  fetchMissing(ids: readonly string[]): Promise<RefreshReport | null> {
    if (this.queued) {
      for (const id of ids) this.queued.ids.add(id);
      return this.queued.done;
    }
    const batch: { ids: Set<string>; done: Promise<RefreshReport | null> } = { ids: new Set(ids), done: Promise.resolve(null) };
    this.queued = batch;
    batch.done = this.exclusive(
      async () => {
        // ids asked from here on wait for the next turn
        if (this.queued === batch) this.queued = null;
        const need = await this.needing([...batch.ids]);
        return need.length === 0 ? null : this.run({ instrumentIds: need, fx: true });
      },
      async () => null,
    );
    return batch.done;
  }

  /**
   * Runs `fn` once the refresh in progress is over, with every refresh queued behind it dropped; refreshes asked meanwhile
   * wait for `fn`. Start over and Restore go through it, so no late price, split or setting lands on the replaced data.
   */
  runAlone<T>(fn: () => Promise<T>): Promise<T> {
    this.generation++;
    this.queued = null;
    const alone = () => {
      // what the last refresh brought is about the data that goes
      if (this.current.state === "settled") this.publish({ state: "idle" });
      return fn();
    };
    return this.exclusive(alone, alone);
  }

  /** `fn` in its turn; `dropped` instead when `runAlone` was called after it was queued. */
  private exclusive<T>(fn: () => Promise<T>, dropped: () => Promise<T>): Promise<T> {
    this.inFlight++;
    const generation = this.generation;
    const p = this.tail.then(() => (generation === this.generation ? fn() : dropped()));
    this.tail = p.catch(() => undefined);
    return p.finally(() => void this.inFlight--);
  }
}

/** The runner the app uses: `run` is its refresh, and which instruments need prices is `instrumentsNeedingPrices`. */
export function createRefreshRunner(db: Db, run: (opts: RefreshOptions) => Promise<RefreshReport>): RefreshRunner {
  return new RefreshRunner(run, async (ids) => (await instrumentsNeedingPrices(db, ids)).map((n) => n.instrument.id));
}
