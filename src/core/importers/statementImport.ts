// One statement file into one account, the way the Import page commits a pick: the page, the folder import and the
// rebuild. What
// it does for one file, this does, in the same order — resolve instruments, skip or supersede a summary report by period,
// write rows, balances and holdings; then the follow-ups (`afterStatements`), once per pick on the page and once per
// file in the folder import: deposits, a statement's own differences (after every import), reported income, redemptions,
// reconstruction, cashless accounts, bond prices, the automatic steps after an import,
// and the saved decisions the file lets through. The Import page commits through these two as well: one implementation.
//
// The caller holds the ledger lock (src/core/ledgerLock.ts). Pure TS: the file's bytes come in, the archive is a callback.

import { cardFactsParam } from "./cards/facts";
import type { Db } from "@/core/db/drizzle";
import { settlePaidOut } from "@/core/fixedincome/paidOut";
import { attributeInterestPaidToBank } from "@/core/fixedincome/payouts";
import { printedPeriod } from "@/core/importers/generic/period";
import type { Account, ImportBatch, ImportPreset } from "@/core/db/schema";
import { isStatementPriced, rebuildStatementPrices } from "@/core/market/statementPrices";
import { applyPrintedTerms, isFixedIncomeKind, linkLateBookingsDetailed, priceBondsFromEvidence, rebuildAccrualPrices } from "@/core/fixedincome";
import { rebuildBondsOf } from "@/core/fixedincome/book";
import { attributeReportedIncome } from "@/core/income";
import { balanceCashlessAccounts } from "@/core/holdings/cashless";
import { reconstructAfterLedgerChange, reconstructHoldings, reconstructSharingBrokers } from "@/core/holdings/reconstruct";
import { bookBondRedemptions } from "@/core/holdings/redemptions";
import { linkFolioMoneyWithBank, linkMaturitiesPaidToBank, linkOvernightFoliosWithBroker, linkPensionContributionsWithBank, matureTreasuryBills, settleOvernight, settleRedemptionsPaidToBank } from "@/core/holdings/settlement";
import { absentFromSnapshot } from "@/core/holdings/snapshot";
import { today, type IsoDate } from "@/core/model/dates";
import { ZERO, type Dec } from "@/core/model/decimal";
import { transactionTypeLabel } from "@/core/model/labels";
import { LIABILITY_ACCOUNT_TYPES } from "@/core/model/enums";
import * as repo from "@/core/repo";
import { afterImportCommitted, noteFileReturned, type ReplayResult } from "@/core/decisions";
import { pickedDownload } from "@/core/decisions/actions/folderChoices";
import { afterImport, type AfterImportResult } from "./afterImport";
import { settleRemittances } from "@/core/transfers/remittances";
import type { BespokeParser, ParseResult } from "./bespoke/types";
import { TEMPLATE_SOURCE } from "./template/template";
import { commitImport, featuresOf, importConflicts, replaceImport, supersedeOverlappingImports, type CommitImportResult } from "./commit";
import { markCovered, markFollowed } from "./unfinished";
import { applyMapping, type ColumnMapping } from "./generic/mapping";
import { hashRows, legacyHashRows, partitionByHash } from "./hash";
import { adjustToStatementCheckpoints, hasStatementStarts, recordHeldStart, rederiveOpeningPlugs, startRecorded } from "./opening";
import { ACCOUNT_STEPS, bookedBy, runAccountSteps, type FileStep } from "./accountSteps";
import { toColumnMapping, type BuiltinPreset } from "./presets";
import { instrumentIdLookup, resolveInstruments } from "./resolve";
import { checkpointFromRows, openingBalanceFromRows, PRINTED_BALANCE, printedPlaceOf, type InstrumentRef } from "./toTransactions";
import type { CanonicalRow, Grid } from "./types";
import { t } from "@/strings";
import { money, quantity } from "@/strings/format";

const GENERIC = "generic";

/** What reads a file: a bespoke parser, a built-in column preset, or a column mapping the user saved. */
export type Reader =
  | { kind: "parser"; id: string; label: string; parser: BespokeParser }
  | { kind: "preset"; id: string; label: string; preset: BuiltinPreset }
  | { kind: "saved"; id: string; label: string; preset: ImportPreset }
  /** The Import page's column mapping as the user set it (saved or not). */
  | { kind: "mapping"; id: string; label: string; mapping: ColumnMapping };

export interface StatementFileInput {
  filename: string;
  bytes: Uint8Array;
  sha256: string;
  /** The table the file was read as (CSV, sheet or PDF table); the column readers need it. */
  grid?: Grid;
  /** An encrypted PDF's password, in memory only. */
  password?: string;
  /**
   * The day the file is from, when it is not today: its date on disk (the folder import and the Import page read it),
   * or for a file already imported, read again, the day its import records. A report's lines dated past it are dated it
   * (`noLaterThanTheFile`); the import records it as `params.fileDay`.
   */
  day?: IsoDate;
}

/** A file read for one account: its rows and what else it reports. */
export interface ReadStatement {
  file: StatementFileInput;
  reader: Reader;
  /** `import_batches.source`: the parser's id, or "generic" for a column mapping. */
  source: string;
  rows: CanonicalRow[];
  parsed: ParseResult | null;
  mapping: ColumnMapping | null;
  /** Rows the mapping could not read, as messages. */
  errors: string[];
  /** The period a table statement prints above its rows (generic/period.ts): the days it covers, rows or no rows. */
  covers?: { from: IsoDate; to: IsoDate };
}

/** Read a file as it goes into this account: a statement covering several accounts keeps this one's part. */

/** The first and last row dates the file holds, every row counted (not only those new to the ledger): what a file with no printed period covers, so a re-download of it is known as it. */
function spanParam(rows: readonly { tradeDate: IsoDate }[]): { span?: { from: IsoDate; to: IsoDate } } {
  if (rows.length === 0) return {};
  let from = rows[0]!.tradeDate;
  let to = from;
  for (const r of rows) {
    if (r.tradeDate < from) from = r.tradeDate;
    if (r.tradeDate > to) to = r.tradeDate;
  }
  return { span: { from, to } };
}

/** What an import records of the days its file covers, beside its rows: what `recorded.ts` brings an earlier import of the same file up to. */
export const COVERAGE_PARAMS = ["period", "covers", "span"] as const;
/**
 * All an import records of its file beside its rows that a later reading of the same file may bring up to date in place: the
 * days it covers, and what a card statement prints of the card and its rewards. None of it is what the ledger is built on.
 */
export const RECORDED_PARAMS = [...COVERAGE_PARAMS, "card"] as const;

/**
 * The days a read file says it covers, as its import records them (`import_batches.params`): a report's printed period, the
 * period printed above a statement's rows (`covers`), the first and last days of its rows (`span`). One description, used by
 * the commit and by the repair of imports made before a reader recorded all of it.
 */
export function recordedOf(read: Pick<ReadStatement, "parsed" | "covers" | "rows">): { period?: { from: IsoDate; to: IsoDate; scope?: string }; covers?: { from: IsoDate; to: IsoDate }; span?: { from: IsoDate; to: IsoDate }; card?: Record<string, unknown> } {
  const covers = read.parsed?.covers ?? read.covers;
  return { ...(read.parsed?.period ? { period: read.parsed.period } : {}), ...(covers ? { covers } : {}), ...spanParam(read.rows), ...(read.parsed?.card ? { card: cardFactsParam(read.parsed.card) } : {}) };
}

