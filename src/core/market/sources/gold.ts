// Gold in INR per gram, derived from COMEX front-month futures (GC=F, USD per troy ounce) and USD/INR.
// IBJA publishes the official Indian rate, but only as a web page/PDF with no stable download, so
// this derivation is the automatic source; a manual price for the day always overrides it.
// Indian retail quotes differ from this by import duty, GST and dealer spread, so treat it as a
// mark-to-market estimate, not a sale price.

import type { Instrument } from "@/core/db/schema";
import { D, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import type { HttpGet } from "../http";
import type { DailyPoint, FetchResult, PriceSource } from "../types";
import { fetchYahooDaily } from "./yahoo";

export const GOLD_SOURCE_ID = "derived:gcf";
export const GCF_SYMBOL = "GC=F";
export const TROY_OUNCE_GRAMS = D("31.1034768");

/** Fineness by hallmark; `identifiers.gold` holds the key. SGB units are 999 fine, so they use "24k". */
export const GOLD_PURITY: Record<string, Dec> = {
  "24k": D("0.999"),
  "22k": D("0.916"),
  "18k": D("0.750"),
};

export function goldPurityFor(instr: Instrument): Dec | null {
  const key = instr.identifiers["gold"]?.trim().toLowerCase();
  if (key) return GOLD_PURITY[key] ?? null;
  if (instr.kind === "sgb") return GOLD_PURITY["24k"]!; // a sovereign gold bond unit is one gram of 999 gold
  // physical gold is held in grams of a purity; 24 carat unless the instrument says otherwise
  return instr.kind === "gold_physical" && !instr.manualValued ? GOLD_PURITY["24k"]! : null;
}

/** USD/oz × USD→INR ÷ grams per troy ounce × fineness, rounded to the paisa. */
export function derivedGoldInrPerGram(gcfUsdPerOunce: Dec, usdInr: Dec, purity: Dec): Dec {
  return gcfUsdPerOunce.times(usdInr).div(TROY_OUNCE_GRAMS).times(purity).toDecimalPlaces(2);
}

export interface GoldSourceDeps {
  /** USD→INR on or before `date` (carried forward), or null when FX has not been fetched yet. */
  usdInr: (date: IsoDate) => Dec | null;
  /** GC=F daily closes; defaults to Yahoo. Injected so tests and the orchestrator can memoise it. */
  fetchGcf?: (from: IsoDate, to: IsoDate, http: HttpGet) => Promise<DailyPoint[]>;
}

export function createGoldSource(deps: GoldSourceDeps): PriceSource {
  // Every gold instrument in a run asks for the same GC=F window; download it once.
  const cache = new Map<string, Promise<DailyPoint[]>>();
  const fetchGcf = deps.fetchGcf ?? (async (from, to, http) => (await fetchYahooDaily(GCF_SYMBOL, from, to, http)).points);
  const gcf = (from: IsoDate, to: IsoDate, http: HttpGet): Promise<DailyPoint[]> => {
    const key = `${from}|${to}`;
    let p = cache.get(key);
    if (!p) {
      p = fetchGcf(from, to, http);
      cache.set(key, p);
    }
    return p;
  };
  return {
    id: GOLD_SOURCE_ID,
    supports: (instr) => goldPurityFor(instr) !== null,
    async fetchDaily(instr, from, to, http): Promise<FetchResult> {
      const purity = goldPurityFor(instr);
      if (!purity) throw new Error(`${instr.name}: identifiers.gold must be "24k" or "22k"`);
      const ounces = await gcf(from, to, http);
      const points: DailyPoint[] = [];
      let missingFx = 0;
      for (const p of ounces) {
        if (p.currency !== "USD") throw new Error(`GC=F quoted in ${p.currency}, expected USD`);
        const rate = deps.usdInr(p.date);
        if (!rate) {
          missingFx++;
          continue;
        }
        points.push({ date: p.date, price: derivedGoldInrPerGram(p.price, rate, purity), currency: "INR" });
      }
      if (points.length === 0 && missingFx > 0) throw new Error("No USD/INR rate stored yet; refresh FX first");
      return { points };
    },
  };
}
