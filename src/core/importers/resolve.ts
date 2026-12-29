// Instrument resolution for imports: a parser's InstrumentRef
// ({symbol, isin, name}) → an `instruments` row, created with sensible defaults
// when nothing matches, and remembered in `instrument_aliases` so the next
// import of the same source resolves without asking.
//
// Match order: ISIN (globally unique) → symbol (case-insensitive, same currency)
// → learned alias (source, raw identifier) → exact name (case-insensitive, same
// currency) → create. Symbol/name matches insist on the currency because tickers
// collide across markets (an NSE "ITC" is not a US "ITC"), and on a compatible kind
// because an option grant on SMPL is not the SMPL share. An alias or name match is
// skipped when the stored row carries a different ISIN than the reference: same
// name, different security.

import type { IsoDate } from "@/core/model/dates";
import { eq, sql } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { instruments, type Instrument } from "@/core/db/schema";
import type { AssetClass, Geography, InstrumentKind, Liquidity } from "@/core/model/enums";
import * as repo from "@/core/repo";
import { refKey } from "./bespoke/helpers";
import { CASH_SWEEP } from "@/core/engine/valuation";
import type { InstrumentRef } from "./toTransactions";
import type { InstrumentSeen } from "./bespoke/types";
import { referenceMatches } from "@/core/fixedincome/terms";
import { refetchAfterEdit } from "@/core/market/autofetch";
import { getMarketSettings, MARKET_SETTINGS_KEY } from "@/core/market/refresh";
import { clearFeedPrices } from "@/core/market/store";
import { fundClassFromNames, npsClass } from "@/core/market/fundClass";

export interface ResolveDefaults {
  kind: InstrumentKind;
  currency: string;
  assetClass: AssetClass;
  geography: Geography;
  exchange?: string;
  liquidity?: Liquidity;
  subClass?: string;
  manualValued?: boolean;
  priceSource?: string;
  /** Seed for `instruments.identifiers` (fixed-income terms, source keys). */
  identifiers?: Record<string, string>;
  /**
   * The file says the reference is a fund's units, not an exchange-traded fund's: the broker's MF segment, a
   * fund statement (a registrar's, a depository's folio section, Coin), or a scheme name with a plan or an option in it. An
   * instrument the app guessed as an ETF from its ISIN becomes a fund on meeting it.
   */
  fundEvidence?: boolean;
}

/** Per-row facts a parser knows that refine the defaults (Zerodha segment, strike currency, FD terms…). */
export interface ResolveHint {
  isin?: string;
  currency?: string;
  segment?: string;
  exchange?: string;
  kind?: InstrumentKind;
  symbol?: string;
  name?: string;
  terms?: Record<string, string>;
}

export interface ResolveOptions {
  /** Alias namespace; defaults to the parser family (see `aliasSourceFor`). */
  source?: string;
  /**
   * The last day the file shows the reference on. An instrument carries the ISIN its latest-dated evidence prints: a
   * security re-issued under a new ISIN (an AMC change, a face-value split) ends with the new one whatever order the files come
   * in; the other is kept as an alias.
   */
  seenOn?: IsoDate;
}

/** Aliases are shared within a source family: a symbol learned from the tradebook serves the ledger's dividend lines. */
export const ALIAS_FAMILIES: readonly (readonly [RegExp, string])[] = [
  [/^zerodha/, "zerodha"],
  [/_cas$/, "cas"],
  [/^indmoney/, "indmoney"],
  [/^equitylist/, "equitylist"],
];
export const aliasSourceFor = (parserId: string): string => ALIAS_FAMILIES.find(([re]) => re.test(parserId))?.[1] ?? parserId;

/**
 * What an Indian ISIN says about the instrument. INF = issued by an AMC: a mutual fund
 * unit, or an ETF when it trades on an exchange. IN00 = Government of India security: a
 * Sovereign Gold Bond when the symbol or name says so ("SGBMAR29X", "SOVEREIGN GOLD BOND …"),
 * otherwise a G-sec / T-bill (kind "bond"); with no symbol or name to go on, SGB is assumed.
 * INE = company security: a debenture / bond when the type code (characters 8–9) is 07 or 08
 * ("INE123A07011"), else equity.
 */
