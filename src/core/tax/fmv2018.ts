// Where the fair market value per unit on 31 Jan 2018 comes from (s.55(2)(ac)). No Tauri, no DOM.
//
// The law: for a share or unit LISTED that day, the highest price quoted on the exchange that day; where it did
// not trade that day, the highest price on the last earlier day it traded; for a fund's unit NOT listed that day, its NAV of
// that day. Three public whole-market files give them, keyed by ISIN: the BSE bhavcopy with ISIN, the NSE bhavcopy, and AMFI's
// NAV history report for the one day. Nothing about the owner is sent: each request names a day, never an instrument.
//
// CHOICES where the Act or the files leave room:
//   - Listed on both exchanges (uncertain): the Act says "any recognised stock exchange ... such exchange" and
//     not which. The HIGHER of the two highs is taken; when the two differ the value is `sure: false` with the reason
//     `exchanges_differ`, and both figures are kept for the page to show.
//   - Several rows of one ISIN in an exchange's file (NSE lists a share once per series): the highest of their highs.
//   - Not traded on 31 Jan 2018 on either exchange: the files of the day before, and so on back, at most `maxDaysBack` days;
//     the first day it is in either file gives the value. An exchange where it traded on a day is not weighed against an
//     older day of the other exchange.
//   - A fund's unit with no NAV in the report of 31 Jan 2018: not found (the Act names no earlier day for a NAV).
//   - Which rule an instrument takes is the class the tax module gave it (`listed`): a share, an ETF, a business trust's unit
//     from the exchanges; any other fund's unit from AMFI.
//   - Units that came out of another holding after 31 Jan 2018 (a demerger, a merger, a side pocket) have no value in any
//     public file: only the owner can give one (`ownerOnly`).
//
// KEPT: what was fetched is a cache of public data under one settings key (gone with Start over; fetched again with one
// click). A value the OWNER enters is a decision: the journalled action `tax.fmv2018` keeps it under the instrument's `taxKey`,
// so it holds after a full re-import, and it wins over the fetched value.

import { unzipSync } from "fflate";
import type { Db } from "@/core/db/drizzle";
import type { AnalyticsContext } from "@/core/analytics/context";
import { PositionBook, costMovedOut } from "@/core/engine/positions";
import { HttpError, type HttpGet } from "@/core/market/http";
import { formatDdMonYyyy, parseDdMonYyyy } from "@/core/market/util";
import { addDays, nowIso, type IsoDate, type IsoTimestamp } from "@/core/model/dates";
import { D, Decimal, type Dec } from "@/core/model/decimal";
import { getSetting, setSetting } from "@/core/repo/settings";
import { t } from "@/strings";
import { classify, type FundTaxKind } from "./classify";
import type { TaxLinesReport } from "./gains";
import { ACT_2025_FROM, GRANDFATHER_DAY, ruleFor } from "./rules";

/** The day whose value the law takes. */
export const FMV2018_DAY: IsoDate = GRANDFATHER_DAY;
/** How many days before 31 Jan 2018 the exchanges' files are read for a share that did not trade that day. */
export const FMV2018_MAX_DAYS_BACK = 30;
/** The hosts the three files come from (allow-listed in src-tauri/capabilities/default.json). */
export const FMV2018_HOSTS = ["www.bseindia.com", "nsearchives.nseindia.com", "portal.amfiindia.com"] as const;

export type Fmv2018Source = "bse" | "nse" | "amfi";

const ISIN = /^[A-Z]{2}[A-Z0-9]{10}$/;
const NUMBER = /^\d+(?:\.\d+)?$/;

// -- parsers: text in, values out ---------------------------------------------------------------------------------------------

/** ISIN → the highest of the HIGH column over the ISIN's rows; null when the header has no such columns. */
function highsByIsin(text: string, isinColumn: string): Map<string, Dec> | null {
  const lines = text.split(/\r?\n/);
  const header = (lines[0] ?? "").split(",").map((h) => h.trim().toUpperCase());
  const isinAt = header.indexOf(isinColumn);
  const highAt = header.indexOf("HIGH");
  if (isinAt < 0 || highAt < 0) return null;
  const out = new Map<string, Dec>();
  for (const line of lines.slice(1)) {
    const f = line.split(",");
    const isin = (f[isinAt] ?? "").trim().toUpperCase();
    const high = (f[highAt] ?? "").trim();
    // a row whose cells do not read as an ISIN and a price (a name with a comma in it shifts them) is left out, never guessed
    if (!ISIN.test(isin) || !NUMBER.test(high)) continue;
    const price = D(high);
    if (!price.gt(0)) continue;
    const had = out.get(isin);
    if (!had || price.gt(had)) out.set(isin, price);
  }
  return out;
}

