// The Sources page: every source of the import plan, where it stands, what was imported for it and what may be missing;
// and every format the app reads. Built from the data on every call; nothing here writes. No DOM.

import type { Db } from "@/core/db/drizzle";
import type { Account, ImportBatch, Transaction } from "@/core/db/schema";
import { today, type IsoDate } from "@/core/model/dates";
import type { AccountType } from "@/core/model/enums";
import * as repo from "@/core/repo";
import { PARSERS } from "@/core/importers/bespoke/registry";
import { BUILTIN_PRESETS, type PresetConfidence } from "@/core/importers/presets";
import { DERIVED_BATCH_SOURCES } from "@/core/importers/derived";
import { printedSpan } from "@/core/importers/fileCovers";
import { READER_GUIDES } from "@/core/importers/readerGuides";
import { writtenByApp } from "@/core/transfers/coverage";
import { PLAN_SOURCES, guideById, sourceForAccount, statementGuideFor } from "./catalogue";
import { sourceDue, type ActivityEvidence, type SourceDue } from "./due";
import { batchNamesSource, readItems, sourceState } from "./items";
import { itemState, sourceStage, worstDue, type SourceStage } from "./stage";
import { loadAccepted } from "./state";
import type { PlanGroup, PlanSource } from "./types";
import { HAND_STATEMENT_SOURCE } from "@/core/importers/opening";
import { labelsOf } from "./lazyText";
import { t, type StringKey } from "@/strings";

// -- Groups ---------------------------------------------------------------------------------------------------------------

export type SourceGroupId = "banks" | "indian" | "bonds" | "fds" | "retirement" | "cards" | "us" | "gold" | "property";

/** The groups in the order the pages list them, each with the key of its name. */
const SOURCE_GROUP_KEY: Record<SourceGroupId, StringKey> = {
  banks: "reconcile.sources.groups.banks",
  indian: "reconcile.sources.groups.indian",
  bonds: "reconcile.sources.groups.bonds",
  fds: "reconcile.sources.groups.fds",
  retirement: "reconcile.sources.groups.retirement",
  cards: "reconcile.sources.groups.cards",
  us: "reconcile.sources.groups.us",
  gold: "reconcile.sources.groups.gold",
  property: "reconcile.sources.groups.property",
};

/** Each group's name is asked for when it is read, never when this module loads. */
export const SOURCE_GROUPS: readonly { id: SourceGroupId; readonly label: string }[] = (Object.keys(SOURCE_GROUP_KEY) as SourceGroupId[]).map((id) => ({
  id,
  get label() {
    return t(SOURCE_GROUP_KEY[id]);
  },
}));

const PLAN_GROUP_TO_SOURCE_GROUP: Record<Exclude<PlanGroup, "fixed_income">, SourceGroupId> = {
  banks: "banks",
  broker: "indian",
  mf: "indian",
  checkpoints: "indian",
  retirement: "retirement",
  cards: "cards",
  us: "us",
  gold: "gold",
};

/** The catalogue's fixed income splits by the account it goes into: a bond platform's bonds, a deposit platform's FDs. */
export function sourceGroupOf(s: Pick<PlanSource, "group" | "accountType">): SourceGroupId {
  if (s.group === "fixed_income") return s.accountType === "bond_platform" ? "bonds" : "fds";
  return PLAN_GROUP_TO_SOURCE_GROUP[s.group];
}

function groupOfAccountType(t: AccountType): SourceGroupId {
  switch (t) {
    case "bank":
      return "banks";
    case "broker":
    case "mf_folio_set":
      return "indian";
    case "bond_platform":
      return "bonds";
    case "fd_platform":
      return "fds";
    case "epf":
    case "ppf":
    case "nps":
      return "retirement";
    case "credit_card":
      return "cards";
    case "esop_plan":
      return "us";
    case "physical":
      return "gold";
    case "property":
      return "property";
  }
}

// -- Overview -------------------------------------------------------------------------------------------------------------

/** A source's stage as the page names it. "by_hand": in, with no statement imported (its rows or balances were typed in). */
export type SourceStatus = "imported" | "by_hand" | "partly" | "account_only" | "hinted" | "unused";

const SOURCE_STATUS_KEY: Record<SourceStatus, StringKey> = {
  imported: "reconcile.sources.status.imported",
  by_hand: "reconcile.sources.status.byHand",
  partly: "reconcile.sources.status.partly",
  account_only: "reconcile.sources.status.accountOnly",
  hinted: "reconcile.sources.status.hinted",
  unused: "reconcile.sources.status.unused",
};

