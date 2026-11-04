// Gold in INR per gram at the Indian rate. Where IBJA has published the day's rate (its site carries the last 30 days;
// every refresh stores all of them, so exact history builds up and a day estimated while IBJA was unreachable is corrected by
// the next refresh that reads it), that rate is the price: the closing rate at the instrument's purity. Before that, the price is COMEX front-month gold (GC=F, USD per troy ounce) at USD/INR, plus India's import duty
// in force that day (basic customs duty with its cess): what the IBJA rate tracks, within the domestic premium or discount
// of the day. A manual price for the day always overrides both. GST is not in it: IBJA rates exclude it, and a holding is
// valued at what it is worth, not what buying it again would cost.

import type { Instrument } from "@/core/db/schema";
import { D, type Dec } from "@/core/model/decimal";
import { addDays, type IsoDate } from "@/core/model/dates";
import type { HttpGet } from "../http";
import type { DailyPoint, FetchResult, PriceSource } from "../types";
import { fetchYahooDaily } from "./yahoo";
import { fetchIbjaRates, type IbjaPurity, type IbjaRates } from "./ibja";

export const GOLD_SOURCE_ID = "gold:india";

/**
 * India's effective import duty on gold (basic customs duty with AIDC / surcharge), from each date on: the duty the day's closing
 * price carried. A change in a Budget speech (late morning) is in that afternoon's domestic prices, so it counts from the speech
 * day, not from the next day the notification takes legal effect: on 1 Feb 2021 MCX gold closed 1.3% down while COMEX rose, and
 * on 23 Jul 2024 it fell 6%. A change notified outside a Budget counts from the first day the market traded on it (the July 2022
 * rise was notified on 30 June and priced on 1 July).
 */