/**
 * BSE's equity bhavcopy with ISIN (`EQ_ISINCODE_DDMMYY.CSV`): the day's highest price per ISIN. Null: not that file (no
 * `ISIN_CODE` or `HIGH` column).
 */
export function parseBseBhavcopy(text: string): Map<string, Dec> | null {
  return highsByIsin(text, "ISIN_CODE");
}

/**
 * NSE's equity bhavcopy (`cmDDMONYYYYbhav.csv`): the day's highest price per ISIN, over every series the ISIN traded in.
 * Null: not that file.
 */
export function parseNseBhavcopy(text: string): Map<string, Dec> | null {
  return highsByIsin(text, "ISIN");
}

/**
 * AMFI's NAV history report: ISIN → NAV on `day` (both ISIN columns of a row name the same units). The columns are found by
 * their headings, so the report's two layouts both read. Null: not that report (a web page, or no such headings).
 */
export function parseAmfiNavDay(text: string, day: IsoDate = FMV2018_DAY): Map<string, Dec> | null {
  const lines = text.split(/\r?\n/);
  const headerAt = lines.findIndex((l) => /net asset value/i.test(l) && l.includes(";"));
  if (headerAt < 0) return null;
  const header = lines[headerAt]!.split(";").map((h) => h.trim().toLowerCase());
  const isinAt = header.flatMap((h, i) => (h.startsWith("isin") ? [i] : []));
  const navAt = header.indexOf("net asset value");
  const dateAt = header.indexOf("date");
  if (isinAt.length === 0 || navAt < 0 || dateAt < 0) return null;
  const out = new Map<string, Dec>();
  for (const line of lines.slice(headerAt + 1)) {
    const f = line.split(";");
    if (f.length !== header.length) continue;
    const nav = (f[navAt] ?? "").trim();
    if (!NUMBER.test(nav) || parseDdMonYyyy(f[dateAt] ?? "") !== day) continue;
    const value = D(nav);
    if (!value.gt(0)) continue;
    for (const at of isinAt) {
      const isin = (f[at] ?? "").trim().toUpperCase();
      if (ISIN.test(isin) && !out.has(isin)) out.set(isin, value);
    }
  }
  return out;
}

// -- the three files' addresses -------------------------------------------------------------------------------------------------

const MONTHS = ["JAN", "FEB", "MAR", "APR", "MAY", "JUN", "JUL", "AUG", "SEP", "OCT", "NOV", "DEC"] as const;
const parts = (day: IsoDate) => ({ yyyy: day.slice(0, 4), yy: day.slice(2, 4), mm: day.slice(5, 7), dd: day.slice(8, 10), mon: MONTHS[Number(day.slice(5, 7)) - 1]! });

export function bseBhavcopyUrl(day: IsoDate): string {
  const p = parts(day);
  return `https://www.bseindia.com/download/BhavCopy/Equity/EQ_ISINCODE_${p.dd}${p.mm}${p.yy}.zip`;
}

export function nseBhavcopyUrl(day: IsoDate): string {
  const p = parts(day);
  return `https://nsearchives.nseindia.com/content/historical/EQUITIES/${p.yyyy}/${p.mon}/cm${p.dd}${p.mon}${p.yyyy}bhav.csv.zip`;
}

export function amfiNavDayUrl(day: IsoDate): string {
  return `https://portal.amfiindia.com/DownloadNAVHistoryReport_Po.aspx?frmdt=${formatDdMonYyyy(day)}&todt=${formatDdMonYyyy(day)}`;
}

/** NSE's archive answers nothing to a client that does not name a browser. */
const HEADERS = { "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) kantha/0.1" };

// -- what is wanted ---------------------------------------------------------------------------------------------------------------