/**
 * A report downloaded before its period is over (this year's Tax P&L) dates what it sums over the period (charges, its closing
 * balance) on the period's last day, which has not come. Nothing in a file is after the day it was made, and a printed period
 * covers no day after the file was imported: such a line is dated the day of the import instead. Lines with a date of
 * their own are left as printed.
 */
export function noLaterThanTheFile(parsed: ParseResult, day: IsoDate): ParseResult {
  const end = parsed.period?.to;
  if (!end || end <= day) return parsed;
  return {
    ...parsed,
    rows: parsed.rows.map((r) => (r.tradeDate === end ? { ...r, tradeDate: day } : r)),
    checkpoints: parsed.checkpoints.map((c) => (c.date === end ? { ...c, date: day } : c)),
  };
}

export async function readStatement(file: StatementFileInput, reader: Reader, account: Account, part?: string): Promise<ReadStatement> {
  if (reader.kind === "parser") {
    const parsed = noLaterThanTheFile(
      await reader.parser.parse(
        { filename: file.filename, bytes: file.bytes, ...(file.grid ? { grid: file.grid } : {}), ...(file.password !== undefined ? { password: file.password } : {}) },
        { accountCurrency: account.currency, account: { institution: account.institution, name: account.name, type: account.type }, ...(part !== undefined ? { part } : {}) },
      ),
      file.day ?? today(),
    );
    return { file, reader, source: reader.parser.id, rows: parsed.rows, parsed, mapping: null, errors: [] };
  }
  if (!file.grid) throw new Error(t("imports.errors.notATable", { file: file.filename }));
  const mapping =
    reader.kind === "preset"
      ? toColumnMapping(reader.preset, file.grid, account.currency)
      : reader.kind === "mapping"
        ? reader.mapping
        : ({ ...(reader.preset.mapping as unknown as ColumnMapping), currency: account.currency } as ColumnMapping);
  const r = applyMapping(file.grid, mapping, { accountType: account.type });
  const covers = printedPeriod(file.grid, r.rows, mapping.dateFormat);
  return { file, reader, source: GENERIC, rows: r.rows, parsed: null, mapping, errors: r.errors.map((e) => (e.rowIndex >= 0 ? `row ${e.rowIndex + 1}: ${e.message}` : e.message)), ...(covers ? { covers } : {}) };
}

/** A version of a file: its own day (on disk, as its import records it), then its fingerprint; the greater is the later. */
const versionKey = (day: string, sha: string) => `${day}|${sha}`;
const batchDay = (b: Pick<ImportBatch, "params" | "importedAt">): string => (typeof b.params.fileDay === "string" ? b.params.fileDay : b.importedAt.slice(0, 10));

/**
 * The owner's record (the CSV template) is kept whole, version by version: of the imports of a file of this name into this
 * account, the one of the latest version stands (its own day, then its fingerprint: the same whichever came first, a kept copy
 * under Rebuild included). Null for another source. `later`: a later version is in, so this one is not imported. `replaces`:
 * the earlier versions whose rows or rows to fill differ from this one's, which it replaces whole (an earlier version saying
 * the same is left: nothing changes).
 */
export async function templateVersion(db: Db, read: ReadStatement, accountId: string): Promise<{ later: { filename: string; day: string } | null; replaces: ImportBatch[] } | null> {
  if (read.source !== TEMPLATE_SOURCE) return null;
  const mine = versionKey(read.file.day ?? today(), read.file.sha256);
  const others = (await repo.listImportBatches(db)).filter((b) => b.source === TEMPLATE_SOURCE && b.accountId === accountId && b.filename === read.file.filename && b.sha256 !== read.file.sha256);
  const later = others.find((b) => versionKey(batchDay(b), b.sha256) > mine);
  if (later) return { later: { filename: later.filename, day: batchDay(later) }, replaces: [] };
  const { hashes } = await rowHashes(read, accountId);
  const own = [...hashes].sort().join("|");
  const toFill = JSON.stringify(read.parsed?.toFill ?? []);
  const replaces: ImportBatch[] = [];
  for (const b of others) {
    const rows = (await repo.listTransactions(db, { importBatchId: b.id }, { limit: 1_000_000, offset: 0 })).rows.filter((t) => t.sourceRowHash !== null);
    const same = rows.map((t) => t.sourceRowHash!).sort().join("|") === own && JSON.stringify(b.params.toFill ?? []) === toFill;
    if (!same) replaces.push(b);
  }
  return { later: null, replaces };
}

/**
 * Whether an import of this account and source, of a file of this name, already records exactly these lines to fill: the
 * same version of the owner's record, or one saying the same. A version saying other lines is recorded, so To settle shows the
 * latest's.
 */
export async function toFillRecorded(db: Db, accountId: string, source: string, filename: string, toFill: readonly string[]): Promise<boolean> {
  const key = JSON.stringify(toFill);
  return (await repo.listImportBatches(db)).some((b) => b.accountId === accountId && b.source === source && b.filename === filename && JSON.stringify(b.params.toFill ?? []) === key);
}

/** Whether one import of this account already covers the whole of these days (its `covers`, or a report's `period`). */
export function coversRecorded(batches: readonly { accountId: string | null; params: Record<string, unknown> }[], accountId: string, covers: { from: IsoDate; to: IsoDate }): boolean {
  return batches.some((b) => {
    if (b.accountId !== accountId) return false;
    return [b.params.covers, b.params.period].some((p) => {
      const span = p as { from?: unknown; to?: unknown } | undefined;
      return typeof span?.from === "string" && typeof span.to === "string" && span.from <= covers.from && covers.to <= span.to;
    });
  });
}

/** The statement's closing balance: the parser's own balance checkpoint when it has one, else the rows' running balance. */
export function closingOf(read: Pick<ReadStatement, "parsed" | "rows">): { date: IsoDate; balance: Dec } | null {
  const fromParser = read.parsed?.checkpoints.filter((c) => c.kind === "balance" && c.value !== undefined).sort((a, b) => (a.date < b.date ? 1 : -1))[0];
  if (fromParser?.value) return { date: fromParser.date, balance: fromParser.value };
  return checkpointFromRows(read.rows);
}

export interface PeriodConflict {
  /** Why the file is not imported now, in words for the owner. What kind of reason it is is in the fields below, never read from this. */
  skip?: string;
  /** Skipped because the very same file is already imported into this account. */
  imported?: boolean;
  /** The imports that hold what the skipped file has (a saved decision waiting for it may go). */
  coveredBy?: string[];
  /** Skipped because the imports of its period already hold everything in it: nothing new, not a conflict to report. */
  nothingNew?: boolean;
  replaces?: string[];
  /**
   * Skipped because the import of the same period holds rows this file lacks and this file rows that import lacks, and the user
   * has not said which to keep: both, as the user is shown them. Nothing replaces anything until the user picks.
   */
  choose?: DownloadSummary[];
}

/** One download of a period, as the user is shown it to choose between two. */
export interface DownloadSummary {
  sha256: string;
  filename: string;
  /** Its dated rows (its period sums and opening plugs aside). */
  rows: number;
  first: IsoDate | null;
  last: IsoDate | null;
  /** What it has that the other lacks: dated rows, dividends and interest, sold lots, as lines to show. */
  onlyHere: string[];
}

