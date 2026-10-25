// mfapi.in: free JSON mirror of AMFI NAVs, full history per scheme code, newest first.
// One request per fund regardless of range, so a refresh re-downloads the whole history
// (about 1MB for a 10-year-old fund). Acceptable for a daily job; the range filter does the rest.

import type { Instrument } from "@/core/db/schema";
import { D } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import { getJson, type HttpGet } from "../http";
import type { DailyPoint, FetchResult, PriceSource } from "../types";
import { dedupeByDate, parseDdMmYyyy } from "../util";

export const MFAPI_SOURCE_ID = "mfapi";

export function mfapiUrl(schemeCode: string): string {
  return `https://api.mfapi.in/mf/${encodeURIComponent(schemeCode)}`;
}

interface MfapiResponse {
  meta?: { scheme_code?: number | string; scheme_name?: string };
  data?: { date?: string; nav?: string }[];
  status?: string;
}

export function parseMfapi(raw: unknown, from: IsoDate, to: IsoDate): FetchResult {
  const res = raw as MfapiResponse | null;
  if (!res || !Array.isArray(res.data)) throw new Error("mfapi: unexpected response shape");
  if (res.status && res.status !== "SUCCESS") throw new Error(`mfapi: ${res.status}`);
  const points: DailyPoint[] = [];
  for (const row of res.data) {
    const date = row.date ? parseDdMmYyyy(row.date) : null;
    const nav = row.nav?.trim();
    if (!date || !nav || !/^\d+(\.\d+)?$/.test(nav)) continue;
    const price = D(nav);
    if (price.lte(0)) continue;
    points.push({ date, price, currency: "INR" });
  }
  return { points: dedupeByDate(points, from, to) };
}

export const mfapiSource: PriceSource = {
  id: MFAPI_SOURCE_ID,
  supports: (instr) => !!instr.identifiers["amfi"]?.trim(),
  async fetchDaily(instr: Instrument, from, to, http: HttpGet) {
    const code = instr.identifiers["amfi"]?.trim();
    if (!code) throw new Error(`No AMFI scheme code for ${instr.name}`);
    return parseMfapi(await getJson(http, mfapiUrl(code)), from, to);
  },
};