export const INDIA_GOLD_IMPORT_DUTY: readonly (readonly [IsoDate, string])[] = [
  ["2000-01-01", "0.01"], // a specific duty of about ₹300 per 10 g
  ["2012-01-17", "0.02"],
  ["2012-03-16", "0.04"], // Budget 16 Mar 2012
  ["2013-01-21", "0.06"],
  ["2013-06-05", "0.08"],
  ["2013-08-13", "0.10"],
  ["2019-07-05", "0.125"], // Budget 5 Jul 2019
  ["2021-02-01", "0.1075"], // Budget 1 Feb 2021
  ["2022-07-01", "0.15"], // notified 30 Jun 2022, in force and priced from 1 Jul
  ["2024-07-23", "0.06"], // Budget 23 Jul 2024
  ["2026-05-13", "0.15"], // notified 12 May 2026, in force from 13 May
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

/** A physical gold holding whose instrument does not say its purity: it is valued as 24 carat, and the app says so. */
export function goldPurityAssumed(instr: Instrument): boolean {
  return instr.kind === "gold_physical" && !instr.manualValued && !instr.identifiers["gold"]?.trim();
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
  fetchIbja?: (http: HttpGet, today: IsoDate) => Promise<IbjaRates>;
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
  type IbjaRead = IbjaRates & { failed?: string };
  let ibja: Promise<IbjaRead> | null = null;
  const ibjaRates = (http: HttpGet, today: IsoDate): Promise<IbjaRead> =>
    (ibja ??= fetchIbja(http, today).catch((e: unknown): IbjaRead => ({ rates: new Map(), skipped: [], failed: e instanceof Error ? e.message : String(e) })));
  return {
    id: GOLD_SOURCE_ID,
    supports: (instr) => goldPurityFor(instr) !== null,
    async fetchDaily(instr, from, to, http): Promise<FetchResult> {
      const purity = goldPurityFor(instr);
      if (!purity) throw new Error(`${instr.name}: identifiers.gold must be "24k" or "22k"`);
      // the international price reaches back past IBJA's window too, so every IBJA day can be checked against it
      const checkFrom = addDays(to, -(IBJA_WINDOW_DAYS + IBJA_CHECK_GAP_DAYS));
      const ounces = await gcf(checkFrom < from ? checkFrom : from, to, http);
      const points: DailyPoint[] = [];
      const landed999 = new Map<IsoDate, Dec>();
      let missingFx = 0;
      for (const p of ounces) {
        if (p.currency !== "USD") throw new Error(`GC=F quoted in ${p.currency}, expected USD`);
        const rate = deps.usdInr(p.date);
        if (!rate) {
          if (p.date >= from) missingFx++;
          continue;
        }
        // the Indian rate: the international price landed with the import duty of the day
        const duty = D(1).plus(indiaGoldImportDuty(p.date));
        landed999.set(p.date, derivedGoldInrPerGram(p.price, rate, GOLD_PURITY["24k"]!).times(duty));
        if (p.date >= from) points.push({ date: p.date, price: derivedGoldInrPerGram(p.price, rate, purity).times(duty).toDecimalPlaces(2), currency: "INR" });
      }
      // IBJA's own rate wherever it is published: exact, and it replaces the estimate for that day. Every day IBJA's site still
      // carries is written, also before `from`: a day stored from the estimate while IBJA was unreachable is corrected. A day
      // whose 999 rate is far from the international price landed with duty (a page now printed per gram, or in another unit)
      // is not IBJA's rate as this reader understands it: it is skipped and said
      const notes: string[] = [];
      const column = ibjaPurityOf(purity);
      if (column) {
        const byDate = new Map(points.map((p) => [p.date, p]));
        const ibjaFrom = addDays(to, -IBJA_WINDOW_DAYS) < from ? addDays(to, -IBJA_WINDOW_DAYS) : from;
        const read = await ibjaRates(http, to);
        const landedDates = [...landed999.keys()].sort();
        const landedOn = (date: IsoDate): Dec | null => {
          for (let k = landedDates.length - 1; k >= 0; k--) {
            const d = landedDates[k]!;
            if (d > date) continue;
            return d >= addDays(date, -IBJA_CHECK_GAP_DAYS) ? landed999.get(d)! : null;
          }
          return null;
        };
        const offScale: string[] = [];
        let unchecked = 0;
        for (const [date, day] of [...read.rates].sort((a, b) => a[0].localeCompare(b[0]))) {
          const price = day[column as IbjaPurity];
          if (!price || date < ibjaFrom || date > to) continue;
          const fine = day["999"];
          const landed = landedOn(date);
          if (fine && landed) {
            if (fine.minus(landed).abs().gt(landed.times(IBJA_LANDED_TOLERANCE))) {
              offScale.push(`${date}: 999 at ${fine.toFixed(2)} a gram is not within ${IBJA_LANDED_TOLERANCE.times(100).toFixed()}% of the international price landed with duty (${landed.toFixed(2)})`);
              continue;
            }
          } else unchecked++;
          // an opening (AM) rate never replaces a past day's stored price, which may be its closing rate; today's may
          // move, as the day's close will replace it
          const session = day.session ?? (read.pdfProblem ? "am" : "pm");
          byDate.set(date, session === "am" && date < to ? { date, price: price.toDecimalPlaces(2), currency: "INR", keepStored: true } : { date, price: price.toDecimalPlaces(2), currency: "INR" });
        }
        points.splice(0, points.length, ...[...byDate.values()].sort((a, b) => a.date.localeCompare(b.date)));
        if (read.failed) notes.push(`IBJA's rates could not be read (${read.failed}): gold is at the estimate (international price with import duty) until a refresh reads them`);
        else if (read.pdfProblem) notes.push(`IBJA's 30-day PDF could not be read (${read.pdfProblem}): only the days on its home page were taken; the rest of the month keeps the estimate until a refresh reads it`);
        const skipped = [...read.skipped, ...offScale];
        if (skipped.length > 0) notes.push(`IBJA rows not read, so those days keep the estimate: ${skipped.join("; ")}`);
        if (unchecked > 0) notes.push(`IBJA's rates for ${unchecked} day${unchecked === 1 ? "" : "s"} were taken without the check against the international price (no USD/INR rate stored for them yet)`);
      }
      if (points.length === 0 && missingFx > 0) throw new Error("No USD/INR rate stored yet; refresh FX first");
      return notes.length > 0 ? { points, notes } : { points };
    },
  };
}

/** How far back IBJA's site still carries rates (30 days, and a day's slack): every refresh rewrites that window. */
export const IBJA_WINDOW_DAYS = 31;
/** An IBJA day is checked against the latest international close on or before it, at most this many days earlier (Indian trading days the US market is shut). */
export const IBJA_CHECK_GAP_DAYS = 7;
/**
 * How far IBJA's 999 rate may stand from the international price landed with duty: wide enough for the domestic premium or
 * discount and for a Budget day's opening rate quoted before the change, narrow enough that any unit slip (per gram for per
 * 10 g, per ounce, per kilogram) is caught.
 */
export const IBJA_LANDED_TOLERANCE = D("0.15");