/** A dated line of a download (a row, a reported dividend or interest, a sold lot), keyed by what it says. */
export interface DatedLine {
  key: string;
  date: IsoDate;
  label: string;
}

/** A dated row as one line to show: its day, what the statement says of it, its amount. Never a key: the key is beside it. */
const rowLabel = (r: { tradeDate: string; type: string; amount: Dec; currency: string; narration?: string | null }) =>
  t("imports.rowLabel.row", { date: r.tradeDate, narration: r.narration?.trim() || transactionTypeLabel(r.type), amount: money(r.amount, r.currency) });

/**
 * What a read file has that a download of the same period can lack: its dated rows (not its period sums, not an
 * opening plug), the dividends and interest it reports, its sold lots; each keyed by what it says, so two downloads compare
 * whatever their bytes.
 */
export function datedLinesOf(parsed: Pick<ParseResult, "rows" | "reportedIncome" | "lots">): DatedLine[] {
  const out: DatedLine[] = [];
  for (const r of parsed.rows) {
    if (isPeriodSum(r) || r.type === "OPENING_BALANCE") continue;
    out.push({ key: `row|${r.tradeDate}|${r.type}|${r.amount.toFixed()}|${r.instrumentRef?.isin ?? r.instrumentRef?.symbol ?? ""}|${r.quantity?.toFixed() ?? ""}|${(r.narration ?? "").replace(/\s+/g, " ").trim()}`, date: r.tradeDate, label: rowLabel(r) });
  }
  for (const x of parsed.reportedIncome ?? []) {
    const key = incomeKey({ kind: x.kind, date: x.date, isin: x.instrumentRef.isin ?? null, symbol: x.instrumentRef.symbol ?? null, amount: x.amount, currency: x.currency });
    out.push({ key: `income|${key}`, date: x.date, label: t(x.kind === "DIVIDEND" ? "imports.rowLabel.dividend" : "imports.rowLabel.interest", { date: x.date, name: x.instrumentRef.symbol ?? x.instrumentRef.isin ?? "", amount: money(x.amount, x.currency) }) });
  }
  for (const l of parsed.lots ?? []) {
    const key = lotKey({ ...l, isin: l.instrumentRef.isin ?? null, symbol: l.instrumentRef.symbol ?? null });
    out.push({ key: `lot|${key}`, date: l.exitDate, label: t("imports.rowLabel.sold", { date: l.exitDate, quantity: quantity(l.quantity), name: l.instrumentRef.symbol ?? l.instrumentRef.isin ?? "" }) });
  }
  return out;
}

/** The lines of `a` that `b` does not have, counted by occurrence (two of one line against one is one more). */
export function linesBeyond(a: readonly DatedLine[], b: readonly DatedLine[]): DatedLine[] {
  return beyondHeld(a, b.map((x) => x.key), (x) => x.key);
}

/** A download's summary for the user: its dated rows' count and span, and the lines it has that the other lacks. */
export function summaryOf(sha256: string, filename: string, lines: readonly DatedLine[], onlyHere: readonly DatedLine[]): DownloadSummary {
  const rows = lines.filter((l) => l.key.startsWith("row|"));
  const dates = rows.map((l) => l.date).sort();
  return { sha256, filename, rows: rows.length, first: dates[0] ?? null, last: dates.at(-1) ?? null, onlyHere: [...onlyHere].sort((x, y) => x.date.localeCompare(y.date) || x.label.localeCompare(y.label)).map((l) => l.label) };
}

/** The dated lines an import holds: its rows (opening plugs and period sums aside), its reported dividends and interest, its lots. */
async function batchLines(db: Db, b: ImportBatch): Promise<DatedLine[]> {
  const rows = (await repo.listTransactions(db, { importBatchId: b.id }, { limit: 1_000_000, offset: 0 })).rows.filter((t) => t.type !== "OPENING_BALANCE" && t.sourceRowHash !== null && !isPeriodSum(t));
  const instruments = new Map((await repo.listInstruments(db)).map((i) => [i.id, i]));
  const out: DatedLine[] = rows.map((t) => {
    const inst = t.instrumentId ? instruments.get(t.instrumentId) : undefined;
    return { key: `row|${t.tradeDate}|${t.type}|${t.amount.toFixed()}|${inst?.isin ?? inst?.symbol ?? ""}|${t.quantity?.toFixed() ?? ""}|${(t.narration ?? "").replace(/\s+/g, " ").trim()}`, date: t.tradeDate, label: rowLabel(t) };
  });
  for (const x of await repo.listReportedIncome(db, { importBatchId: b.id })) out.push({ key: `income|${incomeKey(x)}`, date: x.date, label: t(x.kind === "DIVIDEND" ? "imports.rowLabel.dividend" : "imports.rowLabel.interest", { date: x.date, name: x.symbol ?? x.isin ?? "", amount: money(x.amount, x.currency) }) });
  for (const l of await repo.listReportedLots(db, { importBatchId: b.id })) out.push({ key: `lot|${lotKey(l)}`, date: l.exitDate, label: t("imports.rowLabel.sold", { date: l.exitDate, quantity: quantity(l.quantity), name: l.symbol ?? l.isin ?? "" }) });
  return out;
}

/**
 * Two downloads of one period with the same dated lines and different period sums (a Tax P&L taken part-way through its year
 * and again later): the one with the later figures is kept — the later last dated line, then the larger period sums
 * (their sizes added up), then, the same in both, the lower file fingerprint (SHA-256), a fixed tie-break. A total order on the
 * files' own content: whichever arrives first, the same one is kept, and reading them again changes nothing.
 */
export function laterFigures(a: { last: IsoDate | null; sums: Dec; sha256: string }, b: { last: IsoDate | null; sums: Dec; sha256: string }): boolean {
  const la = a.last ?? "";
  const lb = b.last ?? "";
  if (la !== lb) return la > lb;
  if (!a.sums.eq(b.sums)) return a.sums.gt(b.sums);
  return a.sha256 < b.sha256;
}

const sumsOf = (rows: readonly { tradeDate: string; amount: Dec; raw: Record<string, unknown> | null | undefined }[]): Dec => rows.filter((r) => isPeriodSum(r)).reduce((s, r) => s.plus(r.amount.abs()), ZERO);
const lastDated = (lines: readonly DatedLine[]): IsoDate | null => lines.map((l) => l.date).sort().at(-1) ?? null;

/**
 * A row a report sums over the period it prints (a Tax P&L's charges under one head), dated the period's last day. Its reader
 * marks it with the period it sums, `raw.period` = "YYYY-MM-DD to YYYY-MM-DD", a span holding the row's own date (no reader
 * writes that key on any other row; the full form keeps a column a table statement happens to call "period" from passing for
 * it). Two downloads of one period differ in such rows by what had happened by the day each was taken, so they say nothing of
 * which download holds more: the dated rows and the reported lines decide.
 */
export function isPeriodSum(row: { tradeDate: string; raw: Record<string, unknown> | null | undefined }): boolean {
  const m = typeof row.raw?.period === "string" ? row.raw.period.match(/^(\d{4}-\d{2}-\d{2}) to (\d{4}-\d{2}-\d{2})$/) : null;
  return m !== null && m[1]! <= row.tradeDate && row.tradeDate <= m[2]!;
}