/** Where a source stands, as the pages say it. */
export const sourceStatusLabel = (status: SourceStatus): string => t(SOURCE_STATUS_KEY[status]);

/** The same as a map, for code that reads it as one: each label is asked for when it is read. */
export const SOURCE_STATUS_LABELS: Record<SourceStatus, string> = labelsOf(SOURCE_STATUS_KEY);

function statusOf(stage: SourceStage, files: number): SourceStatus {
  if (stage.s === "in") return files > 0 ? "imported" : "by_hand";
  return stage.s === "cash_only" ? "partly" : stage.s;
}

export interface SourceFile {
  batchId: string;
  filename: string;
  /** The parser or mapper that read it (`import_batches.source`). */
  parser: string;
  accountId: string | null;
  importedAt: string;
  /** The statement's own period, else its rows' (or printed balances') first and last dates; null when it holds nothing dated. */
  from: IsoDate | null;
  to: IsoDate | null;
}

/**
 * A stretch that may be missing: a hole between statements, as To settle finds it, of an account whose document
 * comes out every month. A month with no rows is a quiet month, not a gap.
 */
export interface SourceGap {
  kind: "statement";
  from: IsoDate;
  to: IsoDate;
  /** "Jan–May 2020", "Nov 2019–Feb 2020", "3 Jan 2020 to 4 Feb 2020". */
  label: string;
}

export interface SourceAccount {
  id: string;
  institution: string;
  name: string;
  type: AccountType;
  status: Account["status"];
  /** Rows the user brought in (a statement or a hand entry), not ones the app wrote. */
  rows: number;
  from: IsoDate | null;
  to: IsoDate | null;
  /** Whether its statements print balances. */
  balances: boolean;
  gaps: SourceGap[];
  /** Gap spans beyond those listed. */
  moreGaps: number;
}

export interface SourceRow {
  id: string;
  institution: string;
  title: string;
  group: SourceGroupId;
  importOrder: number | null;
  stage: SourceStage;
  status: SourceStatus;
  /** The app accounts it matched. */
  accounts: SourceAccount[];
  /** When there is none: the account it should go into, from its guides. */
  intendedAccount: { label: string; type: AccountType } | null;
  /** The type its account is created as. */
  accountType: AccountType;
  files: SourceFile[];
  /** Over every matched account's rows. */
  from: IsoDate | null;
  to: IsoDate | null;
  /** DocumentGuide ids, the main document first. */
  guides: string[];
  /** Open To settle items (not accepted, not the plan entry itself) about its accounts or the source. */
  openItems: number;
  /**
   * When its recurring statements are next out: the worst of its active accounts, each by its own files, leaving out one whose
   * missing statements the user accepted. Null when none recurs, or no account is left to ask about.
   */
  due: SourceDue | null;
  /** The account `due` is about; null when there is none, or it has no account of its own. */
  dueAccountId: string | null;
}

export interface SourceGroup {
  id: SourceGroupId;
  label: string;
  sources: SourceRow[];
}

export interface SourcesOverview {
  groups: SourceGroup[];
  /** `due`: sources with a statement due or overdue. */
  totals: Record<SourceStatus, number> & { sources: number; due: number };
}

/** Gap spans listed per account; the rest are counted. */
export const MAX_GAPS = 6;

/** The account whose missing statements a To settle item is about ("statements end on", "no statement imported"), by its id. */
const statementsMissingOf = (itemId: string): string | null => /^gap:(?:behind|none):(.+)$/.exec(itemId)?.[1] ?? null;

/** Whether a batch is this source's: its account is the source's, or its parser id or file name names the source and its own account's source does not. */
function batchIsFor(b: ImportBatch, s: PlanSource, accountSource: Map<string, PlanSource | null>, mine: ReadonlySet<string>): boolean {
  if (DERIVED_BATCH_SOURCES.has(b.source)) return false;
  if (b.accountId !== null && mine.has(b.accountId)) return true;
  // an HDFC card statement in the card's account names HDFC too: it is the card's, not the bank's (the rule To settle uses)
  return batchNamesSource(b, s, (id) => accountSource.get(id) ?? null);
}

