// What the Schedule 112A tab works out for itself: which years have such a schedule, and for each instrument that takes a
// 31 Jan 2018 value, the value in use, where it came from, or why there is none. Pure: no DOM; texts come from the catalog.

import { D, type Dec } from "@/core/model/decimal";
import type { CapitalGainsReport, Fmv2018FetchError, Fmv2018Fetched, Fmv2018Loaded, Fmv2018MissCode, Fmv2018ValueReason, Fmv2018Wanted, Schedule112A } from "@/core/tax";
import { t } from "@/strings";
import { money } from "@/strings/format";

/** The financial years with a long-term sale under section 112A, newest first: the years that have a schedule. */
export function scheduleYears(report: Pick<CapitalGainsReport, "years">): number[] {
  return report.years
    .filter((y) => y.lines.some((l) => l.charge === "112A" && l.term === "long"))
    .map((y) => y.fy)
    .sort((x, y) => y - x);
}

/** One instrument that takes a 31 Jan 2018 value, as the tab lists it. */
export interface FmvRow {
  /** `taxKey`: what the owner's value is kept under. */
  key: string;
  instrumentId: string;
  name: string;
  isin: string | null;
  listed: boolean;
  /** Lots already sold and lots still held that the value applies to, whichever way they came. */
  sold: number;
  held: number;
  /** Every lot came out of another holding after 31 Jan 2018: only the owner's own value applies. */
  ownerOnly: boolean;
  /** Some lots, not all, came out of another holding and the owner has given no value: those lots still lack one. */
  someNeedOwner: boolean;
  /** The value in use, per unit; null: none. */
  value: Dec | null;
  from: "owner" | "fetched" | null;
  /** What the public files gave, also when the owner's own value is the one in use. */
  fetched: Fmv2018Fetched | null;
  /** A fetched value in use that is not sure, and why. */
  unsure: Fmv2018ValueReason | null;
  /** Why there is no value; null with a value, and when the files have not been asked yet. */
  missing: Fmv2018MissCode | null;
  /** The files have something to be asked for this instrument. */
  canFetch: boolean;
}

/** The wanted instruments with their values: those without a value first, then by name. */
export function fmvRows(wanted: readonly Fmv2018Wanted[], fmv: Pick<Fmv2018Loaded, "sources" | "owner" | "notFound">, nameOf: (instrumentId: string) => string): FmvRow[] {
  const rows = wanted.map((w): FmvRow => {
    const own = fmv.owner[w.key];
    const source = fmv.sources[w.key];
    const fetched = w.ownerOnly ? null : (source?.fetched ?? null);
    const restructured = w.sold.restructured + w.held.restructured;
    const base = { key: w.key, instrumentId: w.instrumentId, name: nameOf(w.instrumentId), isin: w.isin, listed: w.listed, sold: w.sold.plain + w.sold.restructured, held: w.held.plain + w.held.restructured, ownerOnly: w.ownerOnly, fetched };
    if (own !== undefined) return { ...base, someNeedOwner: false, value: D(own), from: "owner", unsure: null, missing: null, canFetch: false };
    const someNeedOwner = !w.ownerOnly && restructured > 0;
    if (fetched) return { ...base, someNeedOwner, value: fetched.perUnit, from: "fetched", unsure: fetched.sure ? null : fetched.reason, missing: null, canFetch: false };
    const missing: Fmv2018MissCode | null = w.ownerOnly ? "owner_only" : w.isin === null ? "no_isin" : (fmv.notFound[w.key] ?? null);
    return { ...base, someNeedOwner, value: null, from: null, unsure: null, missing, canFetch: !w.ownerOnly && w.isin !== null };
  });
  return rows.sort((x, y) => Number(x.value !== null) - Number(y.value !== null) || x.name.localeCompare(y.name) || x.key.localeCompare(y.key));
}

/** Where a fetched value came from, in words: the exchanges' highest price on a day (each exchange's when both have one), or the NAV. */
export function fetchedText(f: Fmv2018Fetched): string {
  if (f.basis === "nav") return t("tax.schedule.fmv.fromNav", { day: f.day });
  if (f.bse !== null && f.nse !== null) return t("tax.schedule.fmv.fromBoth", { day: f.day, bse: money(f.bse), nse: money(f.nse) });
  return t(f.bse !== null ? "tax.schedule.fmv.fromBse" : "tax.schedule.fmv.fromNse", { day: f.day });
}

/** A file that could not be read, as a sentence: which file, of which day, and what went wrong. */
export function fetchErrorText(e: Fmv2018FetchError): string {
  return t(`tax.schedule.fetchError.${e.code}`, { source: t(`tax.schedule.source.${e.source}`), day: e.day, status: e.status ?? "" });
}

/** How the schedule stands against the year's own figure, in a sentence. */
export function crossCheckText(c: Schedule112A["crossCheck"]): string {
  const values = { schedule: money(c.schedule), foundation: money(c.foundation), leftOut: money(c.leftOut), difference: money(c.difference.abs()) };
  if (!c.ok) return t("tax.schedule.crossCheck.differs", { ...values });
  return t(c.leftOut.isZero() ? "tax.schedule.crossCheck.matches" : "tax.schedule.crossCheck.matchesLeftOut", values);
}