export function kindFromIsin(isin: string, ctx: { traded: boolean; symbol?: string; name?: string }): InstrumentKind | undefined {
  const u = isin.toUpperCase();
  if (u.startsWith("INF")) return ctx.traded ? "etf" : "mf";
  if (u.startsWith("IN00")) {
    const label = `${ctx.symbol ?? ""} ${ctx.name ?? ""}`.trim();
    return label === "" || /\bSGB|sovereign gold|gold\s*bonds?/i.test(label) ? "sgb" : "bond";
  }
  if (u.startsWith("INE")) return /^0[78]$/.test(u.slice(7, 9)) ? "bond" : "equity";
  return undefined;
}

/**
 * A scheme name that names a mutual fund's plan or option ("… - DIRECT PLAN - GROWTH", "Regular Plan IDCW"): an exchange-traded
 * fund has neither.
 */
export const FUND_SCHEME_RE = /\b(?:direct|regular)\s+plan\b|\bgrowth\b|\bidcw\b/i;

/** Whether a reference's name or symbol is a fund scheme's (`FUND_SCHEME_RE`). */
export function namesFundScheme(ref: { symbol?: string | null; name?: string | null }): boolean {
  return FUND_SCHEME_RE.test(`${ref.symbol ?? ""} ${ref.name ?? ""}`);
}

/** Fixed income, whoever read it: a deposit summary in a bank statement is an FD as much as a Stable Money export is. */
function fixedIncomeDefaults(hint: ResolveHint): ResolveDefaults {
  const kind: InstrumentKind = hint.kind === "bond" || hint.kind === "sdi" ? hint.kind : "fd";
  const rd = hint.terms?.kind === "rd";
  return {
    kind,
    currency: hint.currency ?? "INR",
    assetClass: "debt",
    geography: "india",
    liquidity: kind === "fd" ? "locked" : "illiquid",
    subClass: kind === "fd" ? (rd ? "RD" : "FD") : "Bonds",
    manualValued: true,
    priceSource: "accrual",
    ...(hint.terms ? { identifiers: hint.terms } : {}),
  };
}

/** Zerodha's MF segment, an explicit MF kind (an NSDL CAS folio section), or a scheme name with a plan or an option in it: fund units, not a traded ETF. */
function listedInIndia(hint: ResolveHint): ResolveDefaults {
  const isFundIsin = !hint.isin || hint.isin.trim().toUpperCase().startsWith("INF");
  const mfSegment = (hint.segment ?? "").toUpperCase() === "MF" || hint.kind === "mf" || (isFundIsin && namesFundScheme(hint));
  let kind: InstrumentKind = mfSegment ? "mf" : "equity";
  const fromIsin = hint.isin ? kindFromIsin(hint.isin, { traded: !mfSegment, ...(hint.symbol ? { symbol: hint.symbol } : {}), ...(hint.name ? { name: hint.name } : {}) }) : undefined;
  if (fromIsin) kind = fromIsin;
  const assetClass: AssetClass = kind === "sgb" ? "gold" : kind === "bond" ? "debt" : "equity";
  const d: ResolveDefaults = { kind, currency: "INR", assetClass, geography: "india", ...(kind === "bond" ? { subClass: "Bonds" } : {}), ...(kind === "mf" ? { fundEvidence: true } : {}) };
  const exchange = hint.exchange ?? (kind === "mf" ? undefined : "NSE");
  if (exchange) d.exchange = exchange;
  return d;
}

/** AMFI category (equity vs debt vs hybrid) is not in a fund statement; equity is the common case, user adjusts debt funds. */
const fundUnits = (): ResolveDefaults => ({ kind: "mf", currency: "INR", assetClass: "equity", geography: "india", fundEvidence: true });

const usShare = (hint: ResolveHint): ResolveDefaults => ({ kind: "equity", currency: "USD", assetClass: "equity", geography: "us", exchange: hint.exchange ?? "US" });

/** The owner's own record, or another app's: a listed share in the trade's currency. */
function ownRecord(hint: ResolveHint): ResolveDefaults {
  const currency = (hint.currency ?? "INR").toUpperCase();
  return { kind: "equity", currency, assetClass: "equity", geography: currency === "INR" ? "india" : currency === "USD" ? "us" : currency === "SGD" ? "singapore" : "global" };
}

function pensionScheme(hint: ResolveHint): ResolveDefaults {
  const { subClass, ...cls } = npsClass(hint.symbol);
  return { kind: "nps_scheme", currency: "INR", geography: "india", ...cls, ...(subClass ? { subClass } : {}) };
}