/** An instrument whose 31 Jan 2018 value a sale already made took or lacked, or a sale of what is still held would take. */
export interface Fmv2018Wanted {
  /** `taxKey`: the key of `capitalGains`' `fmv2018` option and of everything kept here. */
  key: string;
  instrumentId: string;
  /** The ISIN the public files are searched by; null: the instrument has none, so only the owner can give the value. */
  isin: string | null;
  /** Listed (a share, an ETF, a business trust's unit): the exchanges' highest price. Not listed (a fund's unit): the NAV. */
  listed: boolean;
  /** Lots already sold as long-term s.112A gains: those the value applies to, and those that came out of another holding after 31 Jan 2018. */
  sold: { plain: number; restructured: number };
  /** Open lots bought on or before 31 Jan 2018, the same two ways. */
  held: { plain: number; restructured: number };
  /**
   * Every lot came out of another holding after 31 Jan 2018 (a demerger, a merger, a side pocket), or had its cost apportioned
   * since: no public file has a value for it. It is never fetched; only the owner can enter one.
   */
  ownerOnly: boolean;
}

export interface Fmv2018WantedOptions {
  /** The owner's answer on how a fund is taxed, as given to `capitalGains`. */
  fundKinds?: Readonly<Record<string, FundTaxKind>>;
  /** The day the open lots are read on (default: the ledger's last day). */
  asOf?: IsoDate;
}

/**
 * Every instrument that needs a 31 Jan 2018 value: from the sales made (`report`: the long-term s.112A lines of lots bought
 * on or before that day, with a value or without), and from the open lots bought on or before that day that a sale would
 * tax under s.112A. Sorted by key.
 */
export function fmv2018Wanted(a: AnalyticsContext, report: TaxLinesReport, options: Fmv2018WantedOptions = {}): Fmv2018Wanted[] {
  const out = new Map<string, Fmv2018Wanted>();
  const entry = (key: string, instrumentId: string, isin: string | null | undefined, listed: boolean): Fmv2018Wanted => {
    let w = out.get(key);
    if (!w) {
      const code = isin?.trim().toUpperCase() ?? "";
      w = { key, instrumentId, isin: ISIN.test(code) ? code : null, listed, sold: { plain: 0, restructured: 0 }, held: { plain: 0, restructured: 0 }, ownerOnly: false };
      out.set(key, w);
    }
    return w;
  };

  // sold: the foundation's own lines, and its needs say which of them are restructured
  const lot = (saleTxnId: string, acquiredTxnId: string | null) => `${saleTxnId}|${acquiredTxnId ?? ""}`;
  const restructured = new Set(report.needs.filter((n) => n.kind === "fmv_2018_restructured").map((n) => lot(n.saleTxnId, n.acquiredTxnId)));
  for (const l of report.lines) {
    if (!l.grandfathered) continue;
    const w = entry(l.instrumentKey, l.instrumentId, a.ctx.instruments.get(l.instrumentId)?.isin, l.listed);
    if (restructured.has(lot(l.saleTxnId, l.acquiredTxnId))) w.sold.restructured++;
    else w.sold.plain++;
  }

  // held: the open lots, by the rule a sale of them would fall under
  const asOf = options.asOf ?? a.txns.at(-1)?.tradeDate ?? ACT_2025_FROM;
  const book = new PositionBook(a.ctx.fx);
  const boughtOn = new Map<string, IsoDate>();
  const costMoved = new Set<string>();
  for (const txn of a.txns) {
    if (txn.tradeDate > asOf) break;
    book.apply(txn);
    boughtOn.set(txn.id, txn.tradeDate);
    if (txn.instrumentId !== null && txn.tradeDate > GRANDFATHER_DAY && costMovedOut(txn) !== null) costMoved.add(`${txn.accountId}|${txn.instrumentId}`);
  }
  for (const pos of book.positions()) {
    if (pos.instrumentId === null) continue;
    const instrument = a.ctx.instruments.get(pos.instrumentId);
    if (!instrument) continue;
    const cls = classify(instrument, a.ctx.accounts.get(pos.accountId)?.type ?? null, options.fundKinds);
    if (!cls.capital) continue;
    for (const open of pos.lots) {
      if (open.date > GRANDFATHER_DAY || !open.quantity.gt(0)) continue;
      const rule = ruleFor({ taxClass: cls.taxClass, listed: cls.listed, sold: asOf > ACT_2025_FROM ? asOf : ACT_2025_FROM, acquired: open.date, event: "sale", heldFromIssue: false });
      if (!rule?.stepUp2018) continue;
      const w = entry(cls.key, pos.instrumentId, instrument.isin, cls.listed);
      // as gains.ts tells it: the lot's row is dated after the day it counts as bought, or its cost was apportioned since
      const arrived = boughtOn.get(open.txnId);
      if ((arrived !== undefined && arrived > GRANDFATHER_DAY) || costMoved.has(`${pos.accountId}|${pos.instrumentId}`)) w.held.restructured++;
      else w.held.plain++;
    }
  }

  for (const w of out.values()) w.ownerOnly = w.sold.plain + w.held.plain === 0;
  return [...out.values()].sort((x, y) => x.key.localeCompare(y.key));
}

