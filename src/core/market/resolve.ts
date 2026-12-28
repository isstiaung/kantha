// Which sources can price an instrument, in the order the refresh should try them.

import type { Instrument } from "@/core/db/schema";
import type { Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import { createAmfiSource } from "./sources/amfi";
import { createGoldSource } from "./sources/gold";
import { mfapiSource } from "./sources/mfapi";
import { yahooSource } from "./sources/yahoo";
import { MANUAL_SOURCE, type PriceSource } from "./types";

export interface SourceDeps {
  /** USD→INR on or before a date; the gold derivation needs it. Return null before FX is loaded. */
  usdInr: (date: IsoDate) => Dec | null;
}

/** The registry, most specific first: a gold hallmark beats a ticker, a scheme code beats an ISIN. */
export const PRICE_SOURCES: readonly ((deps: SourceDeps) => PriceSource)[] = [(deps) => createGoldSource({ usdInr: deps.usdInr }), () => mfapiSource, () => createAmfiSource(), () => yahooSource];

export const createDefaultSources = (deps: SourceDeps): PriceSource[] => PRICE_SOURCES.map((source) => source(deps));

/**
 * Candidates for an instrument. `instruments.price_source` pins one source id (or "manual" for
 * none); otherwise every source whose `supports()` says yes, in registry order.
 */
export function resolveSources(instr: Instrument, sources: readonly PriceSource[]): PriceSource[] {
  const pinned = instr.priceSource?.trim();
  if (pinned) {
    if (pinned === MANUAL_SOURCE) return [];
    const s = sources.find((x) => x.id === pinned);
    return s ? [s] : [];
  }
  return sources.filter((s) => s.supports(instr));
}

/** Source ids an instrument would use, for display. Gold shows up even before FX is loaded. */
export function sourceIdsFor(instr: Instrument): string[] {
  return resolveSources(instr, createDefaultSources({ usdInr: () => null })).map((s) => s.id);
}