const TRADEBOOK_EQUITY = "zerodha-tradebook-equity";
const TRADEBOOK_FUNDS = "zerodha-tradebook-mf";

/**
 * The guides a Zerodha tradebook file counts for. One reader reads the equity tradebook and the fund (MF segment) one,
 * so the file is told by its rows: the segment each prints ("MF" is the fund tradebook's, any other the equity one's), else the
 * kind of instrument it was read as (a fund, or not). A file with rows of both, a row neither tells, or no row that tells
 * counts for both: it may be either.
 */
export function tradebookGuides(rows: readonly Transaction[], kindOf: ReadonlyMap<string, string>): string[] {
  const seen = new Set<string>();
  for (const t of rows) {
    const segment = (t.raw as Record<string, unknown> | null)?.segment;
    const kind = t.instrumentId !== null ? kindOf.get(t.instrumentId) : undefined;
    if (typeof segment === "string" && segment.trim() !== "") seen.add(segment.trim().toUpperCase() === "MF" ? TRADEBOOK_FUNDS : TRADEBOOK_EQUITY);
    else if (kind !== undefined) seen.add(kind === "mf" ? TRADEBOOK_FUNDS : TRADEBOOK_EQUITY);
    else return [TRADEBOOK_EQUITY, TRADEBOOK_FUNDS];
  }
  return seen.size === 1 ? [...seen] : [TRADEBOOK_EQUITY, TRADEBOOK_FUNDS];
}

/**
 * Every source the app knows, grouped, with where it stands and what came in for it. `withOpenItems: false` skips working out
 * To settle where only the files and dates matter: open item counts and statement holes come out empty, and a source known
 * only from payments to it comes out unused. It is worked out all the same when the user accepted an account's missing
 * statements: whether that still holds changes what is due.
 */