// -- fetch ------------------------------------------------------------------------------------------------------------------------

export type Fmv2018ValueReason =
  | "exchanges_differ" // listed on both exchanges and their highest prices differ: the higher is taken (the Act does not say which)
  | "other_exchange_not_read"; // one exchange's file could not be read: the value is the other's alone

/** A value read from the public files. */
export interface Fmv2018Fetched {
  /** Per unit as held that day, INR. */
  perUnit: Dec;
  /** The exchanges' highest price, or a fund's NAV. */
  basis: "exchange_high" | "nav";
  /** The day the figure is of: 31 Jan 2018, or the last earlier day the share traded. */
  day: IsoDate;
  /** Each exchange's highest price on `day`; null: not in that exchange's file (or the file was not read). */
  bse: Dec | null;
  nse: Dec | null;
  sure: boolean;
  reason: Fmv2018ValueReason | null;
}

/** Why no value was fetched for an instrument. */
export type Fmv2018MissCode =
  | "owner_only" // the units came out of another holding after 31 Jan 2018: no public file has a value, only the owner can give one
  | "no_isin" // the instrument has no ISIN to look it up by
  | "not_in_exchange_files" // in neither exchange's file on 31 Jan 2018 or the days read before it (not listed then, or under another ISIN)
  | "no_nav_on_day" // AMFI's report has no NAV for it on 31 Jan 2018
  | "source_failed"; // a file could not be read: see `errors`; asking again may find it

/** A file that could not be read, as data: the page words it. */
export interface Fmv2018FetchError {
  source: Fmv2018Source;
  day: IsoDate;
  code:
    | "network" // the request itself failed (offline, blocked)
    | "http" // the server answered with an error status
    | "no_bytes" // the platform gave no raw body to unzip
    | "not_a_zip" // 31 Jan 2018's file is known to exist, and what came is not an archive
    | "layout"; // the file has no such columns
  status: number | null;
  /** The start of what the server or the platform said, as it came. */
  said: string | null;
}

export interface Fmv2018FetchResult {
  /** By `taxKey`. */
  values: Record<string, Fmv2018Fetched>;
  /** By `taxKey`: every instrument asked for that got no value. */
  notFound: Record<string, Fmv2018MissCode>;
  errors: Fmv2018FetchError[];
  /** The days whose exchange files were asked for, newest first. */
  daysRead: IsoDate[];
}

export interface Fmv2018FetchOptions {
  maxDaysBack?: number;
  /** Called before each day's exchange files are asked for, with how many instruments are still without a value. */
  onDay?: (day: IsoDate, left: number) => void;
}

type Download = { kind: "ok"; bytes: Uint8Array | null; text: () => Promise<string> } | { kind: "none" } | { kind: "error"; error: Omit<Fmv2018FetchError, "source" | "day"> };

async function download(http: HttpGet, url: string, binary: boolean): Promise<Download> {
  try {
    const res = await http(url, { headers: HEADERS });
    if (res.status === 404) return { kind: "none" };
    if (res.status < 200 || res.status >= 300) {
      const said = (await res.text().catch(() => "")).replace(/\s+/g, " ").slice(0, 160);
      return { kind: "error", error: { code: "http", status: res.status, said: said || null } };
    }
    if (!binary) return { kind: "ok", bytes: null, text: () => res.text() };
    if (!res.bytes) return { kind: "error", error: { code: "no_bytes", status: res.status, said: null } };
    return { kind: "ok", bytes: await res.bytes(), text: () => res.text() };
  } catch (e) {
    if (e instanceof HttpError) return { kind: "error", error: { code: "http", status: e.status, said: e.said || null } };
    return { kind: "error", error: { code: "network", status: null, said: e instanceof Error ? e.message : String(e) } };
  }
}