/** What a report brings that the imports it would replace lack, by kind. */
interface Brings {
  /** A period wider than theirs (its days count as looked at). */
  wider: boolean;
  /** Evidence they never kept. */
  features: boolean;
  /** Dated rows not on the ledger (period sums aside). */
  rows: CanonicalRow[];
  /** Dividends, interest lines and sold lots not yet reported. */
  income: NonNullable<ParseResult["reportedIncome"]>;
  lots: NonNullable<ParseResult["lots"]>;
}

const samePeriodAs = (b: ImportBatch, period: { from: IsoDate; to: IsoDate }) => {
  const p = b.params.period as { from?: unknown; to?: unknown } | undefined;
  return p !== undefined && p.from === period.from && p.to === period.to;
};

/**
 * What a report brings that the imports it would replace lack: a period wider than theirs, evidence they never kept, a
 * dated row not on the ledger, or a dividend, interest line or sold lot not yet reported. What else a file prints beside its
 * rows (a balance on a day the rows already reach) is not counted, nor are its period sums (`isPeriodSum`): the dated rows
 * decide.
 */
async function brings(db: Db, read: ReadStatement, accountId: string, replaced: readonly ImportBatch[]): Promise<Brings> {
  const parsed = read.parsed!;
  const period = parsed.period!;
  const wider = !replaced.some((b) => samePeriodAs(b, period));
  const kept = new Set(replaced.flatMap((b) => (Array.isArray(b.params.features) ? (b.params.features as string[]) : [])));
  const features = featuresOf(parsed).some((f) => !kept.has(f));
  const rows = (await freshRows(db, read, accountId)).filter((r) => !isPeriodSum(r));
  const incomeAll = parsed.reportedIncome ?? [];
  const lotsAll = parsed.lots ?? [];
  const u = await unreported(
    db,
    read.source,
    accountId,
    incomeAll.map((r, i) => ({ i, kind: r.kind, date: r.date, isin: r.instrumentRef.isin ?? null, symbol: r.instrumentRef.symbol ?? null, amount: r.amount, currency: r.currency })),
    lotsAll.map((l, i) => ({ ...l, i, isin: l.instrumentRef.isin ?? null, symbol: l.instrumentRef.symbol ?? null })),
  );
  return { wider, features, rows, income: u.income.map((x) => incomeAll[x.i]!), lots: u.lots.map((x) => lotsAll[x.i]!) };
}

const bringsAny = (b: Brings) => b.wider || b.features || b.rows.length > 0 || b.income.length > 0 || b.lots.length > 0;

/**
 * The dated lines of the imports a report would replace that it does not print: their rows (their opening and gap plugs and
 * their period sums aside), their reported dividends, interest and sold lots. By import.
 */
async function heldBeyond(db: Db, read: ReadStatement, accountId: string, replaced: readonly ImportBatch[]): Promise<Map<string, DatedLine[]>> {
  const { hashes, legacy } = await rowHashes(read, accountId);
  const printed = new Set([...hashes, ...legacy.flat()]);
  const mine = datedLinesOf(read.parsed!).filter((l) => !l.key.startsWith("row|"));
  const out = new Map<string, DatedLine[]>();
  for (const b of replaced) {
    const rows = (await repo.listTransactions(db, { importBatchId: b.id }, { limit: 1_000_000, offset: 0 })).rows;
    const beyond: DatedLine[] = rows.filter((t) => t.type !== "OPENING_BALANCE" && t.sourceRowHash !== null && !isPeriodSum(t) && !printed.has(t.sourceRowHash)).map((t) => ({ key: t.id, date: t.tradeDate, label: rowLabel(t) }));
    const reported = (await batchLines(db, b)).filter((l) => !l.key.startsWith("row|"));
    beyond.push(...linesBeyond(reported, mine));
    out.set(b.id, beyond);
  }
  return out;
}

/** Why a summary report is not imported now, or the earlier imports it replaces; null when nothing stands in the way. */
export async function periodConflict(db: Db, read: ReadStatement, accountId: string): Promise<PeriodConflict | null> {
  const period = read.parsed?.period;
  if (read.reader.kind !== "parser" || !period || !read.parsed) return null;
  const c = await importConflicts(db, { source: read.source, accountId, period, sha256: read.file.sha256, features: featuresOf(read.parsed) });
  if (c.duplicate) return { skip: t("imports.detail.alreadyImportedAs", { file: c.duplicate.filename }), imported: true };
  if (c.containing) return { skip: t("imports.skip.alreadyCovers", { file: c.containing.filename, from: period.from, to: period.to }), coveredBy: [c.containing.id] };
  if (c.partial.length > 0) return { skip: t("imports.skip.overlapsPartly", { files: c.partial.map((b) => b.filename).join(", ") }) };
  if (c.replaces.length > 0) {
    // the same bytes the app now keeps more of: the import of them is replaced
    if (c.replaces.some((b) => b.sha256 === read.file.sha256)) return { replaces: c.replaces.map((b) => b.filename) };
    const more = await brings(db, read, accountId, c.replaces);
    const beyond = await heldBeyond(db, read, accountId, c.replaces);
    const held = [...beyond.values()].some((l) => l.length > 0);
    const names = c.replaces.map((b) => b.filename);
    // the earlier, shorter download of a period whose longer download is in (both kept in the folder, read in either order):
    // it has nothing the import of the longer one lacks, and replacing that import would take rows off the ledger. Nothing
    // new, so the longer one stays whichever is read first, and reading the folder again changes nothing.
    if (!bringsAny(more) && held) {
      return { skip: t("imports.skip.alreadyRecordMore", { count: names.length, files: names.join(", "), from: period.from, to: period.to }), coveredBy: c.replaces.map((b) => b.id), nothingNew: true };
    }
    // two downloads of one period, as against a longer one replacing the shorter downloads inside it
    const samePeriod = c.replaces.every((b) => samePeriodAs(b, period));
    const datedMore = more.rows.length > 0 || more.income.length > 0 || more.lots.length > 0;
    if (samePeriod && datedMore && held) {
      // each has dated lines the other lacks: kept only as the user picks, the pick replayed by the files' SHA-256
      const kept = await pickedDownload(db, read.file.sha256, c.replaces.map((b) => b.sha256));
      if (kept === read.file.sha256) return { replaces: names };
      const keptBatch = c.replaces.find((b) => b.sha256 === kept);
      if (keptBatch) return { skip: t("imports.skip.youKept", { file: keptBatch.filename, from: period.from, to: period.to }), coveredBy: [keptBatch.id], nothingNew: true };
      const mine = datedLinesOf(read.parsed);
      const onlyMine: DatedLine[] = [...more.rows.map((r) => ({ key: "", date: r.tradeDate, label: rowLabel(r) })), ...datedLinesOf({ rows: [], reportedIncome: more.income, lots: more.lots })];
      const choose = [summaryOf(read.file.sha256, read.file.filename, mine, onlyMine)];
      for (const b of c.replaces) choose.push(summaryOf(b.sha256, b.filename, await batchLines(db, b), beyond.get(b.id) ?? []));
      return { skip: t("imports.skip.alsoDownload", { count: names.length, files: names.join(", "), from: period.from, to: period.to }), choose };
    }
    // the same dated lines, different period sums: the later figures are kept, whichever arrives first
    if (samePeriod && !bringsAny(more) && !held) {
      for (const b of c.replaces) {
        const rows = (await repo.listTransactions(db, { importBatchId: b.id }, { limit: 1_000_000, offset: 0 })).rows;
        // neither has a dated line the other lacks, so their last dated line is the one the import holds (read from it for
        // both: a line of the file another import holds, which this import then did not keep, must not tip the order)
        const last = lastDated(await batchLines(db, b));
        const mine = { last, sums: sumsOf(read.rows), sha256: read.file.sha256 };
        const theirs = { last, sums: sumsOf(rows), sha256: b.sha256 };
        if (laterFigures(mine, theirs)) continue;
        const same = mine.last === theirs.last && mine.sums.eq(theirs.sums);
        return { skip: same ? t("imports.skip.alreadyRecords", { file: b.filename, from: period.from, to: period.to }) : t("imports.skip.alreadyRecordsLater", { file: b.filename, from: period.from, to: period.to }), coveredBy: [b.id], nothingNew: true };
      }
    }
    return { replaces: names };
  }
  return null;
}

