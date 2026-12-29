// Instruments by hand: create, edit, delete. Defined here; the Instruments page is wired to them in part 2.

import type { Db } from "@/core/db/drizzle";
import { instrumentAliases, type Instrument } from "@/core/db/schema";
import { releaseDepositPayouts } from "@/core/fixedincome/payouts";
import { refetchAfterEdit } from "@/core/market/autofetch";
import { readManualPrice } from "@/core/market/manual";
import { getMarketSettings, MARKET_SETTINGS_KEY } from "@/core/market/refresh";
import { clearFeedPrices } from "@/core/market/store";
import type { IsoDate } from "@/core/model/dates";
import { D } from "@/core/model/decimal";
import { fieldList, priceText } from "@/core/model/labels";
import * as repo from "@/core/repo";
import { t, type StringKey } from "@/strings";
import { describeInstrument, instrumentRefOf, instrumentsInCreationOrder, need, resolveInstrument, type InstrumentRef } from "../refs";
import { ACCOUNT_WITH_HOLDING_KINDS, defineAction } from "../registry";
import { changedFields } from "./fields";

/** An instrument's fields as an edit's line names them. */
const INSTRUMENT_FIELD: Record<string, StringKey> = {
  kind: "core.fields.instrument.kind",
  name: "core.fields.instrument.name",
  symbol: "core.fields.instrument.symbol",
  isin: "core.fields.instrument.isin",
  exchange: "core.fields.instrument.exchange",
  currency: "core.fields.instrument.currency",
  assetClass: "core.fields.instrument.assetClass",
  subClass: "core.fields.instrument.subClass",
  geography: "core.fields.instrument.geography",
  liquidity: "core.fields.instrument.liquidity",
  identifiers: "core.fields.instrument.identifiers",
  priceSource: "core.fields.instrument.priceSource",
  manualValued: "core.fields.instrument.manualValued",
  notes: "core.fields.instrument.notes",
  fairValue: "core.fields.instrument.fairValue",
};

/** An option grant's fair value per share typed on its form: the grant's price by hand for that day, saved in one step with the grant. */
export type FairValue = { date: IsoDate; price: string; currency: string };
type WithFairValue = { fairValue?: FairValue };

/** Checked before anything is written: a fair value that cannot be saved refuses the whole form. */
function checkFairValue(f: FairValue | undefined): WithFairValue {
  if (!f) return {};
  try {
    const { date, price, currency } = readManualPrice(f);
    return { fairValue: { date, price: price.toFixed(), currency } };
  } catch (e) {
    throw new Error(t("core.errors.fairValue", { reason: e instanceof Error ? e.message : String(e) }));
  }
}

const pricesOf = (p: WithFairValue): repo.OwnPrice[] => (p.fairValue ? [readManualPrice(p.fairValue)] : []);
const fairValueText = (f: FairValue) => ({ price: priceText(D(f.price), f.currency), date: f.date });

/** The instrument a decision made, if it made one: on its own or with its account. */
export function instrumentMadeBy(d: { kind: string; payload: unknown }): repo.InstrumentInput | null {
  if (d.kind === "instrument.create") return d.payload as repo.InstrumentInput;
  return ACCOUNT_WITH_HOLDING_KINDS.has(d.kind) ? (d.payload as { instrument: repo.InstrumentInput }).instrument : null;
}

export const instrumentCreate = defineAction({
  kind: "instrument.create",
  prepare: async (_db, { fairValue, ...input }: repo.InstrumentInput & WithFairValue): Promise<repo.InstrumentInput & WithFairValue> => ({ ...input, ...checkFairValue(fairValue) }),
  async apply(db, { fairValue, ...p }: repo.InstrumentInput & WithFairValue, ctx): Promise<Instrument> {
    const prices = pricesOf({ fairValue });
    // on a replay an import may have made it already, by its ISIN or symbol (a statement read before this decision replays): the
    // nth replayed creation of an instrument takes the nth alike in creation order and gets the user's fields, as when the import
    // found the user's instrument, so holdings do not split over two. Two made alike on purpose stay two.
    if (ctx.replay) {
      const isin = isinOf(p);
      const aliased = isin ? new Set((await db.select().from(instrumentAliases)).filter((a) => a.rawIdentifier.trim().toUpperCase() === isin).map((a) => a.instrumentId)) : new Set<string>();
      const alike = (await instrumentsInCreationOrder(db)).filter((i) => sameInstrument(i, p) || aliased.has(i.id));
      const before = instrumentsMade(await repo.listDecisions(db), p);
      const existing = alike[before];
      if (existing) {
        const after = await repo.updateInstrumentWith(db, existing.id, adoptedFields(p, existing), prices);
        // the ISIN the import holds is the later evidence: the user's other one is kept as an alias, so it still finds it
        if (isin && existing.isin && isinOf(existing) !== isin) await repo.saveAlias(db, "hand", isin, existing.id);
        if (refetchAfterEdit(existing, after)) await forgetFeedPrices(db, after.id);
        return after;
      }
    }
    return (await repo.createInstrumentWith(db, p, { prices })).instrument;
  },
  describe: (p) => {
    const instrument = describeInstrument({ isin: p.isin ?? null, kind: p.kind, symbol: p.symbol ?? null, name: p.name });
    return p.fairValue ? t("core.decisions.instrumentCreateFairValue", { instrument, ...fairValueText(p.fairValue) }) : t("core.decisions.instrumentCreate", { instrument });
  },
});