/** What a reader's holdings are created as, by the reader's id. */
export const READER_DEFAULTS: ReadonlyMap<string, (hint: ResolveHint) => ResolveDefaults> = new Map<string, (hint: ResolveHint) => ResolveDefaults>([
  ["zerodha_tradebook", listedInIndia],
  ["zerodha_taxpnl", listedInIndia],
  ["nsdl_cdsl_cas", listedInIndia],
  [
    "zerodha_ledger",
    // money parked in the broker's overnight fund between two files: debt, a rupee a unit, priced by no feed
    (hint) =>
      hint.kind === "mf"
        ? { kind: "mf", currency: "INR", assetClass: "debt", geography: "india", subClass: "Liquid", priceSource: "manual", identifiers: { [CASH_SWEEP]: "overnight" } }
        : { kind: "equity", currency: "INR", assetClass: "equity", geography: "india", exchange: hint.exchange ?? "NSE" },
  ],
  ["zerodha_coin", fundUnits],
  ["cams_cas", fundUnits],
  ["indmoney_us_stocks", usShare],
  ["indmoney_us_trades", usShare],
  [
    "equitylist_grants",
    (hint) => {
      const currency = (hint.currency ?? "USD").toUpperCase();
      return { kind: "option_grant", currency, assetClass: "equity", geography: currency === "INR" ? "india" : "us" };
    },
  ],
  ["ghostfolio_activities", ownRecord],
  ["manual_template", ownRecord],
  ["nps_protean_statement", pensionScheme],
  ["nps_cra_statement", pensionScheme],
]);

export function defaultsForParser(parserId: string, hint: ResolveHint = {}): ResolveDefaults {
  // What the parser says it met beats its family's usual kind.
  if (hint.kind === "fd" || hint.kind === "bond" || hint.kind === "sdi" || parserId === "fixed_income_holdings") return fixedIncomeDefaults(hint);
  return READER_DEFAULTS.get(parserId)?.(hint) ?? { kind: hint.kind ?? "equity", currency: hint.currency ?? "INR", assetClass: "equity", geography: "india" };
}

/**
 * Whether a stored instrument may stand in for a reference resolved with `wanted` as its kind.
 * An option grant is a claim on the parent's shares, never the shares themselves, so grants and
 * listed instruments never share a row even when ticker and currency agree. Listed kinds stay
 * interchangeable: the ledger's "equity" default must still find the ETF the tradebook created.
 */
function kindCompatible(candidate: InstrumentKind, wanted: InstrumentKind): boolean {
  // an index (a benchmark the Returns page compares against) is never a holding, whatever its symbol
  if ((candidate === "index") !== (wanted === "index")) return false;
  return (candidate === "option_grant") === (wanted === "option_grant");
}

/** A stored row contradicts the reference when both carry an ISIN and they differ. */
function isinConflict(hit: Instrument, isin: string | undefined): boolean {
  return isin !== undefined && hit.isin !== null && hit.isin.toUpperCase() !== isin;
}

function pickMatch(hits: Instrument[], defaults: ResolveDefaults, isin?: string): Instrument | undefined {
  return hits.find((h) => h.currency.toUpperCase() === defaults.currency.toUpperCase() && kindCompatible(h.kind, defaults.kind) && !isinConflict(h, isin));
}

async function bySymbol(db: Db, symbol: string): Promise<Instrument[]> {
  return db
    .select()
    .from(instruments)
    .where(sql`lower(${instruments.symbol}) = ${symbol.toLowerCase()}`);
}

async function byName(db: Db, name: string): Promise<Instrument[]> {
  return db
    .select()
    .from(instruments)
    .where(sql`lower(trim(${instruments.name})) = ${name.toLowerCase()}`);
}

/** The exchange symbol a company's printed name spells: "SAMPLE MOTORS LIMITED" → "SAMPLEMOTORS". Null for a name too long to be one. */
export function symbolSpelledBy(name: string): string | null {
  const head = name.split("#")[0]!.toUpperCase().replace(/\b(LIMITED|LTD\.?|EQUITY SHARES?|EQ)\b.*$/, "");
  const s = head.replace(/[^A-Z0-9&-]/g, "");
  return s.length >= 2 && s.length <= 20 ? s : null;
}