/**
 * The hashes a file's rows are known by: today's, and per row the hashes it may have been stored under before (the legacy
 * identity; the reading an earlier version of its parser made of the same line, numbered within the file as that reading
 * numbered it).
 */
export async function rowHashes(read: Pick<ReadStatement, "source" | "rows"> & { reader?: Reader }, accountId: string): Promise<{ hashes: string[]; legacy: string[][] }> {
  const hashes = await hashRows(read.source, accountId, read.rows);
  const legacy = await legacyHashRows(read.source, accountId, read.rows);
  const earlier = read.reader?.kind === "parser" ? read.reader.parser.earlierReading?.bind(read.reader.parser) : undefined;
  if (earlier) {
    const before = read.rows.map((r) => earlier(r));
    if (before.some((r) => r !== null)) {
      const old = await hashRows(read.source, accountId, read.rows.map((r, i) => before[i] ?? r));
      old.forEach((h, i) => {
        if (before[i] !== null && h !== hashes[i]) legacy[i]!.push(h);
      });
    }
  }
  return { hashes, legacy };
}

/** How many of the file's rows are not on the ledger yet for this account (overlapping statements add nothing twice). */
export async function freshRows(db: Db, read: Pick<ReadStatement, "source" | "rows"> & { reader?: Reader }, accountId: string): Promise<CanonicalRow[]> {
  const { hashes, legacy } = await rowHashes(read, accountId);
  const existing = await repo.existingHashes(db, [...hashes, ...legacy.flat()]);
  return partitionByHash(read.rows, hashes, existing, legacy).fresh.map((h) => h.row);
}

type ReportedInstrument = { instrumentId?: string | null; isin?: string | null; symbol?: string | null };
const instrumentKey = (r: ReportedInstrument) => r.isin?.trim().toUpperCase() || r.symbol?.trim().toUpperCase() || r.instrumentId || "";
const incomeKey = (r: ReportedInstrument & { kind: string; date: string; amount: Dec; currency: string }) => [r.kind, r.date, instrumentKey(r), r.amount.toFixed(), r.currency].join("|");
const lotKey = (l: ReportedInstrument & { section: string; entryDate: string; exitDate: string; quantity: Dec; buyValue: Dec; sellValue: Dec }) =>
  [l.section, l.entryDate, l.exitDate, instrumentKey(l), l.quantity.toFixed(), l.buyValue.toFixed(), l.sellValue.toFixed()].join("|");

/** The items whose key is not already held as often as this list has it: two of one payout in a file against one held adds one. */
function beyondHeld<T>(items: readonly T[], held: readonly string[], key: (t: T) => string): T[] {
  const count = new Map<string, number>();
  for (const k of held) count.set(k, (count.get(k) ?? 0) + 1);
  return items.filter((t) => {
    const k = key(t);
    const n = count.get(k) ?? 0;
    if (n === 0) return true;
    count.set(k, n - 1);
    return false;
  });
}

/**
 * The dividends, interest and sold lots a file reports that no import of the same source has reported for this account yet: a
 * statement downloaded again, or a later one covering the same days, reports a payout once (the rows are deduplicated the
 * same way, by what they say). Same kind, day, instrument, amount and currency (a lot: section, days, quantity and values);
 * counted by occurrence. Whatever the order the files arrive in, the account holds each line as often as the file printing
 * it most often prints it.
 */
export async function unreported<I extends Parameters<typeof incomeKey>[0], L extends Parameters<typeof lotKey>[0]>(db: Db, source: string, accountId: string, income: readonly I[], lots: readonly L[]): Promise<{ income: I[]; lots: L[] }> {
  const heldIncome = income.length > 0 ? (await repo.listReportedIncome(db, { accountId })).filter((r) => r.source === source).map(incomeKey) : [];
  const heldLots = lots.length > 0 ? (await repo.listReportedLots(db, { accountId })).filter((l) => l.source === source).map(lotKey) : [];
  return { income: beyondHeld(income, heldIncome, incomeKey), lots: beyondHeld(lots, heldLots, lotKey) };
}

export interface StatementOutcome {
  filename: string;
  /** The batch written; null when the file was skipped or had nothing new. */
  commit: CommitImportResult | null;
  /** Why nothing was written, when nothing was. */
  skipped: string | null;
  /** Nothing was written because everything in it is on the ledger already (not a conflict to report). */
  nothingNew: boolean;
  superseded: string[];
  instrumentsCreated: number;
  termsUpdated: number;
}

export interface CommitStatementOptions {
  /** Keeps a copy of the file with the import (the app's imports folder); returns where, or null. */
  archive?: (file: StatementFileInput) => Promise<string | null>;
  /** Identifiers the statement prints for the account (its hint's), written onto it with the parser's own. */
  accountIdentifiers?: Record<string, string>;
  /** How many files the pick had, for the batch's record (default 1). */
  filesInPick?: number;
}

/**
 * The file's own day as its import records it (`params.fileDay`): the date on disk the caller read (`file.day`), never
 * after the day of the import. What it covers is capped at it (fileCovers.ts), so a rebuild reading the same file on a later
 * day records the same.
 */
function fileDayParam(file: StatementFileInput): { fileDay?: IsoDate } {
  if (!file.day) return {};
  const now = today();
  return { fileDay: file.day < now ? file.day : now };
}

async function fileSteps(db: Db, account: Account, read: ReadStatement): Promise<FileStep[]> {
  const out: FileStep[] = [];
  for (const step of ACCOUNT_STEPS) {
    const own = await step.before?.(db, account, read);
    if (own) out.push(own);
  }
  return out;
}