export async function sourcesOverview(db: Db, asOf: IsoDate = today(), opts: { withOpenItems?: boolean } = {}): Promise<SourcesOverview> {
  const accepted = await loadAccepted(db);
  const read = opts.withOpenItems !== false || Object.keys(accepted).some((id) => statementsMissingOf(id) !== null) ? await readItems(db, asOf) : null;
  const produced = opts.withOpenItems === false ? [] : read!.items;
  // accounts whose missing statements the user accepted, while that still stands
  const leftOut = new Set((read?.items ?? []).filter((i) => itemState(i, accepted[i.id]).s === "accepted").flatMap((i) => statementsMissingOf(i.id) ?? []));
  const [accounts, txns, checkpoints, batches, instruments] = await Promise.all([
    repo.listAccounts(db),
    repo.allTransactions(db),
    repo.allCheckpoints(db),
    repo.listImportBatches(db),
    repo.listInstruments(db),
  ]);
  const kindOf = new Map(instruments.map((i) => [i.id, i.kind as string]));
  const holdingCheckpoints = new Set(checkpoints.filter((c) => c.kind === "holding").map((c) => c.accountId));
  const handBalances = new Set(checkpoints.filter((c) => c.kind === "balance" && c.source === HAND_STATEMENT_SOURCE).map((c) => c.accountId));
  const accountSource = new Map(accounts.map((a) => [a.id, sourceForAccount(a)]));
  const rowsByAccount = new Map<string, Transaction[]>();
  const rowsByBatch = new Map<string, IsoDate[]>();
  const tradebookRows = new Map<string, Transaction[]>();
  const tradebookBatches = new Set(batches.filter((b) => b.source === "zerodha_tradebook").map((b) => b.id));
  for (const t of txns) {
    if (t.importBatchId) rowsByBatch.set(t.importBatchId, [...(rowsByBatch.get(t.importBatchId) ?? []), t.tradeDate]);
    if (t.importBatchId && tradebookBatches.has(t.importBatchId) && !writtenByApp(t)) tradebookRows.set(t.importBatchId, [...(tradebookRows.get(t.importBatchId) ?? []), t]);
    if (writtenByApp(t)) continue;
    rowsByAccount.set(t.accountId, [...(rowsByAccount.get(t.accountId) ?? []), t]);
  }
  const checkpointsByBatch = new Map<string, IsoDate[]>();
  const balanced = new Set<string>();
  for (const c of checkpoints) {
    if (c.importBatchId) checkpointsByBatch.set(c.importBatchId, [...(checkpointsByBatch.get(c.importBatchId) ?? []), c.date]);
    if (c.kind === "balance") balanced.add(c.accountId);
  }
  const open = produced.filter((i) => i.kind !== "plan" && itemState(i, accepted[i.id]).s !== "accepted");
  // statement holes as To settle finds them, accepted or not: they are what the statements leave out
  const holes = new Map<string, SourceGap[]>();
  for (const i of produced) {
    if (!i.id.startsWith("gap:hole:") || !i.accountId) continue;
    const s = i.settlers[0];
    if (!s?.from || !s.to) continue;
    holes.set(i.accountId, [...(holes.get(i.accountId) ?? []), { kind: "statement", from: s.from, to: s.to, label: t("reconcile.settle.period.fromTo", { from: s.from, to: s.to }) }]);
  }

  const sourceAccount = (a: Account): SourceAccount => {
    const rows = rowsByAccount.get(a.id) ?? [];
    const dates = rows.map((t) => t.tradeDate).sort();
    const balances = balanced.has(a.id);
    // missing statements are shown only for an account whose document comes out every month, and only the holes To settle
    // finds on evidence: a month with no rows is a quiet month
    const monthly = guideById(statementGuideFor(a)).cadence?.every === "month";
    const gaps = monthly ? [...(holes.get(a.id) ?? [])].sort((x, y) => x.from.localeCompare(y.from)) : [];
    return {
      id: a.id,
      institution: a.institution,
      name: a.name,
      type: a.type,
      status: a.status,
      rows: rows.length,
      from: dates[0] ?? null,
      to: dates.at(-1) ?? null,
      balances,
      gaps: gaps.slice(0, MAX_GAPS),
      moreGaps: Math.max(0, gaps.length - MAX_GAPS),
    };
  };

  const ordered = PLAN_SOURCES.map((s, k) => ({ s, k }))
    .filter(({ s }) => !s.hidden)
    .sort((x, y) => (x.s.importOrder ?? Number.MAX_SAFE_INTEGER) - (y.s.importOrder ?? Number.MAX_SAFE_INTEGER) || x.k - y.k)
    .map(({ s }) => s);

  const byGroup = new Map<SourceGroupId, SourceRow[]>();
  const totals: SourcesOverview["totals"] = { imported: 0, by_hand: 0, partly: 0, account_only: 0, hinted: 0, unused: 0, sources: 0, due: 0 };
  for (const s of ordered) {
    const mine = accounts.filter((a) => accountSource.get(a.id)?.id === s.id);
    const mineIds = new Set(mine.map((a) => a.id));
    const files: SourceFile[] = batches
      .filter((b) => batchIsFor(b, s, accountSource, mineIds))
      .map((b) => {
        // what the file says it covers (a statement printing "to 21 December" is covered to then, though its last row is
        // in May), ending no later than the day the file is from
        const dates = [...(rowsByBatch.get(b.id) ?? []), ...(checkpointsByBatch.get(b.id) ?? [])].sort();
        const period = printedSpan(b, dates.at(-1) ?? null);
        return { batchId: b.id, filename: b.filename, parser: b.source, accountId: b.accountId, importedAt: b.importedAt, from: period?.from ?? dates[0] ?? null, to: period?.to ?? dates.at(-1) ?? null };
      })
      .sort((x, y) => (x.from ?? "").localeCompare(y.from ?? "") || x.filename.localeCompare(y.filename));
    const shown = mine.map(sourceAccount);
    const froms = shown.map((a) => a.from).filter((d): d is IsoDate => d !== null).sort();
    const tos = shown.map((a) => a.to).filter((d): d is IsoDate => d !== null).sort();
    let intendedAccount: SourceRow["intendedAccount"] = null;
    if (mine.length === 0) {
      const g = s.guides.map(guideById).find((x) => x.account);
      intendedAccount = g ? { label: g.account!, type: g.accountType ?? s.accountType } : null;
    }
    // each document by its own files (a tradebook downloaded yesterday says nothing of the tax report): a file counts for
    // the guide its reader belongs to; a file no guide's reader read (a mapped table) counts for every guide; a file another
    // source's document is read by (a depository statement kept in the broker's account) counts for none of this source's
    // (the tradebook's reader reads both of Zerodha's segments: such a file counts for the guide its rows are of)
    const ownGuides = (f: SourceFile): readonly string[] | null | undefined => {
      const gs = f.parser === "zerodha_tradebook" ? tradebookGuides(tradebookRows.get(f.batchId) ?? [], kindOf) : READER_GUIDES[f.parser] === undefined ? undefined : [READER_GUIDES[f.parser]!];
      if (gs === undefined) return null;
      const mine = gs.filter((g) => s.guides.includes(g));
      return mine.length > 0 ? mine : undefined;
    };
    // a statement comes per account: one downloaded for the savings account says nothing of the salary account
    const dueOf = (a: Account | null): SourceDue | null => {
      // a file in no account of the source (a depository statement kept in the broker's) speaks for each of them
      const own = files.filter((f) => a === null || f.accountId === a.id || f.accountId === null || !mineIds.has(f.accountId));
      const inOthers = files.filter((f) => !own.includes(f));
      // a document that goes into another account of the source is not asked for in this one, unless it is this account's own
      const guides = s.guides.filter((g) => a === null || g === statementGuideFor(a) || own.some((f) => ownGuides(f)?.includes(g)) || !inOthers.some((f) => ownGuides(f)?.includes(g)));
      const fileEnds = own.filter((f) => ownGuides(f) !== undefined).map((f) => f.to).filter((d): d is IsoDate => d !== null).sort();
      const endsOf = new Map<string, IsoDate>();
      let unplaced: IsoDate | null = null;
      for (const f of own) {
        const gs = ownGuides(f);
        if (f.to === null || gs === undefined) continue;
        if (gs !== null) {
          for (const g of gs) if (!endsOf.has(g) || f.to > endsOf.get(g)!) endsOf.set(g, f.to);
        } else if (unplaced === null || f.to > unplaced) unplaced = f.to;
      }
      const coveredByGuide: Record<string, IsoDate> = {};
      for (const [g, to] of endsOf) coveredByGuide[g] = unplaced !== null && unplaced > to ? unplaced : to;
      // a document issued only on activity (a card's bill, the depository's monthly statement) reads what happened in the
      // accounts it is about: this one, and those outside the source its files went into (a depository statement kept in the broker's)
      const activity: Record<string, ActivityEvidence> = {};
      for (const id of guides) {
        if (!guideById(id).cadence?.activityOnly) continue;
        const about = new Set([...(a ? [a.id] : []), ...own.map((f) => f.accountId).filter((x): x is string => x !== null)]);
        activity[id] = { rows: txns.filter((t) => about.has(t.accountId)), balances: checkpoints.filter((c) => c.kind === "balance" && about.has(c.accountId)) };
      }
      const lastRow = a ? shown.find((x) => x.id === a.id)!.to : null;
      return sourceDue({ guides: guides.map(guideById), lastCovered: fileEnds.at(-1) ?? lastRow, coveredByGuide, activity, closed: false }, asOf);
    };
    const asked: (Account | null)[] = mine.length === 0 ? [null] : mine.filter((a) => a.status === "active" && !leftOut.has(a.id));
    const worst = worstDue(
      asked.flatMap((a) => {
        const d = dueOf(a);
        return d ? [{ due: d, accountId: a?.id ?? null }] : [];
      }),
    );
    const due = worst?.due ?? null;
    const state = sourceState({ accounts, txns }, batches, holdingCheckpoints, s, handBalances);
    const inPayments = read?.stages.get(s.id);
    const stage = sourceStage(s, { state, seen: inPayments?.s === "hinted" ? inPayments : null, due });
    const row: SourceRow = {
      id: s.id,
      institution: s.institution,
      title: s.title,
      group: sourceGroupOf(s),
      importOrder: s.importOrder,
      stage,
      status: statusOf(stage, files.length),
      accounts: shown,
      intendedAccount,
      accountType: s.accountType,
      files,
      from: froms[0] ?? null,
      to: tos.at(-1) ?? null,
      guides: [...s.guides],
      openItems: open.filter((i) => i.sourceId === s.id || (i.accountId !== undefined && mineIds.has(i.accountId))).length,
      due,
      dueAccountId: worst?.accountId ?? null,
    };
    const status = row.status;
    byGroup.set(row.group, [...(byGroup.get(row.group) ?? []), row]);
    totals[status]++;
    totals.sources++;
    if (due?.status === "due" || due?.status === "overdue") totals.due++;
  }
  return { groups: SOURCE_GROUPS.filter((g) => byGroup.has(g.id)).map((g) => ({ ...g, sources: byGroup.get(g.id)! })), totals };
}