type DayFile = { kind: "ok"; highs: Map<string, Dec> } | { kind: "none" } | { kind: "error"; error: Fmv2018FetchError };

/** One exchange's file for one day: its highs; none when the exchange has no file for the day (a holiday, a weekend). */
async function exchangeDay(http: HttpGet, source: "bse" | "nse", day: IsoDate): Promise<DayFile> {
  const fail = (error: Omit<Fmv2018FetchError, "source" | "day">): DayFile => ({ kind: "error", error: { source, day, ...error } });
  const got = await download(http, source === "bse" ? bseBhavcopyUrl(day) : nseBhavcopyUrl(day), true);
  if (got.kind === "none") return got;
  if (got.kind === "error") return fail(got.error);
  const bytes = got.bytes!;
  // BSE answers a day it has no file for with its home page. On 31 Jan 2018 itself the file is known to exist, so anything
  // else that day is a failure, never "did not trade"
  if (!(bytes[0] === 0x50 && bytes[1] === 0x4b)) return day === FMV2018_DAY ? fail({ code: "not_a_zip", status: 200, said: null }) : { kind: "none" };
  let text: string;
  try {
    const files = unzipSync(bytes);
    const name = Object.keys(files).find((n) => /\.csv$/i.test(n));
    if (!name) return fail({ code: "layout", status: 200, said: null });
    text = new TextDecoder().decode(files[name]);
  } catch (e) {
    return fail({ code: "not_a_zip", status: 200, said: e instanceof Error ? e.message : String(e) });
  }
  const highs = source === "bse" ? parseBseBhavcopy(text) : parseNseBhavcopy(text);
  return highs ? { kind: "ok", highs } : fail({ code: "layout", status: 200, said: null });
}

/** The value of one ISIN from one day's two files, by the rule at the top; null when it is in neither. */
export function exchangeValue(day: IsoDate, bse: Dec | null, nse: Dec | null, otherNotRead = false): Fmv2018Fetched | null {
  if (bse === null && nse === null) return null;
  const differ = bse !== null && nse !== null && !bse.eq(nse);
  const perUnit = bse !== null && nse !== null ? Decimal.max(bse, nse) : (bse ?? nse)!;
  const reason: Fmv2018ValueReason | null = differ ? "exchanges_differ" : otherNotRead && (bse === null || nse === null) ? "other_exchange_not_read" : null;
  return { perUnit, basis: "exchange_high", day, bse, nse, sure: reason === null, reason };
}

/**
 * The 31 Jan 2018 value of each wanted instrument from the public files, by `taxKey`. Asks for AMFI's report only when a
 * fund's unit is wanted, and for the exchanges' files of an earlier day only while a listed instrument is still without a
 * value. Never throws for a file that cannot be read: the failure is in `errors`, and what depended on it is `source_failed`.
 */