export async function resolveInstrument(db: Db, ref: InstrumentRef, defaults: ResolveDefaults, opts: ResolveOptions = {}): Promise<Instrument> {
  const source = opts.source ?? "import";
  const isin = ref.isin?.trim().toUpperCase() || undefined;
  const symbol = ref.symbol?.trim() || undefined;
  const name = ref.name?.trim() || undefined;

  /** Backfill identifiers the match lacked and learn aliases, so the next import is a direct hit. */
  const seenOn = opts.seenOn;
  // how the match was made: by symbol or name, two securities could share it (a re-used symbol), so the ISIN moves to the later
  // one only within the same kind of security (the country and type letters, INE / INF / IN0…)
  const remember = async (hit: Instrument, how: "exact" | "symbol" | "name" = "exact"): Promise<Instrument> => {
    const patch: Partial<Pick<Instrument, "isin" | "symbol" | "identifiers">> = {};
    const isinSeen = hit.identifiers?.isinSeen;
    if (isin && !hit.isin) {
      patch.isin = isin;
      if (seenOn) patch.identifiers = { ...hit.identifiers, isinSeen: seenOn };
    } else if (isin && hit.isin && seenOn) {
      if (hit.isin.toUpperCase() === isin) {
        if (isinSeen !== undefined && seenOn > isinSeen) patch.identifiers = { ...hit.identifiers, isinSeen: seenOn };
      } else if (isinSeen !== undefined && (seenOn > isinSeen || (seenOn === isinSeen && isin > hit.isin.toUpperCase())) && (how === "exact" || hit.isin.slice(0, 3).toUpperCase() === isin.slice(0, 3))) {
        // the same day on both: the greater ISIN, so the result does not depend on which file came first
        // later evidence prints another ISIN: the security's current one; the earlier is kept as an alias. An instrument
        // with no date for its ISIN (made before this rule) keeps the one it has
        await repo.saveAlias(db, source, hit.isin, hit.id);
        patch.isin = isin;
        patch.identifiers = { ...hit.identifiers, isinSeen: seenOn };
      }
    }
    if (symbol && !hit.symbol) patch.symbol = symbol;
    const updated = Object.keys(patch).length ? await repo.updateInstrument(db, hit.id, patch) : hit;
    for (const raw of [symbol, name]) if (raw) await repo.saveAlias(db, source, raw, hit.id);
    // a fund the app took for an exchange-traded one from its ISIN is a fund once a file says so
    return defaults.fundEvidence ? rekindAsFund(db, updated) : updated;
  };

  if (isin) {
    const hit = await db.query.instruments.findFirst({ where: eq(instruments.isin, isin) });
    if (hit) return remember(hit);
    // a share re-issued under a new ISIN at a face-value split or consolidation keeps its issuer code and class (the first
    // nine characters) and gets a new serial: the one share the ledger knows under the old ISIN is that share. It keeps its
    // ISIN; the new one is learned as an alias, so the next import is a direct hit
    if (/^INE/.test(isin) && isin.slice(7, 9) === "01") {
      const prefix = isin.slice(0, 9);
      const same = (await repo.listInstruments(db)).filter((i) => i.isin && i.isin !== isin && i.isin.startsWith(prefix) && (i.kind === "equity" || i.kind === "etf"));
      if (same.length === 1) {
        await repo.saveAlias(db, source, isin, same[0]!.id);
        return remember(same[0]!);
      }
    }
  }
  // A deposit is the same deposit whatever symbol a parser derived for it: match on the bank's number.
  const printedRef = defaults.identifiers?.reference;
  if (printedRef && (defaults.kind === "fd" || defaults.kind === "bond" || defaults.kind === "sdi")) {
    const same = (await repo.listInstruments(db)).filter((i) => (i.kind === "fd" || i.kind === "bond" || i.kind === "sdi") && !!i.identifiers?.reference && referenceMatches(i.identifiers.reference, printedRef));
    // a renewal chain books one holding per term under the same number: the term the printed start date falls in
    const start = defaults.identifiers?.startDate;
    const hit = (start ? same.find((i) => (i.identifiers?.startDate ?? "") <= start && start < (i.identifiers?.maturityDate ?? "9999")) : undefined) ?? same.at(-1) ?? same[0];
    if (hit) return remember(hit);
  }
  if (symbol) {
    const hit = pickMatch(await bySymbol(db, symbol), defaults);
    if (hit) return remember(hit, "symbol");
  }
  for (const raw of [isin, symbol, name]) {
    if (!raw) continue;
    const id = await repo.resolveAlias(db, source, raw);
    if (!id) continue;
    const hit = await repo.getInstrument(db, id);
    // An alias learned from a name points at the row that name meant last time; a different ISIN now means a different security.
    // an ISIN learned as an alias is that security's earlier (or later) ISIN, never a different security
    if (hit && (raw === isin || !isinConflict(hit, isin))) return remember(hit);
  }
  if (name) {
    const hit = pickMatch(await byName(db, name), defaults, isin);
    if (hit) return remember(hit, "name");
  }
  // a listed company's name written out where only its ISIN and name are printed (a depository statement): "SAMPLE MOTORS
  // LIMITED" is the share an import knew as SAMPLEMOTORS without an ISIN. Only a share without an ISIN of its own matches,
  // and it learns this one
  const spelled = isin && /^INE/.test(isin) && isin.slice(7, 9) === "01" && name ? symbolSpelledBy(name) : null;
  if (spelled) {
    const hit = (await bySymbol(db, spelled)).find((i) => (i.kind === "equity" || i.kind === "etf") && !i.isin && i.currency === defaults.currency);
    if (hit) return remember(hit, "name");
  }

  // a fund is what its name says it holds: gold, debt, else shares
  const named = (defaults.kind === "mf" || defaults.kind === "etf") && defaults.assetClass === "equity" ? fundClassFromNames([symbol, name]) : null;
  const created = await repo.createInstrument(db, {
    kind: defaults.kind,
    name: name ?? symbol ?? isin ?? "Unknown instrument",
    symbol: symbol ?? null,
    isin: isin ?? null,
    exchange: defaults.exchange ?? null,
    currency: defaults.currency,
    assetClass: named?.assetClass ?? defaults.assetClass,
    geography: defaults.geography,
    liquidity: defaults.liquidity ?? (defaults.kind === "option_grant" ? "illiquid" : "liquid"),
    subClass: defaults.subClass ?? named?.subClass ?? null,
    manualValued: defaults.manualValued ?? false,
    priceSource: defaults.priceSource ?? null,
    identifiers: { ...(defaults.identifiers ?? {}), ...(isin && seenOn ? { isinSeen: seenOn } : {}) },
  });
  return remember(created);
}

