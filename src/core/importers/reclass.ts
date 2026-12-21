// Gives holdings the class their names say: when a fund's official name is learned, and once for a ledger from before.

import type { Db } from "@/core/db/drizzle";
import type { Instrument } from "@/core/db/schema";
import { fundClassFromNames, npsClass } from "@/core/market/fundClass";
import * as repo from "@/core/repo";

/** Whether the owner chose this instrument's class: made it by hand, or changed its class; that is never overridden. */
async function classSetByHand(db: Db, i: Instrument): Promise<boolean> {
  const same = (ref: { isin?: unknown; symbol?: unknown; name?: unknown } | null | undefined): boolean => {
    if (!ref) return false;
    if (i.isin && typeof ref.isin === "string") return ref.isin.trim().toUpperCase() === i.isin.trim().toUpperCase();
    return i.symbol !== null && typeof ref.symbol === "string" ? ref.symbol === i.symbol : ref.name === i.name;
  };
  return (await repo.listDecisions(db)).some((d) => {
    const p = d.payload as { isin?: unknown; symbol?: unknown; name?: unknown; instrument?: { isin?: unknown; symbol?: unknown; name?: unknown }; patch?: { assetClass?: unknown } } | null;
    if (d.kind === "instrument.create") return same(p);
    return d.kind === "instrument.update" && p?.patch?.assetClass !== undefined && same(p.instrument);
  });
}

/** Sets the class of a fund the app took for equity, or of a pension scheme, by its names; returns the instrument as it is now. */
export async function reclass(db: Db, i: Instrument): Promise<Instrument> {
  const want =
    i.kind === "nps_scheme"
      ? npsClass(i.symbol)
      : (i.kind === "mf" || i.kind === "etf") && i.assetClass === "equity"
        ? fundClassFromNames([i.symbol, i.name, i.identifiers["amfi_name"]])
        : null;
  if (!want || (want.assetClass === i.assetClass && i.subClass !== null) || (await classSetByHand(db, i))) return i;
  return repo.updateInstrument(db, i.id, { ...want, subClass: i.subClass ?? want.subClass });
}

export async function reclassAll(db: Db): Promise<void> {
  for (const i of await repo.listInstruments(db)) await reclass(db, i);
}