export async function fetchFmv2018(wanted: readonly Fmv2018Wanted[], http: HttpGet, options: Fmv2018FetchOptions = {}): Promise<Fmv2018FetchResult> {
  const result: Fmv2018FetchResult = { values: {}, notFound: {}, errors: [], daysRead: [] };
  const listed = new Map<string, string>(); // key → ISIN
  const units = new Map<string, string>();
  for (const w of wanted) {
    if (w.ownerOnly) result.notFound[w.key] = "owner_only";
    else if (w.isin === null) result.notFound[w.key] = "no_isin";
    else (w.listed ? listed : units).set(w.key, w.isin);
  }

  if (units.size > 0) {
    const got = await download(http, amfiNavDayUrl(FMV2018_DAY), false);
    let navs: Map<string, Dec> | null = null;
    if (got.kind === "ok") {
      try {
        navs = parseAmfiNavDay(await got.text(), FMV2018_DAY);
        if (!navs) result.errors.push({ source: "amfi", day: FMV2018_DAY, code: "layout", status: 200, said: null });
      } catch (e) {
        result.errors.push({ source: "amfi", day: FMV2018_DAY, code: "network", status: null, said: e instanceof Error ? e.message : String(e) });
      }
    } else if (got.kind === "none") result.errors.push({ source: "amfi", day: FMV2018_DAY, code: "http", status: 404, said: null });
    else result.errors.push({ source: "amfi", day: FMV2018_DAY, ...got.error });
    for (const [key, isin] of units) {
      const nav = navs?.get(isin);
      if (nav) result.values[key] = { perUnit: nav, basis: "nav", day: FMV2018_DAY, bse: null, nse: null, sure: true, reason: null };
      else result.notFound[key] = navs ? "no_nav_on_day" : "source_failed";
    }
  }

  // the exchanges, day by day back from 31 Jan 2018, while a listed instrument is without a value. An exchange whose file
  // fails is not asked again; what the other alone gives from then on is not sure
  const left = new Map(listed);
  const dead = new Set<"bse" | "nse">();
  const maxBack = options.maxDaysBack ?? FMV2018_MAX_DAYS_BACK;
  for (let back = 0; back <= maxBack && left.size > 0 && dead.size < 2; back++) {
    const day = addDays(FMV2018_DAY, -back);
    options.onDay?.(day, left.size);
    result.daysRead.push(day);
    const fileOf = (s: "bse" | "nse"): Promise<DayFile> => (dead.has(s) ? Promise.resolve({ kind: "none" }) : exchangeDay(http, s, day));
    const [bse, nse] = await Promise.all([fileOf("bse"), fileOf("nse")]);
    for (const [source, file] of [["bse", bse], ["nse", nse]] as const) {
      if (file.kind !== "error") continue;
      result.errors.push(file.error);
      dead.add(source);
    }
    for (const [key, isin] of [...left]) {
      const value = exchangeValue(day, bse.kind === "ok" ? (bse.highs.get(isin) ?? null) : null, nse.kind === "ok" ? (nse.highs.get(isin) ?? null) : null, dead.size > 0);
      if (!value) continue;
      result.values[key] = value;
      left.delete(key);
    }
  }
  for (const key of left.keys()) result.notFound[key] = dead.size > 0 ? "source_failed" : "not_in_exchange_files";
  return result;
}

// -- kept -------------------------------------------------------------------------------------------------------------------------

/** What was fetched: a cache of public data, rebuilt by fetching again. */
export const FMV2018_FETCHED_KEY = "tax.fmv2018.fetched";
/** What the owner entered, by `taxKey`: written only by the journalled action `tax.fmv2018`. */
export const FMV2018_OWNER_KEY = "tax.fmv2018.owner";

interface StoredFetched {
  perUnit: string;
  basis: Fmv2018Fetched["basis"];
  day: IsoDate;
  bse: string | null;
  nse: string | null;
  sure: boolean;
  reason: Fmv2018ValueReason | null;
}

interface FetchedStore {
  fetchedAt: IsoTimestamp | null;
  values: Record<string, StoredFetched>;
  notFound: Record<string, Fmv2018MissCode>;
}

const positive = (v: unknown): Dec | null => {
  if (typeof v !== "string" && typeof v !== "number") return null;
  try {
    const d = D(v);
    return d.isFinite() && d.gt(0) ? d : null;
  } catch {
    return null;
  }
};

async function fetchedStore(db: Db): Promise<FetchedStore> {
  const stored = await getSetting<Partial<FetchedStore>>(db, FMV2018_FETCHED_KEY);
  return { fetchedAt: stored?.fetchedAt ?? null, values: { ...(stored?.values ?? {}) }, notFound: { ...(stored?.notFound ?? {}) } };
}

/**
 * Keeps a fetch's values with those kept before (a later value for an instrument replaces its earlier one). An instrument
 * that was looked for and has no value is remembered with why, unless the reason is a file that failed, which says nothing.
 */
export async function saveFmv2018Fetched(db: Db, result: Fmv2018FetchResult, at: IsoTimestamp = nowIso()): Promise<void> {
  const store = await fetchedStore(db);
  for (const [key, v] of Object.entries(result.values)) {
    store.values[key] = { perUnit: v.perUnit.toFixed(), basis: v.basis, day: v.day, bse: v.bse?.toFixed() ?? null, nse: v.nse?.toFixed() ?? null, sure: v.sure, reason: v.reason };
    delete store.notFound[key];
  }
  for (const [key, code] of Object.entries(result.notFound)) {
    if (code !== "source_failed" && store.values[key] === undefined) store.notFound[key] = code;
  }
  await setSetting(db, FMV2018_FETCHED_KEY, { ...store, fetchedAt: at });
}

