// Prices fetch themselves: an instrument that comes into being (an import, + Instrument, a side pocket), that now needs
// earlier history than it has, or whose feed changes is fetched in the background, so no "Refresh all" step is needed for it
// to be valued. Refreshes against one db run one at a time (RefreshRunner).

import type { Db } from "@/core/db/drizzle";
import type { Instrument } from "@/core/db/schema";
import * as repo from "@/core/repo";
import { getMarketSettings, needsEarlierHistory, wantedHistoryStart, type RefreshOptions, type RefreshReport } from "./refresh";
import { sourceIdsFor } from "./resolve";
import { yahooSymbolFor } from "./sources/yahoo";
import { earliestFeedPriceDate } from "./store";
import { ACCRUAL_SOURCE } from "./types";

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
 * they now need, by the same test the refresh uses to backfill (`needsEarlierHistory`).
 */
export async function instrumentsNeedingPrices(db: Db, ids: readonly string[]): Promise<PricesNeeded[]> {
  const asked = new Set(ids);
  const backfilled = (await getMarketSettings(db)).backfilled ?? {};
  const out: PricesNeeded[] = [];
  for (const i of await repo.listInstruments(db)) {
    if (!asked.has(i.id) || !pricedByFeed(i)) continue;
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

/** What decides where an instrument's prices come from; a gold purity is not part of it. */
function feedKey(i: Instrument): string {
  const id = (k: string) => i.identifiers[k]?.trim() || null;
  return JSON.stringify([i.manualValued, sourceIdsFor(i), yahooSymbolFor(i), id("amfi"), i.kind === "mf" ? i.isin?.trim() || null : null]);
}

/** After an edit, whether the instrument's history is fetched again in full: its feed changed and it still has one. */
export function refetchAfterEdit(before: Instrument, after: Instrument): boolean {
  return pricedByFeed(after) && feedKey(before) !== feedKey(after);
}

/** A refresh that was queued when the data was replaced (Start over, Restore): it never ran. */
export class RefreshDropped extends Error {
  constructor() {
    super("The refresh was not run: the data was replaced while it waited.");
    this.name = "RefreshDropped";
  }
}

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

  constructor(
    private readonly run: (opts: RefreshOptions) => Promise<RefreshReport>,
    /** Which of these still need prices, asked when their turn comes. */
    private readonly needing: (ids: string[]) => Promise<string[]>,
  ) {}

  /** A refresh is running or waiting. */
  get busy(): boolean {
    return this.inFlight > 0;
  }

  /** A refresh as asked (Refresh all, a row's Refresh, an edited feed): now, or after the one in progress. */
  refresh(opts: RefreshOptions): Promise<RefreshReport> {
    return this.exclusive(
      () => this.run(opts),
      () => Promise.reject(new RefreshDropped()),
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
    return this.exclusive(fn, fn);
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
