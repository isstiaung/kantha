// AMFI's daily NAV list (portal.amfiindia.com/spages/NAVAll.txt): every open-ended scheme with its
// scheme code, ISINs, name, latest NAV and date, as semicolon-separated lines under category and
// AMC headings. One ~2 MB download maps an ISIN to the scheme code mfapi.in prices by, so a fund
// that arrived with only an ISIN (a tradebook, a CAS) gets its code without anyone looking it up.
// The mapping is stored on the instrument (`identifiers.amfi`, with `amfi_name` saying
// what AMFI calls the scheme) and the Instruments page shows it like any other source key.

import type { Db } from "@/core/db/drizzle";
import type { Instrument } from "@/core/db/schema";
import { reclass } from "@/core/importers/reclass";
import * as repo from "@/core/repo";
import { getText, type HttpGet } from "../http";
import { t } from "@/strings";

/** amfiindia.com redirects here; the portal host is the one the app may reach. */
export const AMFI_NAVALL_URL = "https://portal.amfiindia.com/spages/NAVAll.txt";

export interface AmfiScheme {
  schemeCode: string;
  schemeName: string;
  nav: string;
  date: string;
}

/** ISIN (growth / payout and reinvestment alike) → scheme. Heading lines have fewer than six fields and are skipped. */
export function parseNavAll(text: string): Map<string, AmfiScheme> {
  if (/<html|<!doctype/i.test(text.slice(0, 200))) throw new Error(t("market.sourceError.navListWebPage"));
  const out = new Map<string, AmfiScheme>();
  for (const line of text.split(/\r?\n/)) {
    const f = line.split(";");
    if (f.length < 6) continue;
    const schemeCode = (f[0] ?? "").trim();
    if (!/^\d+$/.test(schemeCode)) continue;
    const scheme: AmfiScheme = { schemeCode, schemeName: (f[3] ?? "").trim(), nav: (f[4] ?? "").trim(), date: (f[5] ?? "").trim() };
    for (const isin of [f[1], f[2]]) {
      const key = (isin ?? "").trim().toUpperCase();
      if (/^INF[A-Z0-9]{9}$/.test(key) && !out.has(key)) out.set(key, scheme);
    }
  }
  return out;
}

export interface AmfiCodeResolution {
  /** Instruments whose code was found and stored. */
  resolved: { instrument: Instrument; schemeCode: string; schemeName: string }[];
  /** Funds with an ISIN AMFI does not list (closed, merged, or not an Indian fund). */
  unlisted: Instrument[];
}

/**
 * Funds that still need a code: kind mf with an Indian fund ISIN (INF…), no `identifiers.amfi`, not
 * manually valued, no price source pinned by hand. `amfi: "none"` opts a fund out for good (a code the
 * user cleared must not come back).
 */
export function fundsWithoutCode(instruments: readonly Instrument[]): Instrument[] {
  return instruments.filter((i) => i.kind === "mf" && /^INF[A-Z0-9]{9}$/i.test(i.isin?.trim() ?? "") && i.identifiers["amfi"] === undefined && !i.manualValued && !i.priceSource?.trim());
}

/**
 * Fill `identifiers.amfi` for every fund that has an ISIN and no code, from one NAVAll download.
 * Nothing is fetched when no fund needs it. Throws only when the download itself fails.
 */
export async function resolveAmfiCodes(db: Db, http: HttpGet, instruments: readonly Instrument[]): Promise<AmfiCodeResolution> {
  const todo = fundsWithoutCode(instruments);
  const out: AmfiCodeResolution = { resolved: [], unlisted: [] };
  if (todo.length === 0) return out;
  const schemes = parseNavAll(await getText(http, AMFI_NAVALL_URL));
  for (const inst of todo) {
    const scheme = schemes.get(inst.isin!.trim().toUpperCase());
    if (!scheme) {
      out.unlisted.push(inst);
      continue;
    }
    // the official name may say what a broker's symbol did not: a gold or a debt fund
    await reclass(db, await repo.updateInstrument(db, inst.id, { identifiers: { ...inst.identifiers, amfi: scheme.schemeCode, amfi_name: scheme.schemeName } }));
    out.resolved.push({ instrument: inst, schemeCode: scheme.schemeCode, schemeName: scheme.schemeName });
  }
  return out;
}