// spacing, case and punctuation aside, as accounts are matched
const spelling = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
type Identity = Pick<repo.InstrumentInput, "isin" | "kind" | "symbol" | "name">;
const isinOf = (i: Identity): string | null => i.isin?.trim().toUpperCase() || null;
/**
 * One security, in resolve.ts's order: both with an ISIN, the same ISIN; otherwise (one or neither has one) the same kind and the
 * same symbol, or name when there is no symbol, spelling aside.
 */
const sameInstrument = (a: Identity, b: Identity): boolean => {
  const [x, y] = [isinOf(a), isinOf(b)];
  if (x && y) return x === y;
  return a.kind === b.kind && spelling(a.symbol?.trim() || a.name) === spelling(b.symbol?.trim() || b.name);
};

/**
 * How many instruments alike the decisions, in their order, have made and left there: on their own or with their account,
 * less those deleted since, each as it has been edited by now. A delete that was refused on this replay counts too: an import had
 * put rows on the instrument first, and the user had it gone before they made the next.
 */
function instrumentsMade(decisions: readonly { kind: string; status: string; payload: unknown }[], like: Identity): number {
  const there: Identity[] = [];
  for (const d of decisions) {
    if (d.status !== "applied" && !(d.status === "failed" && d.kind === "instrument.delete")) continue;
    const made = instrumentMadeBy(d);
    if (made) there.push(made);
    if (d.kind !== "instrument.delete" && d.kind !== "instrument.update") continue;
    const { instrument, patch } = d.payload as { instrument: InstrumentRef; patch?: Partial<repo.InstrumentInput> };
    // one the import made is not among them
    const at = there.findIndex((i) => sameInstrument(i, instrument));
    if (at >= 0) there.splice(at, 1, ...(d.kind === "instrument.update" ? [{ ...there[at]!, ...patch }] : []));
  }
  return there.filter((i) => sameInstrument(i, like)).length;
}

/** The user's fields over the import's: what they set wins, what they left empty keeps the import's, identifiers merge; an ISIN the import holds stays. */
function adoptedFields(p: repo.InstrumentInput, existing: Instrument): Partial<repo.InstrumentInput> {
  const patch: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(p)) if (v !== null && v !== undefined && k !== "identifiers" && !(k === "isin" && existing.isin)) patch[k] = v;
  patch.identifiers = { ...((existing.identifiers as Record<string, unknown> | null) ?? {}), ...((p.identifiers as Record<string, unknown> | null) ?? {}) };
  return patch as Partial<repo.InstrumentInput>;
}

type InstrumentUpdate = { instrument: InstrumentRef; patch: Partial<repo.InstrumentInput> } & WithFairValue;

export const instrumentUpdate = defineAction({
  kind: "instrument.update",
  async prepare(db, input: { id: string; patch: Partial<repo.InstrumentInput> } & WithFairValue): Promise<InstrumentUpdate> {
    const current = await repo.getInstrument(db, input.id);
    if (!current) throw new Error(t("core.errors.notFound.instrument"));
    return { instrument: await instrumentRefOf(db, input.id), patch: changedFields(current, input.patch), ...checkFairValue(input.fairValue) };
  },
  async apply(db, p: InstrumentUpdate) {
    const before = need(await resolveInstrument(db, p.instrument));
    // its feed changes: the old feed's prices go (those entered by hand stay) and its fetch memos with them, so the next fetch
    // takes the whole history from the new feed.
    // On a click the page also re-fetches it at once; on a replay the fetch after the import does (no feed price is "needs prices")
    if (refetchAfterEdit(before, { ...before, ...p.patch } as Instrument)) await forgetFeedPrices(db, before.id);
    return repo.updateInstrumentWith(db, before.id, p.patch, pricesOf(p));
  },
  describe: (p) => {
    const instrument = describeInstrument(p.instrument);
    const changed = Object.keys(p.patch);
    if (p.fairValue) return t("core.decisions.instrumentUpdateFairValue", { instrument, fields: fieldList([...changed, "fairValue"], INSTRUMENT_FIELD), ...fairValueText(p.fairValue) });
    return changed.length ? t("core.decisions.instrumentUpdate", { instrument, fields: fieldList(changed, INSTRUMENT_FIELD) }) : t("core.decisions.instrumentUpdateNothing", { instrument });
  },
});

export const instrumentDelete = defineAction({
  kind: "instrument.delete",
  // the bank credits typed as its interest are ledger rows
  ledger: true,
  prepare: async (db, input: { id: string }): Promise<{ instrument: InstrumentRef }> => ({ instrument: await instrumentRefOf(db, input.id) }),
  apply: async (db, p: { instrument: InstrumentRef }) => {
    const id = need(await resolveInstrument(db, p.instrument)).id;
    // a deposit's interest found in the bank goes back to plain credits: those rows are the bank's
    await releaseDepositPayouts(db, id);
    await repo.deleteInstrument(db, id);
  },
  describe: (p) => t("core.decisions.instrumentDelete", { instrument: describeInstrument(p.instrument) }),
});

/** Clears an instrument's feed prices and what the refresh remembers of fetching them. */
async function forgetFeedPrices(db: Db, instrumentId: string): Promise<void> {
  await clearFeedPrices(db, instrumentId);
  const settings = await getMarketSettings(db);
  const drop = (m: Record<string, string> | undefined) => (m ? Object.fromEntries(Object.entries(m).filter(([k]) => k !== instrumentId)) : m);
  await repo.setSetting(db, MARKET_SETTINGS_KEY, { ...settings, backfilled: drop(settings.backfilled), eventsFrom: drop(settings.eventsFrom), incompleteHistory: drop(settings.incompleteHistory) });
}