/** Write one read file into its account: what the Import page's commit does for one file of a pick (see the head of this file). */
export async function commitStatement(db: Db, account: Account, read: ReadStatement, opts: CommitStatementOptions = {}): Promise<StatementOutcome> {
  const out: StatementOutcome = { filename: read.file.filename, commit: null, skipped: null, nothingNew: false, superseded: [], instrumentsCreated: 0, termsUpdated: 0 };
  const parsed = read.parsed;
  const sha = read.file.sha256;
  const currency = read.mapping?.currency ?? account.currency;

  // a summary report: skipped, or replacing the earlier imports inside its period
  const conflict = await periodConflict(db, read, account.id);
  // the owner's record: a later version of the file stands, an earlier one this version changes is replaced
  const version = await templateVersion(db, read, account.id);
  if (version?.later) {
    out.skipped = t("imports.skip.laterVersion", { file: read.file.filename, day: version.later.day });
    out.nothingNew = true;
    return out;
  }
  if (conflict?.skip) {
    out.skipped = conflict.skip;
    out.nothingNew = conflict.nothingNew === true;
    // a saved decision waiting for this file need not wait: it is back, covered, while the covering import is
    if (conflict.coveredBy) await noteFileReturned(db, sha, conflict.coveredBy);
    return out;
  }

  // every referenced instrument, once (creating the unknown ones); a deposit already held takes the printed terms
  let instrumentIdFor: ((ref: InstrumentRef) => string | null) | undefined;
  const steps = await fileSteps(db, account, read);
  const booked = bookedBy(steps);
  if (parsed && read.reader.kind === "parser") {
    const refs = steps.reduce((seen, step) => step.seen?.(seen) ?? seen, parsed.instrumentsSeen);
    const hints = new Map<string, { segment?: string; exchange?: string }>();
    // the last day the file shows each instrument on: its ISIN is the one the latest evidence prints
    const lastSeen = new Map<string, IsoDate>();
    const fileDay = parsed.rows.reduce<IsoDate | undefined>((m, r) => (m === undefined || r.tradeDate > m ? r.tradeDate : m), undefined) ?? parsed.period?.to ?? undefined;
    for (const r of parsed.rows) {
      if (!r.instrumentRef) continue;
      const key = `${r.instrumentRef.isin ?? ""}|${r.instrumentRef.symbol ?? ""}|${r.instrumentRef.name ?? ""}`;
      if (!lastSeen.has(key) || r.tradeDate > lastSeen.get(key)!) lastSeen.set(key, r.tradeDate);
      if (hints.has(key)) continue;
      const segment = typeof r.raw.segment === "string" ? r.raw.segment : undefined;
      const exchange = typeof r.raw.exchange === "string" ? r.raw.exchange : undefined;
      if (segment || exchange) hints.set(key, { ...(segment ? { segment } : {}), ...(exchange ? { exchange } : {}) });
    }
    const before = new Set((await repo.listInstruments(db)).map((i) => i.id));
    const resolved = await resolveInstruments(db, refs, read.source, {
      hintFor: (ref) => hints.get(`${ref.isin ?? ""}|${ref.symbol ?? ""}|${ref.name ?? ""}`) ?? {},
      seenOnFor: (ref) => lastSeen.get(`${ref.isin ?? ""}|${ref.symbol ?? ""}|${ref.name ?? ""}`) ?? fileDay,
    });
    for (const inst of resolved.values()) {
      if (before.has(inst.id)) continue;
      out.instrumentsCreated += 1;
      if (isFixedIncomeKind(inst.kind)) await rebuildAccrualPrices(db, inst);
    }
    instrumentIdFor = instrumentIdLookup(resolved);
    const byId = new Map([...resolved.values()].map((i) => [i.id, i]));
    const touched = new Set<string>();
    for (const ref of refs) {
      if (!ref.terms) continue;
      const id = instrumentIdFor(ref);
      const inst = id ? byId.get(id) : undefined;
      if (!inst || !before.has(inst.id) || touched.has(inst.id) || !isFixedIncomeKind(inst.kind)) continue;
      touched.add(inst.id);
      if (await applyPrintedTerms(db, inst, ref.terms)) out.termsUpdated += 1;
    }
  }

  // a file that replaces earlier imports is kept first: should keeping it fail, the imports it replaces are still there
  let archived: string | null | undefined;
  if (conflict?.replaces && parsed?.period) {
    archived = opts.archive ? await opts.archive(read.file) : null;
    const gone = await supersedeOverlappingImports(db, { source: read.source, accountId: account.id, period: parsed.period, by: read.file });
    out.superseded.push(...gone.map((g) => g.filename));
  }
  if (version && version.replaces.length > 0) {
    archived ??= opts.archive ? await opts.archive(read.file) : null;
    for (const b of version.replaces) {
      await replaceImport(db, b, read.file);
      out.superseded.push(b.filename);
    }
  }
  const { hashes, legacy } = await rowHashes(read, account.id);
  const fresh = partitionByHash(read.rows, hashes, await repo.existingHashes(db, [...hashes, ...legacy.flat()]), legacy).fresh;

  // the balance the statement implies before its first row: recorded with the import whatever the ledger holds, and plugged on the
  // day before that row whenever the ledger does not reach it, re-derived as rows arrive (commit.ts, opening.ts)
  // (one rule for every caller: no caller gives an opening of its own)
  const opening = openingBalanceFromRows(read.rows, { liability: LIABILITY_ACCOUNT_TYPES.has(account.type) });

  const reportedAll = (parsed?.reportedIncome ?? []).map((r) => ({
    kind: r.kind,
    date: r.date,
    instrumentId: instrumentIdFor ? instrumentIdFor(r.instrumentRef) : null,
    ...(r.instrumentRef.symbol ? { symbol: r.instrumentRef.symbol } : {}),
    ...(r.instrumentRef.isin ? { isin: r.instrumentRef.isin } : {}),
    ...(r.quantity ? { quantity: r.quantity } : {}),
    ...(r.perUnit ? { perUnit: r.perUnit } : {}),
    amount: r.amount,
    currency: r.currency,
  }));
  const lotsAll = (parsed?.lots ?? []).map((l) => ({
    instrumentId: instrumentIdFor ? instrumentIdFor(l.instrumentRef) : null,
    ...(l.instrumentRef.symbol ? { symbol: l.instrumentRef.symbol } : {}),
    ...(l.instrumentRef.isin ? { isin: l.instrumentRef.isin } : {}),
    section: l.section,
    entryDate: l.entryDate,
    exitDate: l.exitDate,
    quantity: l.quantity,
    buyValue: l.buyValue,
    sellValue: l.sellValue,
  }));
  // what another import of this source already reports for the account is not reported again
  const { income: reportedIncome, lots } = await unreported(db, read.source, account.id, reportedAll, lotsAll);
  const checkpoint = closingOf(read);
  const extraBalanceCheckpoints = (parsed?.checkpoints ?? []).filter((c) => c.kind === "balance" && c.value !== undefined && c.date !== checkpoint?.date).map((c) => ({ date: c.date, balance: c.value! }));
  const holdingCheckpoints = (parsed?.checkpoints ?? [])
    .filter((c) => c.kind === "holding")
    .map((c) => ({ date: c.date, instrumentId: c.instrumentRef && instrumentIdFor ? instrumentIdFor(c.instrumentRef) : null, quantity: c.quantity ?? null, value: c.value ?? null, currency: c.currency }));
  // a statement of every holding the account had that day: what the ledger holds beyond them is recorded at zero
  if (parsed?.completeHoldings) {
    const listed = new Set(holdingCheckpoints.map((h) => h.instrumentId).filter((id): id is string => id !== null));
    for (const a of absentFromSnapshot(await repo.allTransactions(db), account.id, parsed.completeHoldings, listed)) {
      holdingCheckpoints.push({ date: parsed.completeHoldings, instrumentId: a.instrumentId, quantity: ZERO, value: null, currency });
    }
  }
  const newBalance = checkpoint ? !(await repo.hasBalanceCheckpoint(db, account.id, checkpoint.date, checkpoint.balance)) : false;
  // a report that prints its period, and no import of this source and account covers it yet (the conflict check), is recorded
  // even when nothing in it is new: it says the account was looked at for those days
  // a table statement's printed period likewise, when it reaches days no import of this account covers yet: a quiet year's
  // file, or a later download of a longer period
  const recordsPeriod = (parsed?.period !== undefined && read.reader.kind === "parser") || (read.covers !== undefined && !coversRecorded(await repo.listImportBatches(db), account.id, read.covers));
  // a version of the owner's record whose lines to fill no import of the file's name records yet is recorded, for To settle
  const fillNew = parsed?.toFill?.length ? !(await toFillRecorded(db, account.id, read.source, read.file.filename, parsed.toFill)) : false;
  if (fresh.length === 0 && holdingCheckpoints.length === 0 && !parsed?.instrumentsSeen.some((s) => s.terms) && reportedIncome.length === 0 && lots.length === 0 && !parsed?.orders?.length && !parsed?.overnight?.length && !newBalance && !recordsPeriod && !fillNew) {
    // nothing new in it, but it is back for a saved decision waiting for it, while the imports holding its rows and its
    // closing balance are
    const heldBy = await repo.batchesHoldingHashes(db, [...hashes, ...legacy.flat()]);
    if (checkpoint) for (const c of await repo.allCheckpoints(db)) if (c.accountId === account.id && c.kind === "balance" && c.date === checkpoint.date && c.value?.toFixed() === checkpoint.balance.toFixed() && c.importBatchId) heldBy.add(c.importBatchId);
    await noteFileReturned(db, sha, heldBy);
    // its start and the balances it prints around its rows are the account's evidence all the same, whichever file brought the
    // rows: its start is held with the imports holding its rows, for as long as they are, and the plugs and adjustments
    // follow it (the import list gains nothing)
    const placed = await notePrintedPlaces(db, account, read.rows, hashes, legacy);
    const held = opening !== null && heldBy.size > 0 && !(await startRecorded(db, account.id, opening, currency)) ? await recordHeldStart(db, sha, account.id, opening, currency, heldBy) : false;
    if (held || placed > 0) {
      await rederiveOpeningPlugs(db, account.id, opening?.date ?? read.rows.reduce((m, r) => (r.tradeDate < m ? r.tradeDate : m), read.rows[0]?.tradeDate ?? "9999-12-31"));
      if (await hasStatementStarts(db, account.id)) await adjustToStatementCheckpoints(db, account.id);
    }
    // every row it has is held by other imports: an import it replaced is not missed
    await markCovered(db, account.id, sha);
    out.skipped = t("imports.skip.everyRowImported");
    out.nothingNew = true;
    return out;
  }
  // a row already on the ledger from a file that printed no balance for it (another source listing the same line) takes the
  // place this file prints for it, so where a balance leads on in its day does not depend on which file came first
  if (fresh.length < read.rows.length) await notePrintedPlaces(db, account, read.rows, hashes, legacy);
  const storedPath = archived !== undefined ? archived : opts.archive ? await opts.archive(read.file) : null;
  const accountIdentifiers = { ...(opts.accountIdentifiers ?? {}), ...(parsed?.accountIdentifiers ?? {}) };
  out.commit = await commitImport(db, {
    source: read.source,
    accountId: account.id,
    currency,
    filename: read.file.filename,
    sha256: sha,
    storedPath,
    params: parsed
      ? { parser: read.source, files: opts.filesInPick ?? 1, ...recordedOf(read), ...fileDayParam(read.file), ...(parsed.orders?.length ? { orders: parsed.orders.map((o) => ({ ...o, amount: o.amount.toFixed() })) } : {}), ...(parsed.overnight?.length ? { overnight: parsed.overnight.map((o) => ({ ...o, amount: o.amount.toFixed() })) } : {}), ...Object.assign({}, ...steps.map((step) => step.params ?? {})), ...(parsed.toFill?.length ? { toFill: parsed.toFill } : {}), features: featuresOf(parsed) }
      : { mapping: read.mapping as unknown as Record<string, unknown>, files: opts.filesInPick ?? 1, ...recordedOf(read), ...fileDayParam(read.file) },
    fresh,
    ...(booked ? { booked } : {}),
    opening,
    checkpoint,
    extraBalanceCheckpoints,
    holdingCheckpoints,
    reportedIncome,
    lots,
    instrumentIdFor,
    followUpsDue: true,
    ...(Object.keys(accountIdentifiers).length > 0 ? { accountIdentifiers } : {}),
  });
  // an add-on's own rows follow the rows now in
  await runAccountSteps(db, account.id);
  // printed month-end values re-anchor the deposits' accrual series
  const anchored = new Set<string>();
  for (const h of holdingCheckpoints) if (h.instrumentId && h.value) anchored.add(h.instrumentId);
  for (const id of anchored) {
    const inst = await repo.getInstrument(db, id);
    if (inst && isFixedIncomeKind(inst.kind)) await rebuildAccrualPrices(db, inst);
  }
  // an instrument priced from its own statements (an NPS scheme) takes this file's NAVs and values
  const touched = new Set<string>();
  for (const r of fresh) {
    const id = r.row.instrumentRef ? instrumentIdFor?.(r.row.instrumentRef) : null;
    if (id) touched.add(id);
  }
  for (const h of holdingCheckpoints) if (h.instrumentId) touched.add(h.instrumentId);
  for (const id of touched) {
    const inst = await repo.getInstrument(db, id);
    if (inst && isStatementPriced(inst)) await rebuildStatementPrices(db, inst);
  }
  return out;
}