/** The owner's own values, by `taxKey`. */
export async function ownerFmv2018(db: Db): Promise<Record<string, string>> {
  const stored = (await getSetting<Record<string, unknown>>(db, FMV2018_OWNER_KEY)) ?? {};
  const out: Record<string, string> = {};
  for (const [key, v] of Object.entries(stored)) {
    const value = positive(v);
    if (value) out[key] = value.toFixed();
  }
  return out;
}

/**
 * Sets the owner's value per unit for an instrument, or with null takes it back (the fetched value, if any, applies again).
 * The page never calls this: it performs the action `tax.fmv2018`, which does, so the value is in the journal.
 */
export async function setOwnerFmv2018(db: Db, key: string, perUnit: string | null): Promise<void> {
  const next = { ...(await ownerFmv2018(db)) };
  if (perUnit === null) delete next[key];
  else {
    const value = positive(perUnit);
    if (!value || !key.trim()) throw new Error(t("core.errors.fmv2018NotPositive"));
    next[key] = value.toFixed();
  }
  await setSetting(db, FMV2018_OWNER_KEY, next);
}

/** One instrument's value and where it came from. */
export interface Fmv2018Value {
  perUnit: Dec;
  /** The owner's own value wins over a fetched one. */
  from: "owner" | "fetched";
  /** The fetched value, also when the owner's is the one used, for the page to show beside it. */
  fetched: Fmv2018Fetched | null;
  /** The owner's value is taken as sure; a fetched one as the fetch marked it. */
  sure: boolean;
  reason: Fmv2018ValueReason | null;
}

export interface Fmv2018Loaded {
  /** Per unit by `taxKey`: what `capitalGains` takes as its `fmv2018` option. */
  values: Record<string, string>;
  /** Where each of `values` came from. */
  sources: Record<string, Fmv2018Value>;
  /** The owner's own values alone (a part of `values`). */
  owner: Record<string, string>;
  /** Instruments a fetch looked for and found no value for, with why; none of them has a fetched value. */
  notFound: Record<string, Fmv2018MissCode>;
  fetchedAt: IsoTimestamp | null;
}

/**
 * Of the wanted instruments, those worth asking the public files for: not the owner's alone to value, with no fetched value
 * yet, and not already looked for and missed (an ISIN that was not listed that day is in no file however often it is asked;
 * `again` asks for those too).
 */
export function fmv2018ToFetch(wanted: readonly Fmv2018Wanted[], loaded: Pick<Fmv2018Loaded, "sources" | "notFound">, again = false): Fmv2018Wanted[] {
  return wanted.filter((w) => {
    if (w.ownerOnly || w.isin === null) return false;
    const have = loaded.sources[w.key];
    if (have && (have.from === "fetched" || have.fetched !== null)) return false;
    return again || loaded.notFound[w.key] === undefined;
  });
}

/** The fetched values and the owner's own, merged: the owner's wins. */
export async function loadFmv2018(db: Db): Promise<Fmv2018Loaded> {
  const store = await fetchedStore(db);
  const owner = await ownerFmv2018(db);
  const values: Record<string, string> = {};
  const sources: Record<string, Fmv2018Value> = {};
  const fetchedOf = new Map<string, Fmv2018Fetched>();
  for (const [key, s] of Object.entries(store.values)) {
    const perUnit = positive(s.perUnit);
    if (!perUnit) continue;
    const fetched: Fmv2018Fetched = { perUnit, basis: s.basis, day: s.day, bse: positive(s.bse), nse: positive(s.nse), sure: s.sure, reason: s.reason };
    fetchedOf.set(key, fetched);
    values[key] = perUnit.toFixed();
    sources[key] = { perUnit, from: "fetched", fetched, sure: fetched.sure, reason: fetched.reason };
  }
  for (const [key, v] of Object.entries(owner)) {
    values[key] = v;
    sources[key] = { perUnit: D(v), from: "owner", fetched: fetchedOf.get(key) ?? null, sure: true, reason: null };
  }
  return { values, sources, owner, notFound: store.notFound, fetchedAt: store.fetchedAt };
}
