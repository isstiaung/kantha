// Instruments by hand: create, edit, delete. Defined here; the Instruments page is wired to them in part 2.

import type { Db } from "@/core/db/drizzle";
import type { Instrument } from "@/core/db/schema";
import { refetchAfterEdit } from "@/core/market/autofetch";
import { getMarketSettings, MARKET_SETTINGS_KEY } from "@/core/market/refresh";
import { clearFeedPrices } from "@/core/market/store";
import * as repo from "@/core/repo";
import { describeInstrument, instrumentRefOf, need, resolveInstrument, type InstrumentRef } from "../refs";
import { defineAction } from "../registry";
import { changedFields } from "./fields";

export const instrumentCreate = defineAction({
  kind: "instrument.create",
  apply: (db, p: repo.InstrumentInput): Promise<Instrument> => repo.createInstrument(db, p),
  describe: (p) => `Create instrument ${describeInstrument({ isin: p.isin ?? null, kind: p.kind, symbol: p.symbol ?? null, name: p.name })}`,
});

type InstrumentUpdate = { instrument: InstrumentRef; patch: Partial<repo.InstrumentInput> };

export const instrumentUpdate = defineAction({
  kind: "instrument.update",
  async prepare(db, input: { id: string; patch: Partial<repo.InstrumentInput> }): Promise<InstrumentUpdate> {
    const current = await repo.getInstrument(db, input.id);
    if (!current) throw new Error("Instrument not found");
    return { instrument: await instrumentRefOf(db, input.id), patch: changedFields(current, input.patch) };
  },
  async apply(db, p: InstrumentUpdate) {
    const before = need(await resolveInstrument(db, p.instrument));
    const after = await repo.updateInstrument(db, before.id, p.patch);
    // its feed changed: the old feed's prices go (those entered by hand stay) and its fetch memos with them, so the next fetch
    // takes the whole history from the new feed. On a click the page also re-fetches it at once; on a replay the fetch
    // after the import does (no feed price is "needs prices")
    if (refetchAfterEdit(before, after)) await forgetFeedPrices(db, after.id);
    return after;
  },
  describe: (p) => `Edit instrument ${describeInstrument(p.instrument)}${Object.keys(p.patch).length ? `: ${Object.keys(p.patch).join(", ")}` : ""}`,
});

export const instrumentDelete = defineAction({
  kind: "instrument.delete",
  prepare: async (db, input: { id: string }): Promise<{ instrument: InstrumentRef }> => ({ instrument: await instrumentRefOf(db, input.id) }),
  apply: async (db, p: { instrument: InstrumentRef }) => repo.deleteInstrument(db, need(await resolveInstrument(db, p.instrument)).id),
  describe: (p) => `Delete instrument ${describeInstrument(p.instrument)}`,
});

/** Clears an instrument's feed prices and what the refresh remembers of fetching them. */
async function forgetFeedPrices(db: Db, instrumentId: string): Promise<void> {
  await clearFeedPrices(db, instrumentId);
  const settings = await getMarketSettings(db);
  const drop = (m: Record<string, string> | undefined) => (m ? Object.fromEntries(Object.entries(m).filter(([k]) => k !== instrumentId)) : m);
  await repo.setSetting(db, MARKET_SETTINGS_KEY, { ...settings, backfilled: drop(settings.backfilled), eventsFrom: drop(settings.eventsFrom), incompleteHistory: drop(settings.incompleteHistory) });
}