/** The stored rows of the account these read rows dedupe against, given the balances the file prints around them where they have none. */
async function notePrintedPlaces(db: Db, account: Account, rows: readonly CanonicalRow[], hashes: readonly string[], legacy: readonly (readonly string[])[]): Promise<number> {
  const liability = LIABILITY_ACCOUNT_TYPES.has(account.type);
  const wanted = new Map<string, { before: string; after: string }>();
  rows.forEach((r, i) => {
    const place = printedPlaceOf(r, liability);
    if (!place) return;
    for (const h of [hashes[i]!, ...(legacy[i] ?? [])]) wanted.set(h, place);
  });
  if (wanted.size === 0) return 0;
  let n = 0;
  for (const t of (await repo.listTransactions(db, { accountId: account.id }, { limit: 1_000_000, offset: 0 })).rows) {
    const place = t.sourceRowHash ? wanted.get(t.sourceRowHash) : undefined;
    const raw = (t.raw as Record<string, unknown> | null) ?? {};
    if (!place || PRINTED_BALANCE in raw) continue;
    await repo.updateTransaction(db, t.id, { raw: { ...raw, [PRINTED_BALANCE]: place } });
    n += 1;
  }
  return n;
}

/** Whether a file's commit changed what the app's own steps after an import look at: rows, instruments or deposit terms. */
export function changedLedger(o: Pick<StatementOutcome, "commit" | "instrumentsCreated" | "termsUpdated" | "superseded">): boolean {
  return o.commit !== null && (o.commit.inserted > 0 || o.instrumentsCreated > 0 || o.termsUpdated > 0 || o.superseded.length > 0);
}