/**
 * Whether the user set this instrument's kind: they made it by hand (instrument.create) or changed its kind (instrument.update),
 * a decision about its ISIN, applied or waiting for a replay. The evidence in a file never overrides that.
 */
async function kindSetByHand(db: Db, i: Instrument): Promise<boolean> {
  const isin = i.isin?.trim().toUpperCase();
  if (!isin) return true;
  for (const d of await repo.listDecisions(db)) {
    const p = d.payload as { isin?: unknown; instrument?: { isin?: unknown }; patch?: { kind?: unknown } } | null;
    if (d.kind === "instrument.create" && typeof p?.isin === "string" && p.isin.trim().toUpperCase() === isin) return true;
    if (d.kind === "instrument.update" && p?.patch?.kind !== undefined && typeof p.instrument?.isin === "string" && p.instrument.isin.trim().toUpperCase() === isin) return true;
  }
  return false;
}

/**
 * An instrument made as an exchange-traded fund because its fund ISIN (INF…) was met on an exchange's statement becomes a fund
 * (kind mf, priced by its NAV, no exchange) when a file says it is one (`ResolveDefaults.fundEvidence`), unless the user set its
 * kind. Its exchange prices go, and what the refresh remembers of fetching them, so the next refresh takes its NAV history in
 * full (as a hand change of the feed does). The kind then follows the evidence, not the order the files came in.
 */
export async function rekindAsFund(db: Db, i: Instrument): Promise<Instrument> {
  if (i.kind !== "etf" || !i.isin?.trim().toUpperCase().startsWith("INF") || (await kindSetByHand(db, i))) return i;
  const after = await repo.updateInstrument(db, i.id, { kind: "mf", exchange: null });
  if (refetchAfterEdit(i, after)) {
    await clearFeedPrices(db, i.id);
    const settings = await getMarketSettings(db);
    const drop = (m: Record<string, string> | undefined) => (m ? Object.fromEntries(Object.entries(m).filter(([k]) => k !== i.id)) : m);
    await repo.setSetting(db, MARKET_SETTINGS_KEY, { ...settings, backfilled: drop(settings.backfilled), eventsFrom: drop(settings.eventsFrom), incompleteHistory: drop(settings.incompleteHistory) });
  }
  return after;
}

/**
 * Funds already in the database that the app took for exchange-traded ones (by an older version, or from a depository statement read
 * before the broker's fund tradebook): each with evidence on the ledger that it is a fund becomes one (`rekindAsFund`): a scheme
 * name with a plan or an option, a row of the broker's MF segment, or a row of a fund statement. Idempotent.
 */
