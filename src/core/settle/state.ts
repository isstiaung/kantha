// What the user decided about open items, and what the app has seen of them. Kept in settings as JSON: an accepted
// item with its reason and the amount it had, and a registry of every item seen with the day it was first and last seen
// and the day it settled (stopped being produced), so a settled item can be shown for a while.

import type { Db } from "@/core/db/drizzle";
import { D, type Dec } from "@/core/model/decimal";
import { addDays, type IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import type { OpenItem, OpenItemKind } from "./types";
import { t } from "@/strings";

export const ACCEPTED_KEY = "settle.accepted";
export const REGISTRY_KEY = "settle.registry";
/** How long a settled item stays listed. */
export const SETTLED_SHOWN_DAYS = 30;
/** An accepted item reopens when its amount moves by more than this (in its own currency). */
export const REOPEN_TOLERANCE = D(1);

export interface Acceptance {
  reason: string;
  /** The item's amount at stake when it was accepted, or null when it had none. */
  amount: string | null;
  currency: string | null;
  acceptedAt: IsoDate;
  title: string;
  kind: OpenItemKind;
  /** What the item rested on when it was accepted (OpenItem.basis). */
  basis?: string;
}

export interface RegistryEntry {
  title: string;
  kind: OpenItemKind;
  amount: string | null;
  currency: string | null;
  firstSeen: IsoDate;
  lastSeen: IsoDate;
  /** The first day it was no longer produced; cleared if it comes back. */
  settledAt?: IsoDate;
}

export async function loadAccepted(db: Db): Promise<Record<string, Acceptance>> {
  const raw = await repo.getSetting<Record<string, Acceptance>>(db, ACCEPTED_KEY);
  return raw && typeof raw === "object" ? raw : {};
}

export async function loadRegistry(db: Db): Promise<Record<string, RegistryEntry>> {
  const raw = await repo.getSetting<Record<string, RegistryEntry>>(db, REGISTRY_KEY);
  return raw && typeof raw === "object" ? raw : {};
}

/** The money an item had when the user accepted it, in its own currency. */
export type AcceptedAmount = { amount: string; currency: string };

/** What a difference in units rests on, as an item says it (`OpenItem.basis`). */
export const unitsBasis = (off: Dec): string => `units|${off.toFixed()}`;

/** The units an acceptance is kept with, where the item rests on units off: the money beside them is only what they are priced at. */
export const unitsToKeep = (item: OpenItem): string | null => (item.basis?.startsWith("units|") ? item.basis : null);

/** The amount an acceptance is kept with: measured money only. A value resting on something unconfirmed moves with the market. */
export function amountToKeep(item: OpenItem): AcceptedAmount | null {
  const s = item.atStake;
  return unitsToKeep(item) === null && s && s.measure !== "unverified" ? { amount: s.amount.toFixed(), currency: s.currency } : null;
}

/**
 * Accept an item the user cannot settle, with their reason. Nothing is posted to the ledger. `at`: the amount the user
 * accepted, `units`: the units off (`unitsToKeep`). When the item's is another, by more than ₹1 for money (a replay over other data), the acceptance is kept as it was made, at
 * that amount, so the item stays open and says it was accepted before.
 */
export async function acceptItem(db: Db, item: OpenItem, reason: string, on: IsoDate, at?: AcceptedAmount, units?: string): Promise<void> {
  const why = reason.trim();
  if (!why) throw new Error(t("reconcile.items.errors.noReason"));
  const asItWas = { reason: why, acceptedAt: on, title: item.title, kind: item.kind };
  // units off are judged by the units alone: a decision made before they were kept has only their price that day, which says nothing
  const was: Acceptance | null = unitsToKeep(item) !== null ? (units !== undefined ? { ...asItWas, amount: null, currency: null, basis: units } : null) : at !== undefined ? { ...asItWas, ...at } : null;
  const accepted = await loadAccepted(db);
  accepted[item.id] = was && movedSinceAccepted(was, item)
    ? was
    : {
        ...asItWas,
        amount: item.atStake ? item.atStake.amount.toFixed() : null,
        currency: item.atStake?.currency ?? null,
        ...(item.basis !== undefined ? { basis: item.basis } : {}),
      };
  await repo.setSetting(db, ACCEPTED_KEY, accepted);
}

/** Put an accepted item back among the open ones. */
export async function reopenItem(db: Db, id: string): Promise<void> {
  const accepted = await loadAccepted(db);
  if (!(id in accepted)) return;
  delete accepted[id];
  await repo.setSetting(db, ACCEPTED_KEY, accepted);
}

/**
 * Whether an item has moved since it was accepted. An item that says what it rests on (`basis`: the units held, the
 * terms assumed, the last day covered, the rows unchecked, how many and how much) has moved when that changed, not when the
 * market moved its value or the days went by. Anything else (money off a statement) has moved when its amount changed by
 * more than ₹1, or it gained or lost one; so has an item accepted before its kind recorded a basis, as it was judged then.
 */
export function movedSinceAccepted(a: Acceptance, item: OpenItem): boolean {
  if (a.basis !== undefined) return a.basis !== item.basis;
  const now = item.atStake;
  if (a.amount === null || now === null) return (a.amount === null) !== (now === null);
  if (a.currency !== now.currency) return true;
  return now.amount.minus(D(a.amount)).abs().gt(REOPEN_TOLERANCE);
}

export interface SettledItem {
  id: string;
  title: string;
  kind: OpenItemKind;
  amount: Dec | null;
  currency: string | null;
  settledAt: IsoDate;
  firstSeen: IsoDate;
}

/**
 * Record what is produced today: new items are first seen, items still produced are seen again (and un-settled if they
 * had gone), and items no longer produced are settled today. An accepted item that is no longer produced has settled
 * too: its acceptance is dropped. Returns the items settled within SETTLED_SHOWN_DAYS, newest first. Writes only when
 * something changed. Called for today's list only: a past date's list is a view (`readSettled`).
 *
 * `withdrawn`: an item that is gone though nothing settled it (a source nothing points to any more). It is forgotten, not
 * listed as settled, and an acceptance of it is left as it is, for when the item comes back.
 */
export async function recordSeen(db: Db, produced: readonly OpenItem[], on: IsoDate, withdrawn: (id: string) => boolean = () => false): Promise<SettledItem[]> {
  const registry = await loadRegistry(db);
  const before = JSON.stringify(registry);
  const ids = new Set(produced.map((i) => i.id));
  for (const item of produced) {
    const e = registry[item.id];
    const amount = item.atStake ? item.atStake.amount.toFixed() : null;
    const currency = item.atStake?.currency ?? null;
    if (!e) registry[item.id] = { title: item.title, kind: item.kind, amount, currency, firstSeen: on, lastSeen: on };
    else {
      e.title = item.title;
      e.kind = item.kind;
      e.amount = amount;
      e.currency = currency;
      if (e.lastSeen < on) e.lastSeen = on;
      delete e.settledAt;
    }
  }
  const cutoff = addDays(on, -SETTLED_SHOWN_DAYS);
  for (const [id, e] of Object.entries(registry)) {
    if (ids.has(id)) continue;
    if (withdrawn(id)) delete registry[id];
    else if (!e.settledAt) e.settledAt = on;
    // long settled: forgotten, so the registry does not grow without end
    else if (e.settledAt < addDays(cutoff, -SETTLED_SHOWN_DAYS)) delete registry[id];
  }
  const accepted = await loadAccepted(db);
  // an acceptance replayed from a setup before its item was ever read is registered now, settled today, so it gets the same
  // SETTLED_SHOWN_DAYS before it is dropped
  for (const [id, a] of Object.entries(accepted)) {
    if (ids.has(id) || registry[id] || withdrawn(id)) continue;
    registry[id] = { title: a.title, kind: a.kind, amount: a.amount, currency: a.currency, firstSeen: on, lastSeen: on, settledAt: on };
  }
  if (JSON.stringify(registry) !== before) await repo.setSetting(db, REGISTRY_KEY, registry);
  // an acceptance outlives a read that does not produce its item (a statement deleted and imported again, a page read mid-import):
  // it goes only once the item has stayed settled for SETTLED_SHOWN_DAYS
  const stale = Object.keys(accepted).filter((id) => {
    if (ids.has(id) || withdrawn(id)) return false;
    const settledAt = registry[id]?.settledAt;
    return settledAt === undefined || settledAt <= cutoff;
  });
  if (stale.length > 0) {
    // read again just before writing: this runs while a page is read, and an Accept made meanwhile must not be written over
    const latest = await loadAccepted(db);
    for (const id of stale) if (JSON.stringify(latest[id]) === JSON.stringify(accepted[id])) delete latest[id];
    await repo.setSetting(db, ACCEPTED_KEY, latest);
  }
  return settledWithin(registry, on);
}

/** What had settled in the SETTLED_SHOWN_DAYS up to `on`, from the registry as it stands: a read, for a past date. */
export async function readSettled(db: Db, on: IsoDate): Promise<SettledItem[]> {
  return settledWithin(await loadRegistry(db), on);
}

function settledWithin(registry: Record<string, RegistryEntry>, on: IsoDate): SettledItem[] {
  const cutoff = addDays(on, -SETTLED_SHOWN_DAYS);
  return Object.entries(registry)
    .filter(([, e]) => e.settledAt !== undefined && e.settledAt >= cutoff && e.settledAt <= on)
    .map(([id, e]) => ({ id, title: e.title, kind: e.kind, amount: e.amount === null ? null : D(e.amount), currency: e.currency, settledAt: e.settledAt!, firstSeen: e.firstSeen }))
    .sort((a, b) => b.settledAt.localeCompare(a.settledAt) || a.title.localeCompare(b.title));
}