/** The sources with a statement due or overdue on `asOf`, overdue first, then by due date (the dashboard's count). */
export async function statementsDue(db: Db, asOf: IsoDate = today()): Promise<SourceRow[]> {
  const o = await sourcesOverview(db, asOf, { withOpenItems: false });
  return dueNow(o);
}

/** An overview's sources with a statement due or overdue, overdue first, then by due date. */
export function dueNow(o: SourcesOverview): SourceRow[] {
  return o.groups
    .flatMap((g) => g.sources)
    .filter((s) => s.due?.status === "due" || s.due?.status === "overdue")
    .sort((a, b) => (a.due!.status === b.due!.status ? 0 : a.due!.status === "overdue" ? -1 : 1) || a.due!.nextDue!.localeCompare(b.due!.nextDue!));
}

// -- What the app reads ---------------------------------------------------------------------------------------------------

export type ReadFormat = "CSV" | "XLSX" | "XLS" | "PDF";

export interface Reader {
  id: string;
  label: string;
  /** A parser built for one institution's file; a column-mapper preset (a known layout); the generic mapper itself. */
  kind: "parser" | "preset" | "mapper";
  accountTypes: AccountType[];
  formats: ReadFormat[];
  /** Presets only: built from a real export, or a guess still to confirm. */
  confidence?: PresetConfidence;
}

