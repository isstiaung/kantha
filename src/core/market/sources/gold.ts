// Gold in INR per gram at the Indian rate. Where IBJA has published the day's rate (its site carries the last 30 days;
// every refresh stores them, so exact history builds up), that rate is the price: the closing rate at the instrument's
// purity. Before that, the price is COMEX front-month gold (GC=F, USD per troy ounce) at USD/INR, plus India's import duty
// in force that day (basic customs duty with its cess): what the IBJA rate tracks, within the domestic premium or discount
// of the day. A manual price for the day always overrides both. GST is not in it: IBJA rates exclude it, and a holding is
// valued at what it is worth, not what buying it again would cost.

import type { Instrument } from "@/core/db/schema";
import { D, type Dec } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import type { HttpGet } from "../http";
import type { DailyPoint, FetchResult, PriceSource } from "../types";
import { fetchYahooDaily } from "./yahoo";
import { fetchIbjaRates, type IbjaDay, type IbjaPurity } from "./ibja";

export const GOLD_SOURCE_ID = "gold:india";

/** India's effective import duty on gold (basic customs duty with AIDC / surcharge), from each date on. */
export const INDIA_GOLD_IMPORT_DUTY: readonly (readonly [IsoDate, string])[] = [
  ["2000-01-01", "0.01"], // a specific duty of about ₹300 per 10 g
  ["2012-01-17", "0.02"],
  ["2012-03-17", "0.04"],
  ["2013-01-21", "0.06"],
  ["2013-06-05", "0.08"],
  ["2013-08-13", "0.10"],
  ["2019-07-05", "0.125"],
  ["2021-02-02", "0.1075"],
  ["2022-06-30", "0.15"],
  ["2024-07-23", "0.06"],
  ["2026-05-13", "0.15"],
];

export function indiaGoldImportDuty(date: IsoDate): Dec {
  let rate = "0";
  for (const [from, r] of INDIA_GOLD_IMPORT_DUTY) if (date >= from) rate = r;
  return D(rate);
}

/** The IBJA purity column for a fineness: 0.999 → 999, 0.916 → 916, 0.750 → 750 (995 and 585 as printed). */
export function ibjaPurityOf(purity: Dec): IbjaPurity | null {
  const s = purity.toFixed(3);
  return s === "0.999" ? "999" : s === "0.995" ? "995" : s === "0.916" ? "916" : s === "0.750" ? "750" : s === "0.585" ? "585" : null;
}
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
  /** IBJA's published rates by date; defaults to its site. Injected for tests. */
  fetchIbja?: (http: HttpGet, today: IsoDate) => Promise<Map<IsoDate, IbjaDay>>;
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
  // IBJA's rates are the same for every gold instrument in a run: read its site once (a failure leaves the estimate)
  const fetchIbja = deps.fetchIbja ?? fetchIbjaRates;
  let ibja: Promise<Map<IsoDate, IbjaDay>> | null = null;
  const ibjaRates = (http: HttpGet, today: IsoDate) => (ibja ??= fetchIbja(http, today).catch(() => new Map<IsoDate, IbjaDay>()));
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
        // the Indian rate: the international price landed with the import duty of the day
        points.push({ date: p.date, price: derivedGoldInrPerGram(p.price, rate, purity).times(D(1).plus(indiaGoldImportDuty(p.date))).toDecimalPlaces(2), currency: "INR" });
      }
      // IBJA's own rate wherever it is published: exact, and it replaces the estimate for that day
      const column = ibjaPurityOf(purity);
      if (column) {
        const byDate = new Map(points.map((p) => [p.date, p]));
        for (const [date, day] of await ibjaRates(http, to)) {
          const price = day[column as IbjaPurity];
          if (!price || date < from || date > to) continue;
          byDate.set(date, { date, price: price.toDecimalPlaces(2), currency: "INR" });
        }
        points.splice(0, points.length, ...[...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)));
      }
      if (points.length === 0 && missingFx > 0) throw new Error("No USD/INR rate stored yet; refresh FX first");
      return { points };
    },
  };
}