export interface AfterStatementsInput {
  /** Whether a batch was written (this file's, or on the Import page any file of the pick). */
  committed: boolean;
  /**
   * Whether the commit changed what the app's own steps after an import look at (`changedLedger`); default `committed`.
   * Without, Confirm all, Create all and Add all are not run again: they would find what they found last time.
   */
  changed?: boolean;
  /** The pick's files (same account, same reader), given once, with its last file. */
  pick?: { files: { name: string; rows: CanonicalRow[] }[]; committed: boolean } | null;
  /**
   * Whether the app's own steps (Confirm all, Create all, Add all) run after this file; default on. The folder import runs them
   * once, after a pick's last file, as the Import page does after its pick: a deposit found in an early statement is added
   * only once the statements that carry its instalments and its maturity are in.
   */
  auto?: boolean;
}

export interface FollowUps {
  /** One line per thing the follow-ups did, for the progress list. */
  lines: string[];
  /** Late instalments and the rest of deposits linked. */
  deposits: string[];
  /** Balance adjustments recorded where a statement's own rows do not reach a balance it prints. */
  gaps: number;
  /** Reported dividends and interest matched to bank credits. */
  incomeMatched: number;
  /** Redemptions paid to the bank, and bonds redeemed. */
  settled: string[];
  /** The account's holdings rebuilt from its evidence. */
  reconstructed: string[];
  /** The app's own steps after an import; null when not run. */
  auto: AfterImportResult | null;
  replay: ReplayResult;
}

/**
 * What follows a commit, as the Import page runs it once after a pick and the folder import after each file (see the head of
 * this file). The deposits' defaults are read as of the imported data's own last day (afterImport.ts), never the clock.
 */
export async function afterStatements(db: Db, account: Account, input: AfterStatementsInput): Promise<FollowUps> {
  const { committed } = input;
  const changed = input.changed ?? committed;
  const lines: string[] = [];
  const out: Omit<FollowUps, "lines" | "replay"> = { deposits: [], gaps: 0, incomeMatched: 0, settled: [], reconstructed: [], auto: null };
  // before anything else reads the new rows: those of a deposit marked paid out are spoken for
  if (committed) await settlePaidOut(db);
  if (committed && account.type === "bank") out.deposits = (await linkLateBookingsDetailed(db)).lines;
  lines.push(...out.deposits);
  if (committed) {
    out.incomeMatched = (await attributeReportedIncome(db)).length;
    if (out.incomeMatched > 0) lines.push(t("imports.follow.incomeLinked", { count: out.incomeMatched }));
    // a payout deposit's interest is the bank credit its terms foretell: after the reported lines have taken theirs
    lines.push(...(await attributeInterestPaidToBank(db)));
    // money back from a broker's overnight fund in a later file than it went in: before the holdings are rebuilt on the cash
    const overnight = account.type === "broker" ? await settleOvernight(db) : null;
    for (const other of overnight?.accounts ?? []) if (other !== account.id) await reconstructAfterLedgerChange(db, other);
    const settled = account.type === "broker" || account.type === "bank" ? await settleRedemptionsPaidToBank(db) : null;
    // a broker's holdings are rebuilt from its reports after anything that changes the evidence or the ledger; a
    // platform account that shares a broker's demat changes what that broker's reconstruction counts
    if (account.type === "broker") out.reconstructed = (await reconstructHoldings(db, account.id)).lines;
    else await reconstructSharingBrokers(db, account.id);
    for (const other of settled?.accounts ?? []) if (other !== account.id) await reconstructAfterLedgerChange(db, other);
    // then a bond whose principal reached the bank is gone, and the holdings rebuilt once more over what it retired
    const redeemed = account.type === "broker" || account.type === "bank" || account.type === "bond_platform" ? await bookBondRedemptions(db) : null;
    if (redeemed && redeemed.booked > 0) {
      for (const a of redeemed.accounts) {
        const r = await reconstructAfterLedgerChange(db, a);
        if (a === account.id && r) out.reconstructed = r.lines;
      }
    }
    const matured = account.type === "broker" || account.type === "bank" ? [...(overnight?.lines ?? []), ...(await matureTreasuryBills(db)), ...(await linkMaturitiesPaidToBank(db))] : [];
    out.settled = [...(settled?.lines ?? []), ...(redeemed?.lines ?? []), ...matured];
    lines.push(...out.reconstructed, ...out.settled);
    // an account that holds things, not money, keeps no cash
    await balanceCashlessAccounts(db, account.id);
    // money a bank sent abroad: its charge a fee; where it went is the owner's to say on Transfers
    lines.push(...(await settleRemittances(db)).lines);
    // a broker's overnight parking the registrar lists as a folio is one thing, its return counted once
    if (account.type === "broker" || account.type === "mf_folio_set") {
      const parked = await linkOvernightFoliosWithBroker(db);
      lines.push(...parked.lines);
      for (const brokerId of parked.accounts) await reconstructAfterLedgerChange(db, brokerId);
    }
    // a folio's purchases and redemptions are the bank's own debits and credits
    if (account.type === "bank" || account.type === "mf_folio_set") lines.push(...(await linkFolioMoneyWithBank(db)));
    // a pension contribution is the bank's debit that paid it, charges and all
    if (account.type === "bank" || account.type === "nps") lines.push(...(await linkPensionContributionsWithBank(db)));
    // a statement whose own rows do not reach a balance it prints (a row its reader could not read, a bank quirk): the bank's
    // figure wins, after every import into an account with running-balance statements, whatever files came with it, so
    // the ledger is the same in any grouping and order. Gaps between statements are their opening plugs'; each
    // adjustment stays listed on To settle
    if (await hasStatementStarts(db, account.id)) {
      out.gaps = (await adjustToStatementCheckpoints(db, account.id)).length;
      if (out.gaps > 0) lines.push(t("imports.follow.adjustments", { count: out.gaps }));
    }
  }
  // bonds the reconstruction or a redemption changed are priced from their evidence
  if (account.type === "broker" || account.type === "bank" || account.type === "bond_platform") await priceBondsFromEvidence(db);
  // a bond's value rests on what its units cost: its series is written again once a purchase or sale is in
  if (committed) await rebuildBondsOf(db, account.id);
  // what the user used to click after each import (Confirm all ≥ 0.9, Create all, Add all that submits unedited): before the
  // saved decisions, so a replayed hand choice meets the state it was made in; not again when the file changed nothing
  if (changed && input.auto !== false) {
    out.auto = await afterImport(db, { accountId: account.id });
    lines.push(...out.auto.lines);
  }
  // saved decisions this import lets through, in their order; a caller that runs the app's own steps later (the folder
  // run, `auto: false`) replays after them, so a decision about a link or other side those steps make meets it
  // (the account decisions go now all the same: the next file, and the steps, must meet the accounts the user made)
  const replay: ReplayResult = await afterImportCommitted(db, { accountsOnly: input.auto === false });
  if (replay.applied > 0) lines.push(t("imports.decisions.applied", { count: replay.applied }));
  for (const o of replay.outcomes) if (o.status === "failed") lines.push(o.message ? t("imports.decisions.couldNotApplyWhy", { what: o.what, reason: o.message }) : t("imports.decisions.couldNotApply", { what: o.what }));
  // a caller that runs the app's own steps later says itself when all of them have run (the folder run)
  if (committed && input.auto !== false) await markFollowed(db, [account.id]);
  return { lines, ...out, replay };
}