export interface ReaderGroup {
  id: SourceGroupId | "any";
  label: string;
  readers: Reader[];
}

/** The file types each parser reads (what its detect accepts). A parser missing here reads a table: CSV or XLSX. */
const PARSER_FORMATS: Readonly<Record<string, ReadFormat[]>> = {
  zerodha_tradebook: ["CSV", "XLSX"],
  zerodha_ledger: ["XLSX", "CSV"],
  zerodha_coin: ["CSV", "XLSX"],
  zerodha_taxpnl: ["XLSX"],
  cams_cas: ["PDF"],
  nsdl_cdsl_cas: ["PDF"],
  indmoney_us_stocks: ["CSV", "XLSX"],
  indmoney_us_trades: ["XLSX", "CSV"],
  equitylist_grants: ["CSV", "XLSX"],
  axis_relationship: ["PDF", "XLS"],
  hdfc_fd_summary: ["PDF"],
  stable_bonds_report: ["XLSX"],
  fixed_income_holdings: ["CSV", "XLSX"],
  epfo_passbook: ["XLS", "PDF"],
  nps_protean_statement: ["CSV", "PDF"],
};

/** Where a parser is listed when its first account type would place it wrongly. */
const PARSER_GROUP: Readonly<Record<string, SourceGroupId>> = {
  indmoney_us_stocks: "us",
  indmoney_us_trades: "us",
  stable_bonds_report: "bonds",
  hdfc_fd_summary: "fds",
  fixed_income_holdings: "fds",
};

/** Every parser and column-mapper preset, grouped like the sources, then the generic mapper. */
export function whatTheAppReads(): ReaderGroup[] {
  const by = new Map<SourceGroupId, Reader[]>();
  const add = (g: SourceGroupId, r: Reader) => by.set(g, [...(by.get(g) ?? []), r]);
  for (const p of PARSERS) {
    add(PARSER_GROUP[p.id] ?? groupOfAccountType(p.accountTypes[0]!), { id: p.id, label: p.label, kind: "parser", accountTypes: [...p.accountTypes], formats: PARSER_FORMATS[p.id] ?? ["CSV", "XLSX"] });
  }
  for (const p of BUILTIN_PRESETS) {
    add(groupOfAccountType(p.accountType), { id: p.id, label: p.label, kind: "preset", accountTypes: [p.accountType], formats: /\bpdf\b/i.test(p.id) || /\(PDF\)/.test(p.label) ? ["PDF"] : ["CSV", "XLSX", "XLS"], confidence: p.confidence });
  }
  const groups: ReaderGroup[] = SOURCE_GROUPS.filter((g) => by.has(g.id)).map((g) => ({ id: g.id, label: g.label, readers: by.get(g.id)! }));
  groups.push({
    id: "any",
    label: t("reconcile.sources.groups.any"),
    readers: [
      {
        id: "generic",
        label: t("reconcile.sources.ownLayout"),
        kind: "mapper",
        accountTypes: [],
        formats: ["CSV", "XLSX", "XLS", "PDF"],
      },
    ],
  });
  return groups;
}