export async function rekindFundsFromEvidence(db: Db): Promise<string[]> {
  const candidates = (await repo.listInstruments(db)).filter((i) => i.kind === "etf" && i.isin?.trim().toUpperCase().startsWith("INF"));
  if (candidates.length === 0) return [];
  const fundSources = new Set(["cams_cas", "zerodha_coin"]);
  const sourceOf = new Map((await repo.listImportBatches(db)).map((b) => [b.id, b.source]));
  const evidenced = new Set<string>();
  for (const t of await repo.allTransactions(db)) {
    if (!t.instrumentId) continue;
    const raw = (t.raw as Record<string, unknown> | null) ?? {};
    const source = t.importBatchId ? sourceOf.get(t.importBatchId) : undefined;
    if ((typeof raw.segment === "string" && raw.segment.toUpperCase() === "MF") || (source !== undefined && fundSources.has(source))) evidenced.add(t.instrumentId);
  }
  const out: string[] = [];
  for (const i of candidates) {
    if (!evidenced.has(i.id) && !namesFundScheme(i)) continue;
    const after = await rekindAsFund(db, i);
    if (after.kind !== i.kind) out.push(i.id);
  }
  return out;
}

export interface ResolveAllOptions extends ResolveOptions {
  /** Extra facts per ref (e.g. the Zerodha segment from a row's raw) feeding `defaultsForParser`. */
  hintFor?: (ref: InstrumentRef) => ResolveHint;
  /** The last day the file shows each ref on (see `ResolveOptions.seenOn`). */
  seenOnFor?: (ref: InstrumentRef) => IsoDate | undefined;
}

/** Resolve every ref a parser saw; keys are `refKey(ref)`. Aliases go under the parser's family source. */
export async function resolveInstruments(db: Db, refs: readonly InstrumentRef[], parserId: string, opts: ResolveAllOptions = {}): Promise<Map<string, Instrument>> {
  const source = opts.source ?? aliasSourceFor(parserId);
  const out = new Map<string, Instrument>();
  for (const ref of refs) {
    const key = refKey(ref);
    if (out.has(key)) continue;
    // Facts the parser attached to the ref (InstrumentSeen) feed the defaults; per-row hints from the caller refine them.
    const seen = ref as InstrumentSeen;
    const hint: ResolveHint = {
      ...(ref.isin ? { isin: ref.isin } : {}),
      ...(ref.symbol ? { symbol: ref.symbol } : {}),
      ...(ref.name ? { name: ref.name } : {}),
      ...(seen.kind ? { kind: seen.kind } : {}),
      ...(seen.currency ? { currency: seen.currency } : {}),
      ...(seen.terms ? { terms: seen.terms } : {}),
      ...(opts.hintFor?.(ref) ?? {}),
    };
    const seenOn = opts.seenOnFor?.(ref) ?? opts.seenOn;
    out.set(key, await resolveInstrument(db, ref, defaultsForParser(parserId, hint), { source, ...(seenOn ? { seenOn } : {}) }));
  }
  return out;
}

/**
 * Sync lookup for `commitImport({ instrumentIdFor })` / `toNewTransactions`. Indexes
 * every identifier of every resolved instrument, so a symbol-only ref (ledger
 * dividend line) finds the instrument the tradebook resolved by ISIN.
 */
export function instrumentIdLookup(resolved: ReadonlyMap<string, Instrument>): (ref: InstrumentRef) => string | null {
  const index = new Map<string, string>();
  for (const [key, inst] of resolved) {
    index.set(key, inst.id);
    if (inst.isin) index.set(`isin:${inst.isin.toUpperCase()}`, inst.id);
    if (inst.symbol) index.set(`symbol:${inst.symbol.toUpperCase()}`, inst.id);
    index.set(`name:${inst.name.trim().toLowerCase()}`, inst.id);
  }
  return (ref) => {
    const direct = index.get(refKey(ref));
    if (direct) return direct;
    if (ref.isin) {
      const id = index.get(`isin:${ref.isin.trim().toUpperCase()}`);
      if (id) return id;
    }
    if (ref.symbol) {
      const id = index.get(`symbol:${ref.symbol.trim().toUpperCase()}`);
      if (id) return id;
    }
    if (ref.name) {
      const id = index.get(`name:${ref.name.trim().toLowerCase()}`);
      if (id) return id;
    }
    return null;
  };
}

export { refKey };
