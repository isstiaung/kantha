// Import a whole folder (Import → "Import a folder…"): every statement file under it is read, matched to the account (or
// accounts) it belongs to, and listed in one plan in the suggested order; one button then imports the lines in that order, each
// through the commit path of a single import (statementImport.ts).
//
// Rules:
//   - Files: every CSV, TXT, XLS(X) and PDF under the folder, sub-folders included; Markdown, JSON, hidden files and the
//     `dumps/` folder (masked layout dumps) are not statements.
//   - Reader: the bespoke parser that claims the file (detect ≥ 0.5), else the built-in column preset its headers match, else a
//     column mapping the user saved whose columns the file has; otherwise the file is listed as unreadable (the column mapper
//     needs a person).
//   - Accounts: the parser's account hints (AccountHint, one per account a statement covers), else one from the preset's
//     institution and the numbers above its table. A hint goes to the account that already holds this file, else the account
//     sharing one of its numbers (demat, client id, account tail; an IFSC only when one account has it), else the one account
//     of its institution and type; an account whose own number differs is another account. Every match also needs the same
//     institution (by name, the depository participant's aliases, or the plan source both belong to), type and currency: a CAS
//     demat line never lands in Stable, which shares Zerodha's demat. With no account, the catalogue's account for it
//     ("Import into") is created on import: import-derived, not a decision. The user's own choice for a line wins and is kept
//     as a decision (`import.assign`), so a replay reuses it.
//   - Order: the plan source of the file's reader (its document guide), by its import order (banks, Zerodha, the depository
//     CAS, Stable, Wint, …); within a source by the guide's place (tradebooks before the Tax P&L); then by the file's
//     period, then its path. A file covering several accounts keeps its lines in the statement's order.
//   - Status: new; already imported (the same file in that account); overlaps an import (a summary report another one covers,
//     or partly overlaps); nothing new (every row already on the ledger); unreadable; no account. Only new lines import.
//     A file already imported is read again: one the app now keeps more of is new, and an import lacking what its reader
//     records today of the days the file covers gets it in place, its rows untouched (recorded.ts).
//   - A file with any line its reader could not read (a row a column mapping could not read, a running balance that does not
//     add up, a parser's note of a line skipped, dropped or not recognised) is not imported from the folder: its line says
//     "import by hand" and lists the lines; the Import page, one file at a time, is where it is fixed. A reader's
//     other notes are listed on a new line before anything goes in.
//   - The user's answers, each a decision a replay (Start over) reads again: the account of a file read by a layout guessed
//     from its column names alone, which is never imported until the user says (`import.assign`), and how such a file is read
//     (`import.reader`); the account of a file when two of its institution fit and it names neither (`import.assign`);
//     which of two downloads of one period to keep when each has rows the other lacks (`import.pick`).
//   - Each file's own day (its date on disk) is recorded with its import (`params.fileDay`).
//   - Tax documents (src/core/taxdocs: the AIS and the TIS, an intimation, a filed return) are no account's statements. A PDF is
//     offered to their readers first and to the statement readers only when none claims it; a JSON or XML file is offered to
//     them alone, and one none claims is no statement, as before. A claimed file gets one line with no account, after every
//     account's statements (returns, intimations, AIS, TIS; by financial year, then path): new, already imported (the same
//     file by the same reader), or held when its reader says part of it was not read (never imported: a document is kept
//     whole or not at all). A new line is kept through `commitTaxDoc`; nothing follows it, for it changes no transaction.
//
// Pure TS: file access comes in through callbacks.

import type { Db } from "@/core/db/drizzle";
import type { Account, ImportBatch, ImportPreset } from "@/core/db/schema";
import { resolveAccount, resolvePreset, type AccountRef } from "@/core/decisions/refs";
import { pickedDownload, savedReaders } from "@/core/decisions/actions/folderChoices";
import { acquireLedgerLock, dataGeneration } from "@/core/ledgerLock";
import { today, type IsoDate } from "@/core/model/dates";
import { LIABILITY_ACCOUNT_TYPES, type AccountType } from "@/core/model/enums";
import * as repo from "@/core/repo";
import { accountsOfGuide, catalogueAccounts, guideById, PLAN_SOURCES, sourceForAccount, sourceOfGuide, type CatalogueAccount } from "@/core/settle/catalogue";
import { identifiersOf, presetHints } from "./accountHints";
import { READER_GUIDES } from "./readerGuides";
import { NAMED_ACCOUNT_SOURCES } from "./interop/shared";
import { detectAll } from "./bespoke/registry";
import type { AccountHint, ParseInput } from "./bespoke/types";
import { participantMatches } from "./cas/nsdlCdsl";
import { sha256HexBytes } from "./commit";
import { identityKey, sha256Hex } from "./hash";
import type { ColumnMapping } from "./generic/mapping";
import { isPdf } from "./loadGrid";
import { applyRecordedPatch, gridOf, recordedPatch } from "./recorded";
import { markFollowed } from "./unfinished";
import { fileDayOf } from "./fileCovers";
import { balanceContinuity } from "./toTransactions";
import { PdfPasswordError } from "./pdf/extract";
import { cardFactOf, cardKey, cardNames, cardNumberChains, type CardStatementFact } from "./cards/succession";
import type { SavedPasswords } from "./savedPasswords";
import { BUILTIN_PRESETS, findBuiltinPreset, matchBuiltinPreset, normaliseHeader, toColumnMapping, type BuiltinPreset } from "./presets";
import { applyMapping } from "./generic/mapping";
import { afterImportCommitted } from "@/core/decisions";
import { deferReplays } from "@/core/decisions/journal";
import { afterImport } from "./afterImport";
import { afterStatements, changedLedger, closingOf, commitStatement, coversRecorded, datedLinesOf, freshRows, isPeriodSum, linesBeyond, periodConflict, readStatement, summaryOf, templateVersion, toFillRecorded, unreported, type DatedLine, type DownloadSummary, type Reader, type StatementFileInput } from "./statementImport";

export type { Reader };
import type { CanonicalRow, Grid } from "./types";
import { TAX_DOC_READERS, taxDocReaderFor } from "@/core/taxdocs/registry";
import { commitTaxDoc, refreshTaxDoc } from "@/core/taxdocs/store";
import type { TaxDoc, TaxDocKind, TaxDocReader, TaxFiling } from "@/core/taxdocs/types";
import { t, type StringKey } from "@/strings";
import { financialYear, money, withDays } from "@/strings/format";

/** Below this, a parser's claim is ignored, as on the Import page. */
const MIN_CONFIDENCE = 0.5;
export const STATEMENT_EXTENSIONS = ["csv", "txt", "xls", "xlsx", "pdf"] as const;

/** Whether a path under the folder is a statement file to read (see the head of this file). */
/**
 * A chosen folder's place under the statements folder ("banks/jupiter"), or null when it is not inside it (or is the folder
 * itself, or there is no statements folder). Either path separator. A file under it keeps the place it has from the
 * statements folder, so it reads the same whichever folder was opened.
 */
export function placeUnder(statementsFolder: string | undefined, chosen: string): string | null {
  if (!statementsFolder || !/[\\/]statements[\\/]*$/.test(statementsFolder)) return null;
  const norm = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");
  const base = norm(statementsFolder);
  const c = norm(chosen);
  return c.startsWith(`${base}/`) ? c.slice(base.length + 1) : null;
}

export function isStatementPath(relPath: string): boolean {
  const parts = relPath.split(/[\\/]/);
  if (parts.some((p) => p.startsWith(".") || p.toLowerCase() === "dumps")) return false;
  const ext = parts.at(-1)!.split(".").pop()?.toLowerCase() ?? "";
  // a JSON file is the app's own (a setup file) unless it is Ghostfolio's export, which names itself so
  if (ext === "json") return /ghostfolio/i.test(parts.at(-1)!);
  return (STATEMENT_EXTENSIONS as readonly string[]).includes(ext);
}

/** The kinds of file a tax document comes as (src/core/taxdocs): the department's PDFs, a return's JSON or XML. */
export const TAX_DOC_EXTENSIONS = ["pdf", "json", "xml"] as const;

/**
 * Whether a path under the folder may be a tax document: a PDF, JSON or XML file, not hidden and not under `dumps/`. Only a
 * tax-document reader that claims the file makes it one: a JSON or XML file none claims is no statement, as before.
 */
export function isTaxDocPath(relPath: string): boolean {
  const parts = relPath.split(/[\\/]/);
  if (parts.some((p) => p.startsWith(".") || p.toLowerCase() === "dumps")) return false;
  const ext = parts.at(-1)!.split(".").pop()?.toLowerCase() ?? "";
  return (TAX_DOC_EXTENSIONS as readonly string[]).includes(ext);
}

/** Whether the folder import reads a file at all: a statement, or what may be a tax document. */
export const isFolderFile = (relPath: string): boolean => isStatementPath(relPath) || isTaxDocPath(relPath);

// -- Passwords ----------------------------------------------------------------------------------------------------------------

/** What the prompt gives back: the password typed, and whether the owner wants it saved on this computer. */
export interface PasswordAnswer {
  password: string;
  save: boolean;
}

/** The password typed (never saved when it comes back as a bare string), or null when the owner skips the file. */
export type AskPassword = (filename: string, reason: "needed" | "incorrect") => Promise<string | PasswordAnswer | null>;

/**
 * The passwords of one run: a protected PDF is tried with no password, with each password typed in this run, then with each
 * saved one, before the user is asked, so a run of statements asks at most once per password and, once saved, not at
 * all. A typed password is held in memory for the run only; it is saved only when the owner says so at the prompt.
 */
export class RunPasswords {
  private known: string[] = [];
  constructor(
    private readonly ask: AskPassword,
    private readonly saved?: SavedPasswords,
  ) {}

  /** `fn` with the file's password (undefined when it needs none); null when the user gave none. */
  async open<T>(filename: string, fn: (password: string | undefined) => Promise<T>): Promise<{ value: T; password: string | undefined } | null> {
    const tries: (string | undefined)[] = [undefined, ...this.known];
    for (const pw of tries) {
      try {
        const value = await fn(pw);
        if (pw !== undefined) this.usedNow(pw);
        return { value, password: pw };
      } catch (e) {
        if (!(e instanceof PdfPasswordError)) throw e;
      }
    }
    const fromSaved = await this.saved?.trySaved(fn, this.known);
    if (fromSaved) return { value: fromSaved.value, password: fromSaved.password };
    let reason: "needed" | "incorrect" = "needed";
    for (;;) {
      const typed = await this.ask(filename, reason);
      if (typed === null) return null;
      const answer: PasswordAnswer = typeof typed === "string" ? { password: typed, save: false } : typed;
      try {
        const value = await fn(answer.password);
        this.usedNow(answer.password);
        if (answer.save) await this.saved?.remember(answer.password, filename);
        return { value, password: answer.password };
      } catch (e) {
        if (!(e instanceof PdfPasswordError)) throw e;
        reason = "incorrect";
      }
    }
  }

  /**
   * Passwords typed a moment ago for files now handed to this run (the Import page's pick, sent on to the plan): tried with the
   * run's own before anyone is asked again. Held in memory only, as the run's own are.
   */
  alsoTry(passwords: readonly string[]): this {
    for (const p of passwords) if (!this.known.includes(p)) this.known.push(p);
    return this;
  }

  /** The password that just opened a file is the first tried on the next. */
  private usedNow(password: string): void {
    this.known = [password, ...this.known.filter((k) => k !== password)];
  }
}

// -- Reading a file -----------------------------------------------------------------------------------------------------------

export interface FolderEntry {
  /** Absolute path, as the platform reads it. */
  path: string;
  /** Path under the folder, for display and ordering. */
  relPath: string;
}

export interface FolderIo {
  read(path: string): Promise<Uint8Array>;
  passwords: RunPasswords;
  /** The file's own date on disk, as a local calendar day; the import records it as `params.fileDay`. */
  fileDay?: (path: string) => Promise<IsoDate | null>;
  /** The tax-document readers a file is offered to first; the app's own (`TAX_DOC_READERS`) when not given. */
  taxDocReaders?: readonly TaxDocReader[];
}

/** A file a tax-document reader claims, as the plan knows it: its reader and what the document says of itself. */
export interface ScannedTaxDoc {
  reader: TaxDocReader;
  kind: TaxDocKind;
  /** What the document says of itself; null when its reader could not read it (the file's `problem` says why). */
  read: { fy: number; asOf: IsoDate | null; form?: string; filing?: TaxFiling; entries: number } | null;
  /** The document as read for the plan, in memory only: a file already imported is brought up to it (`refreshTaxDoc`). */
  doc?: TaxDoc;
}

/** A file as the plan knows it: what reads it and what it says about its accounts. The bytes are read again on import. */
export interface ScannedFile extends FolderEntry {
  filename: string;
  sha256: string;
  password?: string;
  reader: Reader | null;
  hints: AccountHint[];
  /** The period it covers (a report's own, else its rows' first and last dates), for ordering. */
  period: { from: IsoDate; to: IsoDate } | null;
  /** Why it cannot be imported from the folder, when it cannot. */
  problem: string | null;
  /** What its rows are, whatever the bytes: two downloads of the same report have the same key. Null without rows. */
  rowsKey?: string | null;
  /** The period the file prints, when its reader reads one (a funds statement, a Tax P&L), as against its rows' span. */
  printed?: { from: IsoDate; to: IsoDate; scope?: string } | null;
  /**
   * What the reader left out of the file or could not make add up, as the Import page shows it before anything is committed:
   * the lines a column mapping could not read, a parser's notes, a running balance the rows do not reach.
   */
  notes?: string[];
  /**
   * The lines its reader could not read: rows a column mapping could not read, where its running balance breaks, a
   * parser's notes of lines it skipped, dropped or did not recognise. A file with any is not imported from the folder: it is
   * imported by hand, on the Import page, where the lines are shown and the columns can be mapped again.
   */
  unread?: string[];
  /** The file's own day (its date on disk, never after today), recorded with its import. */
  fileDay?: IsoDate;
  /** A report printing its period: its dated lines, to tell two downloads of one period apart. */
  dated?: DatedLine[];
  /** A card statement's own days and what was owed before and after it: tells a card given a new number from another card. */
  card?: CardStatementFact;
  /** The reader is the user's choice (`import.reader`), not the one the app found. */
  readerChosen?: boolean;
  /** For a file read by its columns: the other ways it can be read (built-in layouts and saved mappings its columns fit). */
  readerOptions?: ReaderOption[];
  /**
   * The file is a tax document (its reader claimed it): no account's statement, so `reader` and `hints` stay empty. Its
   * reader's notes are in `notes` and `unread`, as a statement's are.
   */
  taxDoc?: ScannedTaxDoc;
}

/** A way to read a file by its columns, for the user to choose (`import.reader`): a built-in layout, or a saved mapping (by its row id). */
export type ReaderOption = { kind: "preset"; id: string; label: string; guess: boolean } | { kind: "saved"; id: string; label: string };

/** A reader the user chose for a file (`import.reader`), resolved. */
export type ChosenReader = { kind: "preset"; preset: BuiltinPreset } | { kind: "saved"; preset: ImportPreset };

/** Whether a saved column mapping fits this table: every column it reads is there. */
export function mappingFits(grid: Grid, m: ColumnMapping): boolean {
  const cols = [m.date, ...(m.amount.mode === "debit_credit" ? [m.amount.debit, m.amount.credit] : m.amount.mode === "signed" ? [m.amount.column] : [m.amount.column, m.amount.typeColumn]), m.balance, m.narration].filter((c): c is string => typeof c === "string" && c !== "");
  return cols.length >= 2 && cols.every((c) => grid.headers.includes(c));
}

/** A file's rows as one key, whatever its bytes or row order: what two downloads of the same report share. */
async function rowsKeyOf(rows: readonly CanonicalRow[]): Promise<string | null> {
  if (rows.length === 0) return null;
  return sha256Hex(rows.map((r) => identityKey(r)).sort().join("\n"));
}

/** At most this many of one kind of note are listed on a plan line; the rest are counted. */
const NOTES_SHOWN = 5;
const listed = (items: readonly string[]) => (items.length > NOTES_SHOWN ? t("imports.problem.listMore", { items: items.slice(0, NOTES_SHOWN).join("; "), count: items.length - NOTES_SHOWN }) : items.join("; "));

/**
 * The lines a column mapping could not read, and where the file's running balance breaks (a line missing or misread), one
 * entry each.
 */
function mappingUnread(mapped: ReturnType<typeof applyMapping>, type: AccountType | null): string[] {
  const out = mapped.errors.map((e) => (e.rowIndex >= 0 ? t("imports.note.row", { row: e.rowIndex + 1, text: withDays(e.message) }) : withDays(e.message)));
  const c = balanceContinuity(mapped.rows, type ? { liability: LIABILITY_ACCOUNT_TYPES.has(type) } : {});
  for (const b of c.breaks) {
    const currency = mapped.rows.find((r) => r.rowIndex === b.rowIndex)?.currency ?? "INR";
    const figures = { date: b.tradeDate, statement: money(b.statement, currency), rows: money(b.computed, currency) };
    out.push(b.narration ? t("imports.problem.balanceBreakAt", { ...figures, narration: b.narration }) : t("imports.problem.balanceBreak", { ...figures }));
  }
  return out;
}

/**
 * Notes of nothing unread: a line read and deliberately not booked (an order whose status says it never happened, a fund's
 * units held in demat that are another account's), and a reader that fell back to another way of reading the file (a
 * holdings statement without its headings read line by line), which says each line it then leaves out on its own.
 */
export const READ_ALL_THE_SAME: readonly RegExp[] = [/status "[^"]*"; skipped/i, /held in demat form left out/i, /layout was not recognised: holdings were read line by line/i];

/**
 * Whether a reader's note says a line of the file was not read: skipped, dropped or left alone, not read, not
 * recognised or not understood, misread, or lines read that do not add up to the file's own total.
 */
export function isUnreadNote(note: string): boolean {
  if (READ_ALL_THE_SAME.some((re) => re.test(note))) return false;
  return /\b(skipped|dropped|left alone|could not|cannot|can't|not read|unparsable|unparseable|unreadable|unrecogni[sz]ed|not recogni[sz]ed|not understood|misread|unknown)\b|but the sheet's total is|not the report's own total/i.test(note);
}

/** The plan's note for a file a parser read: what it says beside the lines it could not read. */
function parserNotes(warnings: readonly string[]): string[] {
  return warnings.length > 0 ? [t("imports.problem.readerNotes", { count: warnings.length, notes: listed(warnings) })] : [];
}

/** The ways a table can be read by its columns: the built-in layouts its headers fit (any account type), and the saved mappings that fit it. */
async function readerOptionsFor(bytes: Uint8Array, filename: string, password: string | undefined, grid: Grid, savedPresets: readonly ImportPreset[], accounts: readonly Account[]): Promise<ReaderOption[]> {
  const present = new Set(grid.headers.map(normaliseHeader));
  const out: ReaderOption[] = BUILTIN_PRESETS.filter((p) => p.headerSignature.every((h) => present.has(normaliseHeader(h)))).map((p) => ({ kind: "preset", id: p.id, label: p.label, guess: p.confidence === "guess" }));
  for (const saved of savedPresets) {
    const m = saved.mapping as unknown as ColumnMapping;
    if (!accounts.some((a) => a.id === saved.accountId)) continue;
    const g = await gridOf(bytes, filename, password, m).catch(() => null);
    if (g && mappingFits(g, m)) out.push({ kind: "saved", id: saved.id, label: `Saved mapping "${saved.name}"` });
  }
  return out;
}

function spanOf(rows: readonly CanonicalRow[], dates: readonly IsoDate[] = []): { from: IsoDate; to: IsoDate } | null {
  const all = [...rows.map((r) => r.tradeDate), ...dates].sort();
  return all.length > 0 ? { from: all[0]!, to: all.at(-1)! } : null;
}

export interface ReadFile {
  scanned: ScannedFile;
  input: StatementFileInput;
}

/** A file read by a built-in column layout: its rows, hints and the lines it could not read. */
async function readAsPreset(base: ScannedFile, input: StatementFileInput, grid: Grid, preset: BuiltinPreset): Promise<ReadFile> {
  base.reader = { kind: "preset", id: preset.id, label: preset.label, preset };
  input.grid = grid;
  base.hints = await presetHints({ filename: input.filename, bytes: input.bytes, ...(input.password !== undefined ? { password: input.password } : {}) }, preset, grid);
  const mapped = applyMapping(grid, toColumnMapping(preset, grid, "INR"), { accountType: preset.accountType });
  base.period = spanOf(mapped.rows);
  base.rowsKey = await rowsKeyOf(mapped.rows);
  base.unread = mappingUnread(mapped, preset.accountType);
  return { scanned: base, input };
}

/** A file read by a column mapping the user saved, when its columns fit; null when they do not. */
async function readAsSaved(base: ScannedFile, input: StatementFileInput, saved: ImportPreset, accounts: readonly Account[]): Promise<ReadFile | null> {
  const m = saved.mapping as unknown as ColumnMapping;
  const g = await gridOf(input.bytes, input.filename, input.password, m).catch(() => null);
  const owner = accounts.find((a) => a.id === saved.accountId);
  if (!g || !mappingFits(g, m) || !owner) return null;
  input.grid = g;
  base.reader = { kind: "saved", id: saved.id, label: `Saved mapping "${saved.name}"`, preset: saved };
  const mapped = applyMapping(g, m, { accountType: owner.type });
  base.period = spanOf(mapped.rows);
  base.rowsKey = await rowsKeyOf(mapped.rows);
  base.unread = mappingUnread(mapped, owner.type);
  return { scanned: base, input };
}

/**
 * The tax-document reader that claims a file, or null (`taxDocReaderFor`). A reader that fails on a file it does not know says
 * nothing, and never keeps another reader from its own file; an encrypted PDF's error goes on to the password prompt.
 */
export async function claimingTaxDocReader(input: ParseInput, readers?: readonly TaxDocReader[]): Promise<TaxDocReader | null> {
  const quiet = (r: TaxDocReader): TaxDocReader => ({
    id: r.id,
    kind: r.kind,
    label: r.label,
    read: (i) => r.read(i),
    detect: async (i) => {
      try {
        return await r.detect(i);
      } catch (e) {
        if (e instanceof PdfPasswordError) throw e;
        return 0;
      }
    },
  });
  const all = readers ?? TAX_DOC_READERS;
  if (all.length === 0) return null;
  const claimed = await taxDocReaderFor(input, all.map(quiet));
  return claimed ? (all.find((r) => r.id === claimed.id) ?? null) : null;
}

/** A file a tax-document reader claims, read: what the document says of itself and its reader's notes. Never throws. */
async function readAsTaxDoc(base: ScannedFile, input: StatementFileInput, reader: TaxDocReader): Promise<ReadFile> {
  base.taxDoc = { reader, kind: reader.kind, read: null };
  try {
    const doc = await reader.read({ filename: input.filename, bytes: input.bytes, ...(input.password !== undefined ? { password: input.password } : {}) });
    base.taxDoc = { reader, kind: doc.kind, read: { fy: doc.fy, asOf: doc.asOf, ...(doc.form !== undefined ? { form: doc.form } : {}), ...(doc.filing !== undefined ? { filing: doc.filing } : {}), entries: doc.entries.length }, doc };
    base.notes = parserNotes(doc.warnings.filter((w) => !isUnreadNote(w)).map(withDays));
    base.unread = doc.warnings.filter(isUnreadNote).map(withDays);
  } catch (e) {
    base.problem = t("imports.taxDocs.plan.couldNotRead", { reader: reader.label, reason: e instanceof Error ? e.message : String(e) });
  }
  return { scanned: base, input };
}

/**
 * Read a file: its reader, its hints and its period (see the head of this file). `chosen` is the reader the user chose for it
 * (`import.reader`), which comes first. Never throws for a bad file.
 */
export async function scanFile(entry: FolderEntry, io: FolderIo, savedPresets: readonly ImportPreset[], accounts: readonly Account[] = [], chosenFor?: (sha256: string) => ChosenReader | undefined): Promise<ReadFile> {
  const filename = entry.relPath.split(/[\\/]/).pop() ?? entry.relPath;
  const base: ScannedFile = { ...entry, filename, sha256: "", reader: null, hints: [], period: null, problem: null, rowsKey: null, printed: null };
  let bytes: Uint8Array;
  try {
    bytes = await io.read(entry.path);
    base.sha256 = await sha256HexBytes(bytes);
  } catch (e) {
    return { scanned: { ...base, problem: t("imports.problem.cannotOpen", { reason: e instanceof Error ? e.message : String(e) }) }, input: { filename, bytes: new Uint8Array(), sha256: "" } };
  }
  const input: StatementFileInput = { filename, bytes, sha256: base.sha256 };
  // the file's own day: its date on disk, never after today
  const onDisk = io.fileDay ? await io.fileDay(entry.path).catch(() => null) : null;
  if (onDisk) {
    const now = today();
    base.fileDay = onDisk < now ? onDisk : now;
    input.day = base.fileDay;
  }
  // a file that may be a tax document is offered to those readers first; a JSON or XML file to them alone
  const mayBeTaxDoc = isTaxDocPath(entry.relPath);
  const taxDocOnly = mayBeTaxDoc && !isStatementPath(entry.relPath);
  try {
    const opened = await io.passwords.open(filename, async (pw): Promise<{ taxReader: TaxDocReader | null; grid: Grid | undefined; dets: Awaited<ReturnType<typeof detectAll>> }> => {
      // a tax document is no account's statement: a file one of its readers claims never reaches a statement reader
      const taxReader = mayBeTaxDoc ? await claimingTaxDocReader({ filename, bytes, ...(pw !== undefined ? { password: pw } : {}) }, io.taxDocReaders) : null;
      if (taxReader || taxDocOnly) return { taxReader, grid: undefined, dets: [] };
      const grid = await gridOf(bytes, filename, pw).catch((e: unknown) => {
        if (e instanceof PdfPasswordError) throw e;
        return undefined; // a workbook a parser reads sheet by sheet need not make one table
      });
      const dets = await detectAll({ filename, bytes, ...(grid ? { grid } : {}), ...(pw !== undefined ? { password: pw } : {}) });
      return { taxReader: null, grid, dets };
    });
    if (!opened) return { scanned: { ...base, problem: t("imports.problem.noPassword") }, input };
    const { grid, dets, taxReader } = opened.value;
    if (opened.password !== undefined) {
      base.password = opened.password;
      input.password = opened.password;
    }
    if (taxReader) return await readAsTaxDoc(base, input, taxReader);
    // a JSON or XML file no tax-document reader claims is no statement (the plan leaves it out, as before)
    if (taxDocOnly) return { scanned: { ...base, problem: t("imports.problem.noReader") }, input };
    if (grid) input.grid = grid;
    const best = dets[0];
    const claimed = best && best.confidence >= MIN_CONFIDENCE;
    // a table read by a guessed layout, a saved mapping or the user's choice can be read another way, as the user chooses:
    // the layouts and saved mappings its columns fit
    const withOptions = async (read: ReadFile): Promise<ReadFile> => {
      const r = read.scanned.reader;
      if (grid && (read.scanned.readerChosen || r?.kind === "saved" || (r?.kind === "preset" && r.preset.confidence === "guess"))) read.scanned.readerOptions = await readerOptionsFor(bytes, filename, input.password, grid, savedPresets, accounts);
      return read;
    };
    const chosen = chosenFor?.(base.sha256);
    if (chosen && !claimed) {
      const read = chosen.kind === "preset" ? (grid ? await readAsPreset(base, input, grid, chosen.preset) : null) : await readAsSaved(base, input, chosen.preset, accounts);
      if (read) {
        read.scanned.readerChosen = true;
        return withOptions(read);
      }
    }
    if (claimed) {
      const parser = best.parser;
      base.reader = { kind: "parser", id: parser.id, label: parser.label, parser };
      const parsed = await parser.parse({ filename, bytes, ...(grid ? { grid } : {}), ...(input.password !== undefined ? { password: input.password } : {}) }, { accountCurrency: "INR" });
      base.hints = parsed.accountHints ?? [];
      base.period = parsed.period ?? spanOf(parsed.rows, parsed.checkpoints.map((c) => c.date));
      base.printed = parsed.period ?? null;
      base.rowsKey = await rowsKeyOf(parsed.rows);
      // a reader writes a day as the app keeps it; on the plan a day is shown as a day (which note is which is read first)
      base.notes = parserNotes(parsed.warnings.filter((w) => !isUnreadNote(w)).map(withDays));
      base.unread = parsed.warnings.filter(isUnreadNote).map(withDays);
      if (parsed.period) base.dated = datedLinesOf(parsed);
      const card = cardFactOf(parsed);
      if (card) base.card = card;
      return { scanned: base, input };
    }
    const preset = grid ? matchBuiltinPreset(grid) : null;
    if (grid && preset) return withOptions(await readAsPreset(base, input, grid, preset));
    for (const saved of savedPresets) {
      const read = await readAsSaved(base, input, saved, accounts);
      if (read) return withOptions(read);
    }
    return { scanned: { ...base, problem: t("imports.problem.noReader") }, input };
  } catch (e) {
    return { scanned: { ...base, problem: e instanceof Error ? e.message : String(e) }, input };
  }
}

export { READER_GUIDES };

// -- Accounts -----------------------------------------------------------------------------------------------------------------

/** A new account the import creates: the catalogue's, or the one the user chose by name. */
export type NewAccount = Pick<CatalogueAccount, "institution" | "name" | "type" | "currency" | "country">;

export type Target =
  | { kind: "existing"; account: Account; by: string }
  | { kind: "new"; account: NewAccount; by: string }
  /** No account yet: the user chooses. `choices`: the accounts that fit equally, when the file does not say which. */
  | { kind: "none"; reason: string; choices?: Account[] }
  | { kind: "skip"; by: string };

/** The account types a reader's file goes into. */
function readerTypes(reader: Reader): AccountType[] {
  if (reader.kind === "parser") return reader.parser.accountTypes;
  if (reader.kind === "preset") return [reader.preset.accountType];
  return [];
}

/** A demat holds securities: a broker or a platform delivering into one, never a fund-folio set. */
const DEMAT_TYPES: ReadonlySet<AccountType> = new Set(["broker", "bond_platform", "fd_platform"]);

/** Whether an account (or a catalogue one) is the hint's institution: by name, a participant's alias, or the plan source both belong to. */
export function sameInstitution(hintInstitution: string, a: { institution: string; name: string; type: AccountType }): boolean {
  if (!hintInstitution.trim()) return false;
  const norm = (s: string) => s.trim().toLowerCase().replace(/\s+/g, " ");
  if (norm(hintInstitution) === norm(a.institution)) return true;
  // a card's name is its product ("Platinum Card", "Credit card"), which says nothing of who issued it
  if (participantMatches(hintInstitution, a.type === "credit_card" ? { institution: a.institution, name: "" } : a)) return true;
  const mine = sourceForAccount(a);
  const theirs = sourceForAccount({ institution: hintInstitution, name: "", type: a.type });
  return mine !== null && theirs !== null && mine.id === theirs.id && mine.institutionMatch.test(hintInstitution);
}

export interface PlaceContext {
  accounts: readonly Account[];
  reader: Reader;
  filename: string;
  sha256: string;
  batches: readonly ImportBatch[];
}

/** The institution a hint names, else the one the file's guide or its name names (a platform's table says nothing of itself). */
function hintWithInstitution(hint: AccountHint | null, ctx: PlaceContext): AccountHint | null {
  if (hint && hint.institution.trim()) return hint;
  const types = readerTypes(ctx.reader);
  const guideId = READER_GUIDES[ctx.reader.id];
  // the account the guide says to import into, though another guide may name it first (fd-advice-hdfc: "HDFC · Savings")
  const guideAccount = guideId ? accountsOfGuide(guideId).find((c) => types.length === 0 || types.includes(c.type)) : undefined;
  if (guideAccount) return { ...(hint ?? {}), institution: guideAccount.institution, accountType: hint?.accountType ?? guideAccount.type };
  const byName = PLAN_SOURCES.find((s) => types.includes(s.accountType) && s.institutionMatch.test(ctx.filename));
  if (byName) return { ...(hint ?? {}), institution: byName.institution.replace(/\s*\(.*\)$/, ""), accountType: hint?.accountType ?? byName.accountType };
  return null;
}

/** The account types a hint may go into. */
function typesFor(hint: AccountHint, reader: Reader): AccountType[] {
  if (hint.accountType) return [hint.accountType];
  const types = readerTypes(reader);
  return hint.demat ? types.filter((t) => DEMAT_TYPES.has(t)) : types;
}

const SAME_NUMBER: readonly { key: "demat" | "client_id" | "last4"; hint: "demat" | "clientId" | "last4"; label: StringKey }[] = [
  { key: "demat", hint: "demat", label: "imports.placedBy.demat" },
  { key: "client_id", hint: "clientId", label: "imports.placedBy.clientId" },
  { key: "last4", hint: "last4", label: "imports.placedBy.accountNumber" },
];

/** Where one hint of a file goes (see the head of this file). */
export function placeHint(hintIn: AccountHint | null, ctx: PlaceContext): Target {
  if (ctx.reader.kind === "saved") {
    const owner = ctx.reader.preset.accountId;
    const a = ctx.accounts.find((x) => x.id === owner);
    return a ? { kind: "existing", account: a, by: t("imports.placedBy.savedLayout") } : { kind: "none", reason: t("imports.reason.layoutAccountGone") };
  }
  // files naming their accounts row by row (the owner's record, Ghostfolio's export)
  if (ctx.reader.kind === "parser" && NAMED_ACCOUNT_SOURCES.has(ctx.reader.id) && hintIn) return placeTemplateHint(hintIn, ctx);
  const hint = hintWithInstitution(hintIn, ctx);
  if (!hint) return { kind: "none", reason: t("imports.reason.notSaid") };
  const types = typesFor(hint, ctx.reader);
  const fits = (a: Pick<Account, "institution" | "name" | "type" | "currency">) => types.includes(a.type) && (hint.currency === undefined || a.currency === hint.currency) && sameInstitution(hint.institution, a);
  // a card given a new number is the account under any number it has had
  const sameNumber = (a: Account, n: (typeof SAME_NUMBER)[number]) => a.identifiers[n.key] === hint[n.hint] || (n.key === "last4" && a.identifiers.last4 !== undefined && (hint.cardNumbers ?? []).includes(a.identifiers.last4));
  // an account whose own number differs is another account
  const differs = (a: Account) => SAME_NUMBER.some((n) => hint[n.hint] !== undefined && a.identifiers[n.key] !== undefined && !sameNumber(a, n));
  const candidates = ctx.accounts.filter((a) => fits(a) && !differs(a));
  const imported = candidates.find((a) => ctx.batches.some((b) => b.sha256 === ctx.sha256 && b.accountId === a.id));
  if (imported) return { kind: "existing", account: imported, by: t("imports.placedBy.importedBefore") };
  for (const n of SAME_NUMBER) {
    const v = hint[n.hint];
    const hit = v !== undefined ? candidates.find((a) => sameNumber(a, n)) : undefined;
    if (hit) return { kind: "existing", account: hit, by: t(n.label) };
  }
  if (hint.ifsc) {
    const same = candidates.filter((a) => a.identifiers.ifsc === hint.ifsc);
    if (same.length === 1) return { kind: "existing", account: same[0]!, by: t("imports.placedBy.ifsc") };
  }
  if (candidates.length === 1) return { kind: "existing", account: candidates[0]!, by: t("imports.placedBy.institutionAndType") };
  // two accounts of the institution fit and nothing in the file says which: the user chooses, once (`import.assign`);
  // the numbers the file prints are then written onto the account chosen, so its next file finds it by them
  if (candidates.length > 1) {
    const names = candidates.map((a) => a.name).join(", ");
    return { kind: "none", reason: t("imports.reason.severalFit", { count: candidates.length, institution: hint.institution, names }), choices: candidates };
  }
  // none yet: the catalogue's account for it, the reader's own guide's first
  const guideId = READER_GUIDES[ctx.reader.id];
  const fromCatalogue = catalogueAccounts()
    .filter((c) => fits(c) && (hint.currency !== undefined || c.currency === "INR" || types.length === 1))
    .sort((x, y) => Number(!!guideId && y.guideIds.includes(guideId)) - Number(!!guideId && x.guideIds.includes(guideId)));
  const ca = fromCatalogue[0];
  // a statement that names what it is a statement of (a card's own name) names the new account: two cards of one issuer are told apart
  if (ca) return { kind: "new", account: { institution: ca.institution, name: hint.name?.trim() || ca.name, type: ca.type, currency: ca.currency, country: ca.country }, by: t("imports.placedBy.guide", { title: guideById(guideId ?? ca.guideId).title }) };
  return { kind: "none", reason: hint.part ? t("imports.reason.noAccountPart", { institution: hint.institution, part: hint.part }) : t("imports.reason.noAccount", { institution: hint.institution }) };
}

/** A word for an account's name, when the owner's record names only its institution and no account or guide names one. */
export const TEMPLATE_ACCOUNT_NAME: Readonly<Partial<Record<AccountType, string>>> = { broker: "Broker", bank: "Savings" };

/**
 * Where an account the owner's CSV template names goes: the account of that institution and name (either case); else,
 * when the label names only an institution, or no account has that name, the one account of the institution; two or more:
 * the user chooses (`import.assign`); none: a new account as the label names it, the
 * catalogue's for that institution when the label names no account.
 */
function placeTemplateHint(hint: AccountHint, ctx: PlaceContext): Target {
  const same = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
  const imported = ctx.accounts.find((a) => ctx.batches.some((b) => b.sha256 === ctx.sha256 && b.accountId === a.id) && same(a.institution, hint.institution) && (hint.name === undefined || same(a.name, hint.name)));
  if (imported) return { kind: "existing", account: imported, by: t("imports.placedBy.importedBefore") };
  if (hint.name !== undefined) {
    const named = ctx.accounts.find((a) => same(a.institution, hint.institution) && same(a.name, hint.name!));
    if (named) return { kind: "existing", account: named, by: t("imports.placedBy.nameInStatement") };
  }
  let ofInstitution = ctx.accounts.filter((a) => same(a.institution, hint.institution));
  // a loose match on the institution's words only when the file names no account: a file that names one is that account's, never
  // another's because a word of one name appears in the other
  if (ofInstitution.length === 0 && hint.name === undefined) ofInstitution = ctx.accounts.filter((a) => sameInstitution(hint.institution, a));
  if (ofInstitution.length === 1) return { kind: "existing", account: ofInstitution[0]!, by: t("imports.placedBy.onlyAccount", { institution: hint.institution }) };
  if (ofInstitution.length > 1) {
    return { kind: "none", reason: t("imports.reason.severalFitNamed", { count: ofInstitution.length, institution: hint.institution, names: ofInstitution.map((a) => a.name).join(", "), said: hint.part ?? hint.institution }), choices: ofInstitution };
  }
  // a known institution's own type (INDmoney is a broker), else the hint's
  const type = PLAN_SOURCES.find((s) => s.institutionMatch.test(hint.institution))?.accountType ?? hint.accountType ?? "broker";
  const fromCatalogue = hint.name === undefined ? catalogueAccounts().find((c) => sameInstitution(hint.institution, c) && c.type === type) : undefined;
  if (fromCatalogue) return { kind: "new", account: { institution: fromCatalogue.institution, name: fromCatalogue.name, type: fromCatalogue.type, currency: fromCatalogue.currency, country: fromCatalogue.country }, by: t("imports.placedBy.guide", { title: guideById(fromCatalogue.guideId).title }) };
  return { kind: "new", account: { institution: hint.institution.trim(), name: hint.name?.trim() ?? TEMPLATE_ACCOUNT_NAME[type] ?? "Account", type, currency: hint.currency ?? "INR", country: "IN" }, by: t("imports.placedBy.nameInStatement") };
}

/** A hint's key within its file, for the user's choice of account (`import.assign`). */
export function hintKey(h: AccountHint | null): string {
  if (!h) return "file";
  return [h.part ?? "", h.currency ?? "", h.demat ?? ""].join("|");
}

/** The user's choices of account per file and hint, from the journal: the latest for each. Null account: do not import that line. */
export async function savedAssignments(db: Db): Promise<Map<string, AccountRef | null>> {
  const out = new Map<string, AccountRef | null>();
  for (const d of await repo.listDecisions(db)) {
    if (d.kind !== "import.assign") continue;
    const p = d.payload as { sha256?: unknown; part?: unknown; account?: unknown };
    if (typeof p.sha256 !== "string" || typeof p.part !== "string") continue;
    out.set(`${p.sha256}:${p.part}`, (p.account ?? null) as AccountRef | null);
  }
  return out;
}

async function assignedTarget(db: Db, ref: AccountRef | null): Promise<Target> {
  if (ref === null) return { kind: "skip", by: "your choice" };
  const r = await resolveAccount(db, ref);
  if ("found" in r) return { kind: "existing", account: r.found, by: "your choice" };
  return { kind: "new", account: { institution: ref.institution, name: ref.name, type: ref.type, currency: ref.currency, country: catalogueAccounts().find((c) => c.institution === ref.institution && c.name === ref.name)?.country ?? "IN" }, by: "your choice" };
}

// -- The plan -----------------------------------------------------------------------------------------------------------------

export type LineStatus = "new" | "imported" | "overlap" | "nothing_new" | "unreadable" | "no_account" | "skipped" | "by_hand" | "choose";

const LINE_STATUS_LABEL_KEYS: Record<LineStatus, StringKey> = {
  new: "imports.status.new",
  imported: "imports.status.alreadyImported",
  overlap: "imports.status.overlap",
  nothing_new: "imports.status.alreadyImported",
  unreadable: "imports.status.couldNotRead",
  no_account: "imports.status.noAccount",
  skipped: "imports.status.skipped",
  by_hand: "imports.status.byHand",
  choose: "imports.status.chooseOne",
};

/** A line's status as the plan shows it. */
export const lineStatusLabel = (status: LineStatus): string => t(LINE_STATUS_LABEL_KEYS[status]);

export interface PlanLine {
  /** `<sha256>:<hint key>`, or the path for a file that could not be read. */
  id: string;
  file: ScannedFile;
  hint: AccountHint | null;
  hintKey: string;
  target: Target;
  status: LineStatus;
  /** What the status rests on: "12 new rows", "already imported as …", "replaces …". */
  detail: string;
  /** What looks wrong about the file against the others in the folder: a second download of one, the wrong year, a gap. */
  warnings?: string[];
  /** A file already imported into the account that goes in again because the app now keeps more of it. */
  upgrade?: boolean;
  /** Two or more downloads of one period, each with rows the others lack: the user keeps one (status "choose"). */
  choice?: { period: { from: IsoDate; to: IsoDate; scope?: string }; downloads: DownloadSummary[] };
  /** The file is read by a built-in layout guessed from its column names alone: its label. */
  guess?: string;
  order: { source: number; rank: number; date: string; path: string; part: number };
}

/** The plan source a line is ordered by: its reader's guide's, else its account's. */
function orderOf(file: ScannedFile, target: Target, part: number): PlanLine["order"] {
  const guideId = file.reader ? READER_GUIDES[file.reader.id] : undefined;
  let source = guideId ? sourceOfGuide(guideId) : null;
  if (!source && (target.kind === "existing" || target.kind === "new")) source = sourceForAccount(target.account);
  const sourceRank = source ? PLAN_SOURCES.indexOf(source) : PLAN_SOURCES.length;
  const rank = source && guideId ? Math.max(0, source.guides.indexOf(guideId)) : 0;
  return { source: sourceRank, rank, date: file.period?.from ?? "9999-99-99", path: file.relPath, part };
}

export function compareLines(x: PlanLine, y: PlanLine): number {
  const a = x.order;
  const b = y.order;
  return a.source - b.source || a.rank - b.rank || a.date.localeCompare(b.date) || a.path.localeCompare(b.path) || a.part - b.part;
}

/**
 * The file already imported into this account, read again as it is now: an import its reader has since learned to keep more
 * of (its sold lots, its dividends) goes in again, replacing it, as the Import page offers; an import that lacks what
 * the reader records today of its days (its printed period) or of its card (its rewards) is brought up to it in place, its rows untouched
 * (recorded.ts). Otherwise there is nothing to do.
 */
async function statusOfImported(db: Db, read: ReadFile, account: Account, same: ImportBatch, part?: string): Promise<{ status: LineStatus; detail: string; upgrade?: boolean }> {
  const already = { status: "imported" as const, detail: t("imports.detail.alreadyImportedAs", { file: same.filename }) };
  const reader = read.scanned.reader;
  if (!reader) return already;
  const day = fileDayOf(same);
  const r = await readStatement({ ...read.input, ...(day ? { day } : {}) }, reader, account, part);
  const conflict = await periodConflict(db, r, account.id);
  // the same bytes are no duplicate only when the app now keeps more of them: the import of them is replaced
  if (conflict?.replaces) return { status: "new", detail: t("imports.detail.bringsMore", { files: conflict.replaces!.join(", ") }), upgrade: true };
  const patch = recordedPatch(same, r);
  if (patch) {
    await applyRecordedPatch(db, same.id, patch);
    // only the card's own facts were missing (a statement imported before its reader read its rewards): said as that
    const onlyCard = Object.keys(patch).every((k) => k === "card");
    return { ...already, detail: t(onlyCard ? "imports.detail.alreadyCardRecorded" : "imports.detail.alreadyNowRecorded", { file: same.filename }) };
  }
  return already;
}

/** The status of a line whose target is an existing account: read the file as it would go in, and ask what it adds. */
type LineState = { status: LineStatus; detail: string; upgrade?: boolean; choice?: PlanLine["choice"] };

async function statusFor(db: Db, read: ReadFile, target: Target, batches: readonly ImportBatch[], part?: string): Promise<LineState> {
  if (target.kind === "skip") return { status: "skipped", detail: t("imports.detail.youChoseNot") };
  if (target.kind === "none") return { status: "no_account", detail: target.reason };
  if (!read.scanned.reader) return { status: "unreadable", detail: read.scanned.problem ?? "" };
  if (target.kind === "new") return { status: "new", detail: t("imports.detail.newAccount", { account: `${target.account.institution} · ${target.account.name}` }) };
  const account = target.account;
  const same = batches.find((b) => b.sha256 === read.scanned.sha256 && b.accountId === account.id);
  if (same) return statusOfImported(db, read, account, same, part);
  const r = await readStatement(read.input, read.scanned.reader, account, part);
  // the owner's record, version by version: a later version in stands; an earlier one this changes is replaced whole
  const version = await templateVersion(db, r, account.id);
  if (version?.later) return { status: "nothing_new", detail: t("imports.skip.laterVersion", { file: r.file.filename, day: version.later.day }) };
  if (version && version.replaces.length > 0) return { status: "new", detail: t("imports.detail.replacesImportOf", { files: version.replaces.map((b) => t("imports.detail.fileOfDay", { file: b.filename, day: String(b.params.fileDay ?? b.importedAt.slice(0, 10)) })).join(", ") }) };
  const conflict = await periodConflict(db, r, account.id);
  if (conflict?.choose && r.parsed?.period) return { status: "choose", detail: conflict.skip ?? "", choice: { period: r.parsed.period, downloads: conflict.choose } };
  if (conflict?.skip) return { status: conflict.nothingNew ? "nothing_new" : conflict.imported ? "imported" : "overlap", detail: conflict.skip };
  // a report's period sums (`isPeriodSum`) differ between two downloads of its period: only its dated rows are new or not
  const fresh = (await freshRows(db, r, account.id)).filter((row) => !isPeriodSum(row));
  const holdings = (r.parsed?.checkpoints ?? []).some((c) => c.kind === "holding");
  // dividends, interest and sold lots another import of the source already reports are not new (I6)
  const reported = await unreported(
    db,
    r.source,
    account.id,
    (r.parsed?.reportedIncome ?? []).map((x) => ({ kind: x.kind, date: x.date, isin: x.instrumentRef.isin ?? null, symbol: x.instrumentRef.symbol ?? null, amount: x.amount, currency: x.currency })),
    (r.parsed?.lots ?? []).map((l) => ({ ...l, isin: l.instrumentRef.isin ?? null, symbol: l.instrumentRef.symbol ?? null })),
  );
  const extras = holdings || (r.parsed?.instrumentsSeen ?? []).some((s) => s.terms) || reported.income.length > 0 || reported.lots.length > 0;
  const closing = closingOf(r);
  const newBalance = closing ? !(await repo.hasBalanceCheckpoint(db, account.id, closing.date, closing.balance)) : false;
  // a report printing a period no import of it covers yet is recorded even with nothing new in it: it goes in. One
  // whose very period an import already records has nothing to add: a second download of an empty year kept in the folder
  // would otherwise replace the first, and the first replace it back, at every reading of the folder
  const period = r.parsed?.period;
  const recorded =
    period !== undefined
      ? batches.find((b) => {
          const p = b.params.period as { from?: unknown; to?: unknown; scope?: unknown } | undefined;
          return b.source === r.source && b.accountId === account.id && p?.from === period.from && p?.to === period.to && (p?.scope ?? "") === (period.scope ?? "");
        })
      : undefined;
  // a table statement that prints a period reaching days no import of the account covers yet goes in the same way
  const recordsPeriod = (period !== undefined && r.reader.kind === "parser" && !recorded) || (r.covers !== undefined && !coversRecorded(batches, account.id, r.covers));
  // the owner's record with lines to fill that no import of it records yet: recorded, so To settle lists them
  const fillNew = r.parsed?.toFill?.length ? !(await toFillRecorded(db, account.id, r.source, r.file.filename, r.parsed.toFill)) : false;
  if (fresh.length === 0 && !extras && !newBalance && !recordsPeriod && !fillNew) {
    const dated = r.rows.filter((row) => !isPeriodSum(row)).length;
    const detail =
      dated < r.rows.length && recorded && period
        ? t("imports.detail.recordsDated", { file: recorded.filename, from: period.from, to: period.to })
        : r.rows.length > 0
          ? t("imports.detail.everyRowImported", { count: r.rows.length })
          : recorded && period
            ? t("imports.skip.alreadyRecords", { file: recorded.filename, from: period.from, to: period.to })
            : t("imports.detail.nothingForAccount");
    return { status: "nothing_new", detail };
  }
  const what = fresh.length > 0 ? t("imports.detail.newRows", { count: fresh.length }) : holdings ? t("imports.detail.holdings") : extras || newBalance ? t("imports.detail.whatItReports") : t("imports.detail.recordsPeriod", { from: r.parsed!.period!.from, to: r.parsed!.period!.to });
  return { status: "new", detail: conflict?.replaces ? t("imports.detail.withReplaces", { what, files: conflict.replaces.join(", ") }) : what };
}

export interface FolderPlan {
  lines: PlanLine[];
  files: ScannedFile[];
}

/** What a line says of a file with lines its reader could not read. */
function byHand(unread: readonly string[]): string {
  return t("imports.detail.byHand", { count: unread.length, rows: listed(unread) });
}

/** The lines of one read file, placed and with their status. */
export async function linesFor(db: Db, read: ReadFile): Promise<PlanLine[]> {
  const f = read.scanned;
  if (f.taxDoc) return [await taxDocLine(db, f)];
  if (!f.reader) {
    const target: Target = { kind: "none", reason: f.problem ?? "" };
    return [{ id: f.sha256 ? `${f.sha256}:file` : f.path, file: f, hint: null, hintKey: "file", target, status: "unreadable", detail: f.problem ?? "", order: orderOf(f, target, 0) }];
  }
  const accounts = await repo.listAccounts(db);
  const batches = await repo.listImportBatches(db);
  const assigned = await savedAssignments(db);
  const hints: (AccountHint | null)[] = f.hints.length > 0 ? f.hints : [null];
  // read by a layout guessed from its column names alone: the guess is kept, the account asked for
  const guess = f.reader.kind === "preset" && f.reader.preset.confidence === "guess" ? f.reader.label : undefined;
  const out: PlanLine[] = [];
  for (const [k, hint] of hints.entries()) {
    const key = hintKey(hint);
    const choice = assigned.get(`${f.sha256}:${key}`);
    let target: Target;
    if (choice !== undefined) target = await assignedTarget(db, choice);
    else if (guess) {
      // a file imported before (by hand, on the Import page) is where it went
      const before = batches.find((b) => b.sha256 === f.sha256 && b.accountId !== null);
      const account = before ? accounts.find((a) => a.id === before.accountId) : undefined;
      target = account
        ? { kind: "existing", account, by: t("imports.placedBy.importedBefore") }
        : { kind: "none", reason: t("imports.reason.guessed", { reader: guess }) };
    } else target = placeHint(hint, { accounts, reader: f.reader, filename: f.filename, sha256: f.sha256, batches });
    let status: LineState;
    try {
      status = await statusFor(db, read, target, batches, hint?.part);
    } catch (e) {
      status = { status: "unreadable", detail: e instanceof Error ? e.message : String(e) };
    }
    // a file with a line its reader could not read is never imported from the folder
    if (status.status === "new" && (f.unread?.length ?? 0) > 0) status = { status: "by_hand", detail: byHand(f.unread!) };
    out.push({ id: `${f.sha256}:${key}`, file: f, hint, hintKey: key, target, ...status, ...(guess ? { guess } : {}), order: orderOf(f, target, k) });
  }
  return out;
}

// -- Tax documents ------------------------------------------------------------------------------------------------------------

/** Tax documents come after every account's statements and every file no reader read: returns, intimations, the AIS, the TIS. */
const TAX_DOCS_AFTER = 1_000_000;
const TAX_DOC_ORDER: Record<TaxDocKind, number> = { itr: 0, intimation: 1, ais: 2, tis: 3 };

const TAX_DOC_NAME: Record<TaxDocKind, StringKey> = {
  ais: "imports.taxDocs.plan.name.ais",
  tis: "imports.taxDocs.plan.name.tis",
  itr: "imports.taxDocs.plan.name.itr",
  intimation: "imports.taxDocs.plan.name.intimation",
};
/** What the day a document gives for itself is: the AIS and the TIS are generated, a return is filed, an intimation is dated. */
const TAX_DOC_DAY: Record<TaxDocKind, StringKey> = {
  ais: "imports.taxDocs.plan.label.generated",
  tis: "imports.taxDocs.plan.label.generated",
  itr: "imports.taxDocs.plan.label.filed",
  intimation: "imports.taxDocs.plan.label.dated",
};
const TAX_FILING_NAME: Partial<Record<TaxFiling, StringKey>> = {
  revised: "imports.taxDocs.plan.name.revised",
  belated: "imports.taxDocs.plan.name.belated",
  updated: "imports.taxDocs.plan.name.updated",
};

/**
 * A tax document as a plan line names it, where a statement's line names its account: its kind (a return's form, an
 * intimation's section), its financial year and the day it gives for itself ("AIS · FY 2025-26 · generated 28 Dec 2026"). One
 * its reader could not read is named by that reader.
 */
export function taxDocLabel(tax: ScannedTaxDoc): string {
  const r = tax.read;
  if (!r) return tax.reader.label;
  let name = t(TAX_DOC_NAME[tax.kind]);
  if (tax.kind === "intimation" && r.form) name = t("imports.taxDocs.plan.name.intimationUnder", { section: r.form });
  if (tax.kind === "itr") {
    if (r.form) name = r.form;
    const filing = r.filing ? TAX_FILING_NAME[r.filing] : undefined;
    if (filing) name = t(filing, { name });
  }
  const year = financialYear(r.fy);
  return r.asOf ? t(TAX_DOC_DAY[tax.kind], { name, year, day: r.asOf }) : t("imports.taxDocs.plan.label.undated", { name, year });
}

/**
 * The one line of a tax document: no account. Not read by its reader: could not read. The same file already imported by the
 * same reader: already imported. A note of its reader that part of it was not read: held, with the notes listed, as a
 * statement's unread lines are, and never imported from anywhere: a document is kept whole or not at all. Else new.
 */
async function taxDocLine(db: Db, f: ScannedFile): Promise<PlanLine> {
  const tax = f.taxDoc!;
  const line = (status: LineStatus, detail: string): PlanLine => ({
    id: `${f.sha256}:file`,
    file: f,
    hint: null,
    hintKey: "file",
    target: { kind: "none", reason: "" },
    status,
    detail,
    order: { source: TAX_DOCS_AFTER + TAX_DOC_ORDER[tax.kind], rank: 0, date: tax.read ? String(tax.read.fy) : "9999", path: f.relPath, part: 0 },
  });
  if (!tax.read) return line("unreadable", f.problem ?? "");
  const same = (await repo.listImportBatches(db)).find((b) => b.sha256 === f.sha256 && b.source === tax.reader.id);
  if (same) {
    // read again as it is now: what its reader makes of it today replaces what was kept, in place (as recorded.ts does for a
    // statement), unless today's reading left part of it unread
    const refreshed = tax.doc !== undefined && (f.unread?.length ?? 0) === 0 && (await refreshTaxDoc(db, same.id, tax.doc));
    return line("imported", t(refreshed ? "imports.taxDocs.plan.alreadyNowReadAgain" : "imports.detail.alreadyImportedAs", { file: same.filename }));
  }
  if ((f.unread?.length ?? 0) > 0) return line("by_hand", t("imports.taxDocs.plan.held", { count: f.unread!.length, notes: listed(f.unread!) }));
  return line("new", t("imports.taxDocs.plan.new", { count: tax.read.entries }));
}

/**
 * Keep one tax document of the plan: the file read again as it goes in (its bytes must be those the plan read), and written
 * through `commitTaxDoc` with a copy of the file kept as for a statement. It has no account and changes no transaction, so none
 * of the steps that follow a statement run for it. Counted as a file: done, skipped (imported meanwhile) or failed.
 */
async function importTaxDoc(db: Db, line: PlanLine, io: FolderRunIo, result: FolderRunResult): Promise<LineRunState> {
  const f = line.file;
  const reader = f.taxDoc!.reader;
  io.onLine?.(line.id, "running", t("imports.run.importing"));
  try {
    const bytes = await io.read(f.path);
    const sha = await sha256HexBytes(bytes);
    if (sha !== f.sha256) throw new Error(t("imports.errors.fileChanged"));
    const doc = await reader.read({ filename: f.filename, bytes, ...(f.password !== undefined ? { password: f.password } : {}) });
    if (doc.warnings.some(isUnreadNote)) throw new Error(t("imports.taxDocs.plan.heldNow"));
    const kept = await commitTaxDoc(db, { filename: f.filename, bytes, sha256: sha, ...(f.fileDay ? { day: f.fileDay } : {}) }, doc, reader.id, io.archive ? { archive: io.archive } : {});
    if (!kept.batch) {
      result.skipped += 1;
      io.onLine?.(line.id, "skipped", t("imports.run.alreadyImported"));
      return "skipped";
    }
    result.done += 1;
    const what = taxDocLabel({ reader, kind: doc.kind, read: { fy: doc.fy, asOf: doc.asOf, ...(doc.form !== undefined ? { form: doc.form } : {}), ...(doc.filing !== undefined ? { filing: doc.filing } : {}), entries: doc.entries.length } });
    io.onLine?.(line.id, "done", t("imports.taxDocs.plan.imported", { count: kept.entries, what }));
    return "done";
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    result.failed.push({ lineId: line.id, filename: f.filename, message });
    io.onLine?.(line.id, "failed", message);
    return "failed";
  }
}

/** The readers the user chose for files (`import.reader`), resolved: by SHA-256. */
async function chosenReaders(db: Db): Promise<Map<string, ChosenReader>> {
  const out = new Map<string, ChosenReader>();
  for (const [sha, choice] of await savedReaders(db)) {
    if (choice.kind === "preset") {
      const preset = findBuiltinPreset(choice.id);
      if (preset) out.set(sha, { kind: "preset", preset });
    } else {
      const r = await resolvePreset(db, choice.preset).catch(() => null);
      if (r && "found" in r) out.set(sha, { kind: "saved", preset: r.found });
    }
  }
  return out;
}

const accountKeyOf = (t: Target): string | null => (t.kind === "existing" ? t.account.id : t.kind === "new" ? `${t.account.institution}|${t.account.name}|${t.account.currency}` : null);

/**
 * Two or more downloads of one report's period in the folder, for one account, each with dated lines another lacks:
 * none goes in until the user keeps one (`import.pick`); then the others are not imported. Downloads one of which holds all
 * the others hold are left to the import itself (the longer replaces, or keeps out, the shorter).
 */
async function downloadsToChoose(db: Db, lines: PlanLine[]): Promise<void> {
  const groups = new Map<string, PlanLine[]>();
  for (const l of lines) {
    const f = l.file;
    const account = accountKeyOf(l.target);
    if (l.status !== "new" || !f.dated || !f.printed || f.reader?.kind !== "parser" || f.hints.length > 1 || account === null) continue;
    const key = [f.reader.id, account, f.printed.from, f.printed.to, f.printed.scope ?? ""].join("|");
    groups.set(key, [...(groups.get(key) ?? []), l]);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const mutual = group.some((a) => group.some((b) => a !== b && linesBeyond(a.file.dated!, b.file.dated!).length > 0 && linesBeyond(b.file.dated!, a.file.dated!).length > 0));
    if (!mutual) continue;
    const shas = group.map((l) => l.file.sha256);
    const period = group[0]!.file.printed!;
    let kept: string | null = null;
    for (const l of group) kept ??= await pickedDownload(db, l.file.sha256, shas.filter((x) => x !== l.file.sha256));
    const keptLine = group.find((l) => l.file.sha256 === kept);
    if (keptLine) {
      for (const l of group) if (l !== keptLine) Object.assign(l, { status: "skipped", detail: t("imports.skip.youKept", { file: keptLine.file.relPath, from: period.from, to: period.to }) });
      continue;
    }
    const downloads = group.map((l) => {
      const others = group.filter((o) => o !== l);
      const only = others.length === 1 ? linesBeyond(l.file.dated!, others[0]!.file.dated!) : l.file.dated!.filter((x) => !others.some((o) => o.file.dated!.some((y) => y.key === x.key)));
      return summaryOf(l.file.sha256, l.file.relPath, l.file.dated!, only);
    });
    for (const l of group) Object.assign(l, { status: "choose", detail: t("imports.detail.chooseDownload", { count: group.length, from: period.from, to: period.to }), choice: { period, downloads } });
  }
}

type PlanIo = FolderIo & { onFile?: (done: number, total: number, relPath: string) => void };

/** The files read, each on its own, as they are now. */
async function readFiles(db: Db, entries: readonly FolderEntry[], io: PlanIo): Promise<{ reads: ReadFile[]; total: number }> {
  const savedPresets = await repo.listImportPresets(db);
  const accounts = await repo.listAccounts(db);
  const readers = await chosenReaders(db);
  const reads: ReadFile[] = [];
  const seen = new Set<string>();
  const statements = entries.filter((e) => isFolderFile(e.relPath));
  for (const [i, e] of statements.entries()) {
    io.onFile?.(i, statements.length, e.relPath);
    const read = await scanFile(e, io, savedPresets, accounts, (sha) => readers.get(sha));
    // a JSON or XML file is read only as a tax document: one no reader claims is no statement, and is left out as before
    if (!read.scanned.taxDoc && !isStatementPath(e.relPath)) continue;
    // the same file twice in the folder (a copy) is one file
    if (read.scanned.sha256 && seen.has(read.scanned.sha256)) continue;
    if (read.scanned.sha256) seen.add(read.scanned.sha256);
    reads.push(read);
  }
  return { reads, total: statements.length };
}

/** Read every file and plan its lines, in the suggested order. `onFile` reports progress. */
export async function planFolder(db: Db, entries: readonly FolderEntry[], io: PlanIo): Promise<FolderPlan> {
  const { reads, total } = await readFiles(db, entries, io);
  const plan = await settlePlan(db, reads.map((r) => r.scanned), reads, []);
  io.onFile?.(total, total, "");
  return plan;
}

/**
 * The plan after a choice of the user's about some of its files: those are read again and the rest of the plan stands, but what
 * is said of a file against the others (a card's numbers, two downloads of one period, a gap) is said over
 * the whole folder, as when it was first read.
 */
export async function replanFolder(db: Db, plan: FolderPlan, changed: readonly FolderEntry[], io: PlanIo): Promise<FolderPlan> {
  const paths = new Set(changed.map((f) => f.path));
  // the other downloads of a changed file's period are chosen between together, so they are read again with it
  const period = (f: ScannedFile) => (f.printed && f.reader ? [f.reader.id, f.printed.from, f.printed.to, f.printed.scope ?? ""].join("|") : null);
  const periods = new Set(plan.files.filter((f) => paths.has(f.path)).map(period));
  const again = plan.files.filter((f) => paths.has(f.path) || (period(f) !== null && periods.has(period(f))));
  const { reads } = await readFiles(db, again.map((f) => ({ path: f.path, relPath: f.relPath })), io);
  const readNow = new Map(reads.map((r) => [r.scanned.path, r.scanned]));
  const redone = new Set(again.map((f) => f.path));
  const files = plan.files.map((f) => (redone.has(f.path) ? readNow.get(f.path) : f)).filter((f) => f !== undefined);
  return settlePlan(db, files, reads, plan.lines.filter((l) => !redone.has(l.file.path)));
}

/** The plan of `files`: the lines of those just read (`reads`), with the ones that `stand` from before, and what the files say of one another. */
async function settlePlan(db: Db, files: ScannedFile[], reads: readonly ReadFile[], stand: readonly PlanLine[]): Promise<FolderPlan> {
  // a card given a new number is one card: read off the folder's statements together, before any is placed
  const chains = cardNumberChains(files.flatMap((f) => (f.card ? [f.card] : [])));
  const names = cardNames(files.flatMap((f) => (f.card ? [f.card] : [])), chains);
  for (const f of files) {
    if (!f.card) continue;
    const numbers = chains.get(cardKey(f.card));
    const name = names.get(cardKey(f.card));
    f.hints = f.hints.map((h) => (h.last4 === f.card!.last4 ? { ...h, ...(numbers ? { cardNumbers: numbers } : {}), ...(name && h.name !== undefined ? { name } : {}) } : h));
  }
  const lines: PlanLine[] = [];
  for (const read of reads) lines.push(...(await linesFor(db, read)));
  await downloadsToChoose(db, lines);
  lines.push(...stand.map((l) => ({ ...l })));
  // the periods already imported count as covered: a folder of this year's files says nothing of last year's, imported before
  const existing = (await repo.listImportBatches(db)).flatMap((b) => {
    const p = b.params.period as { from?: unknown; to?: unknown; scope?: unknown } | undefined;
    return b.accountId && p && typeof p.from === "string" && typeof p.to === "string" ? [{ source: b.source, accountId: b.accountId, period: { from: p.from, to: p.to, ...(typeof p.scope === "string" ? { scope: p.scope } : {}) } }] : [];
  });
  const warnings = folderChecks(files, lines, existing);
  for (const l of lines) {
    // what the reader left out of a file about to go in comes first: lines missing from the ledger are what the user must see
    // before importing (a file already in says it no more)
    const w = [...(l.status === "new" ? (l.file.notes ?? []) : []), ...(warnings.get(l.file.sha256) ?? [])];
    if (w.length > 0) l.warnings = w;
    else delete l.warnings;
  }
  return { files, lines: lines.sort(compareLines) };
}

/** "FY2020-21", "2020_2021", "20-21" in a file's name: the financial year it says it is (1 Apr to 31 Mar), or null. */
export function yearInName(filename: string): { from: IsoDate; to: IsoDate } | null {
  const name = filename.replace(/\.[a-z0-9]+$/i, "");
  const candidates: number[] = [];
  // "2020_2021", "2020-2021"
  for (const m of name.matchAll(/(?<!\d)(20\d{2})[-_ ]?(20\d{2})(?!\d)/g)) if (Number(m[2]) === Number(m[1]) + 1) candidates.push(Number(m[1]));
  // "FY2020-21", "2020-21" (never the tail of a date: 2025-11-12)
  if (candidates.length === 0) for (const m of name.matchAll(/(?<!\d)(20\d{2})[-_](\d{2})(?!\d|[-_.]\d)/g)) if (Number(m[2]) === (Number(m[1]) + 1) % 100) candidates.push(Number(m[1]));
  // "FY20-21", "20-21" (never inside a date: the month and day after a year, 2026-01-02; a day and month before one, 30-10-2026)
  if (candidates.length === 0) for (const m of name.matchAll(/(?<!\d|(?:19|20)\d{2}[-_.])(?:FY)?(\d{2})-(\d{2})(?!\d|-\d)/gi)) if (Number(m[2]) === (Number(m[1]) + 1) % 100) candidates.push(2000 + Number(m[1]));
  const y = candidates.at(-1);
  return y === undefined ? null : { from: `${y}-04-01`, to: `${y + 1}-03-31` };
}

/**
 * What looks wrong about the folder's files, by file (sha256), before any of them goes in:
 *  - the same rows as another file of the folder under another name: one report downloaded twice, so the one meant is missing;
 *  - rows, or a printed period, outside the financial year the file's name says: the wrong year saved under that name;
 *  - days no file covers between two files of one report and account that print their periods: a file missing.
 */
export function folderChecks(files: readonly ScannedFile[], lines: readonly PlanLine[], existing: readonly { source: string; accountId: string; period: { from: IsoDate; to: IsoDate; scope?: string } }[] = []): Map<string, string[]> {
  const out = new Map<string, string[]>();
  const add = (sha: string, w: string) => out.set(sha, [...(out.get(sha) ?? []), w]);
  const readable = files.filter((f) => f.reader && f.sha256);
  const byKey = new Map<string, ScannedFile[]>();
  for (const f of readable) if (f.rowsKey) byKey.set(f.rowsKey, [...(byKey.get(f.rowsKey) ?? []), f]);
  for (const same of byKey.values()) {
    if (same.length < 2) continue;
    for (const f of same) add(f.sha256, t("imports.check.sameRows", { files: same.filter((x) => x !== f).map((x) => x.relPath).join(", ") }));
  }
  for (const f of readable) {
    const year = yearInName(f.filename);
    const what = f.printed ?? f.period;
    if (!year || !what) continue;
    if (what.to < year.from || what.from > year.to) add(f.sha256, t(f.printed ? "imports.check.wrongYearPrinted" : "imports.check.wrongYearRows", { year: financialYear(Number(year.from.slice(0, 4))), from: what.from, to: what.to }));
  }
  // gaps between printed periods of one report and account
  const groups = new Map<string, ScannedFile[]>();
  for (const l of lines) {
    const f = l.file;
    if (!f.reader || !f.printed || (l.target.kind !== "existing" && l.target.kind !== "new")) continue;
    const accountKey = l.target.kind === "existing" ? l.target.account.id : `${l.target.account.institution}|${l.target.account.name}`;
    const key = `${f.reader.id}|${accountKey}|${f.printed.scope ?? ""}`;
    const list = groups.get(key) ?? [];
    if (!list.includes(f)) list.push(f);
    groups.set(key, list);
  }
  for (const [key, list] of groups) {
    // what is imported already for this report and account fills its days too (no warning of its own)
    const [source, accountKey, scope] = key.split("|");
    type Entry = { printed: { from: IsoDate; to: IsoDate }; f: ScannedFile | null };
    const known: Entry[] = existing.filter((e) => e.source === source && e.accountId === accountKey && (e.period.scope ?? "") === scope).map((e) => ({ printed: e.period, f: null }));
    const sorted: Entry[] = [...list.map((f) => ({ printed: f.printed!, f })), ...known].sort((x, y) => x.printed.from.localeCompare(y.printed.from));
    let reach = sorted[0]?.printed.to ?? null;
    for (const entry of sorted.slice(1)) {
      const p = entry.printed;
      const f = entry.f;
      if (f === null) {
        if (reach === null || p.to > reach) reach = p.to;
        continue;
      }
      const next = new Date(`${reach}T00:00:00Z`);
      next.setUTCDate(next.getUTCDate() + 1);
      const dayAfter = next.toISOString().slice(0, 10);
      if (reach !== null && p.from > dayAfter) {
        const before = new Date(`${p.from}T00:00:00Z`);
        before.setUTCDate(before.getUTCDate() - 1);
        add(f.sha256, t("imports.check.gapBefore", { from: dayAfter, to: before.toISOString().slice(0, 10) }));
      }
      if (reach === null || p.to > reach) reach = p.to;
    }
  }
  return out;
}

// -- Running the plan ---------------------------------------------------------------------------------------------------------

export type LineRunState = "running" | "done" | "skipped" | "failed";

export interface FolderRunIo {
  read(path: string): Promise<Uint8Array>;
  /** Keeps a copy of the file with its import; returns where. */
  archive?: (file: StatementFileInput) => Promise<string | null>;
  onLine?: (lineId: string, state: LineRunState, text: string) => void;
  /** After each line, outside the ledger lock: what waits for the file (the prices of the instruments it brought). */
  afterLine?: (lineId: string, state: LineRunState) => Promise<void>;
  /** Experiment (not used by the app): run the app's follow-up steps once after the last file of each pick instead of after every file. */
  followUpsPerPick?: boolean;
}

export interface FolderRunResult {
  done: number;
  skipped: number;
  failed: { lineId: string; filename: string; message: string }[];
  accountsCreated: string[];
  /** What the app's own steps did once every file was in (Confirm all, Create all, Add all), and decisions they let through. */
  after: string[];
  /** Of `after`, what did not finish: closing steps that stopped or failed, saved decisions that could not be applied. */
  problems: string[];
  /** Why the run stopped before its last line: the data was replaced under it (Start over, Restore). */
  stopped?: string;
}

/** The account a line goes into now: an earlier line may have created the one it would have created. */
async function accountFor(db: Db, line: PlanLine, created: string[]): Promise<Account | null> {
  const t = line.target;
  if (t.kind === "existing") return (await repo.getAccount(db, t.account.id)) ?? null;
  if (t.kind !== "new" || !line.file.reader) return null;
  if (t.by !== "your choice") {
    const again = placeHint(line.hint, { accounts: await repo.listAccounts(db), reader: line.file.reader, filename: line.file.filename, sha256: line.file.sha256, batches: [] });
    if (again.kind === "existing") return again.account;
  } else {
    const r = await resolveAccount(db, { institution: t.account.institution, name: t.account.name, type: t.account.type, currency: t.account.currency });
    if ("found" in r) return r.found;
  }
  // import-derived: the statement says the account exists, so it is made as the guide names it; not a decision (a replayed
  // account.create of the same account adopts it)
  const a = await repo.createAccount(db, { institution: t.account.institution, name: t.account.name, type: t.account.type, currency: t.account.currency, country: t.account.country, identifiers: line.hint ? identifiersOf(line.hint) : {} });
  created.push(`${a.institution} · ${a.name}`);
  return a;
}

/** The pick a line belongs to, as the Import page would have taken it: the same account and reader, one after another. */
function pickKey(line: PlanLine): string {
  const t = line.target;
  const account = t.kind === "existing" ? t.account.id : t.kind === "new" ? `${t.account.institution}|${t.account.name}|${t.account.currency}` : "";
  return `${account}|${line.file.reader?.id ?? ""}`;
}

/**
 * Import the plan's new lines in order, each through a single import's commit and follow-ups, holding the ledger lock for each
 * file (a price fetch's rebuilds run between files, never during one). A failure stops only its line.
 */
export async function runFolderPlan(db: Db, lines: readonly PlanLine[], io: FolderRunIo): Promise<FolderRunResult> {
  const result: FolderRunResult = { done: 0, skipped: 0, failed: [], accountsCreated: [], after: [], problems: [] };
  const problem = (text: string) => {
    result.after.push(text);
    result.problems.push(text);
  };
  let changedAny: string | null = null;
  // the data the plan was made against: replaced mid-run, the rest of the plan is not written into what replaced it
  const generation = dataGeneration(db);
  // accounts whose file went in but whose follow-ups then failed: they run again at the end, once
  const followUpsDue = new Map<string, { lineId: string; filename: string; pick: { files: { name: string; rows: CanonicalRow[] }[]; committed: boolean } | null }>();
  // accounts files went into: once the closing steps have run nothing is due for them, except where a file's own steps failed
  const wentInto = new Set<string>();
  const stillDue = new Set<string>();
  // saved decisions wait for the end, after the app's own steps
  const releaseReplays = deferReplays(db);
  try {
  const todo = [...lines].sort(compareLines).filter((l) => l.status === "new");
  // a pick's files need not follow one another in the plan (another account's statements sort between them): its statement
  // chain is judged after its last line, over all its files, when any of them was written
  const lastOfPick = new Map<string, number>();
  for (const [i, l] of todo.entries()) lastOfPick.set(pickKey(l), i);
  const picks = new Map<string, { files: { name: string; rows: CanonicalRow[] }[]; committed: boolean }>();
  for (const [i, line] of todo.entries()) {
    const unlock = await acquireLedgerLock(db);
    if (dataGeneration(db) !== generation) {
      unlock();
      result.stopped = t("imports.run.stopped");
      changedAny = null;
      break;
    }
    // a tax document: kept as read, for no account; nothing on the ledger changes, so nothing follows it
    if (line.file.taxDoc) {
      let taxState: LineRunState = "failed";
      try {
        taxState = await importTaxDoc(db, line, io, result);
      } finally {
        unlock();
      }
      if (io.afterLine) await io.afterLine(line.id, taxState).catch(() => undefined);
      continue;
    }
    // the plan may be older than the ledger (the screen's plan run a second time): a file already in for this account is not
    // imported again. A statement of holdings has no rows to be recognised by, so it would go in whole each time
    const target = line.target;
    // (a file the app now keeps more of goes in again: the commit replaces the import it upgrades, or finds it done already)
    if (target.kind === "existing" && !line.upgrade && (await repo.listImportBatches(db)).some((b) => b.sha256 === line.file.sha256 && b.accountId === target.account.id)) {
      unlock();
      result.skipped += 1;
      io.onLine?.(line.id, "skipped", t("imports.run.alreadyImported"));
      continue;
    }
    io.onLine?.(line.id, "running", t("imports.run.importing"));
    let madeHere: Account | null = null;
    let into: Account | null = null;
    let state: LineRunState = "failed";
    let committedTo: { account: Account; pick: { files: { name: string; rows: CanonicalRow[] }[]; committed: boolean } | null } | null = null;
    try {
      const reader = line.file.reader!;
      const bytes = await io.read(line.file.path);
      const sha = await sha256HexBytes(bytes);
      if (sha !== line.file.sha256) throw new Error(t("imports.errors.fileChanged"));
      const input: StatementFileInput = { filename: line.file.filename, bytes, sha256: sha, ...(line.file.password !== undefined ? { password: line.file.password } : {}), ...(line.file.fileDay ? { day: line.file.fileDay } : {}) };
      const needsGrid = reader.kind !== "parser" || !isPdf(bytes, input.filename);
      if (needsGrid) {
        const m = reader.kind === "saved" ? (reader.preset.mapping as unknown as ColumnMapping) : undefined;
        const g = await gridOf(bytes, input.filename, input.password, m).catch(() => undefined);
        if (g) input.grid = g;
      }
      const before = result.accountsCreated.length;
      const account = await accountFor(db, line, result.accountsCreated);
      if (!account) throw new Error(t("imports.errors.noAccount"));
      if (result.accountsCreated.length > before) madeHere = account;
      into = account;
      wentInto.add(account.id);
      const read = await readStatement(input, reader, account, line.hint?.part);
      const key = pickKey(line);
      const pick = picks.get(key) ?? { files: [], committed: false };
      picks.set(key, pick);
      pick.files.push({ name: input.filename, rows: read.rows });
      const outcome = await commitStatement(db, account, read, { ...(io.archive ? { archive: io.archive } : {}), ...(line.hint ? { accountIdentifiers: identifiersOf(line.hint) } : {}) });
      if (outcome.commit) pick.committed = true;
      if (changedLedger(outcome)) changedAny = account.id;
      if (outcome.commit) committedTo = { account, pick: lastOfPick.get(key) === i ? pick : null };
      // the app's own steps wait for every file (below): run after one statement they would add a deposit before the later
      // statements that carry its instalments and maturity are in, or another account's statements reached its own
      const lastOfThisPick = lastOfPick.get(key) === i;
      const follow =
        io.followUpsPerPick && !lastOfThisPick
          ? { lines: [] as string[] }
          : await afterStatements(db, account, { committed: io.followUpsPerPick ? pick.committed : outcome.commit !== null, auto: false, pick: lastOfThisPick ? pick : null });
      state = outcome.commit ? "done" : "skipped";
      if (outcome.commit) {
        result.done += 1;
        const c = outcome.commit;
        const did = [t("imports.run.imported", { count: c.inserted, account: `${account.institution} · ${account.name}` })];
        if (c.holdingCheckpoints) did.push(t("imports.run.holdings", { count: c.holdingCheckpoints }));
        if (outcome.instrumentsCreated) did.push(t("imports.run.instruments", { count: outcome.instrumentsCreated }));
        if (outcome.superseded.length) did.push(t("imports.run.replaced", { files: outcome.superseded.join(", ") }));
        io.onLine?.(line.id, "done", [...did, ...follow.lines].join(" "));
      } else {
        result.skipped += 1;
        io.onLine?.(line.id, "skipped", [t("imports.run.skipped", { reason: outcome.skipped ?? t("imports.skip.everyRowImported") }), ...follow.lines].join(" "));
      }
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      // an account this line made for a file that did not go in is not kept
      if (madeHere) {
        const made = madeHere;
        const empty = (await repo.listTransactions(db, { accountId: made.id }, { limit: 1, offset: 0 }).catch(() => ({ total: 1 }))).total === 0;
        if (empty && !(await repo.listImportBatches(db)).some((b) => b.accountId === made.id)) {
          await repo.deleteAccount(db, made.id).catch(() => undefined);
          result.accountsCreated.splice(result.accountsCreated.indexOf(`${made.institution} · ${made.name}`), 1);
        }
      }
      // the file is in (the next plan lists it as imported) but what follows it is not: reported, and run again at the end
      if (committedTo) {
        const due = followUpsDue.get(committedTo.account.id);
        followUpsDue.set(committedTo.account.id, { lineId: line.id, filename: line.file.filename, pick: committedTo.pick ?? due?.pick ?? null });
        // the file is in: counted as imported; it is a failure only if the steps fail again at the end
        state = "done";
        result.done += 1;
        io.onLine?.(line.id, "done", t("imports.run.stepsFailed", { reason: message }));
      } else {
        if (into) stillDue.add(into.id);
        result.failed.push({ lineId: line.id, filename: line.file.filename, message });
        io.onLine?.(line.id, "failed", message);
      }
    } finally {
      unlock();
    }
    if (io.afterLine) {
      try {
        await io.afterLine(line.id, state);
      } catch {
        // what follows a file (a price fetch) never fails the import; Refresh all fetches it again
      }
    }
  }
  } catch (e) {
    releaseReplays();
    throw e;
  }
  // the app's own steps once, over everything the run brought in, as the user clicked them after the imports; then the
  // saved decisions made after those clicks (also when nothing changed: a file that came back covered lets decisions through)
  if (!result.stopped) {
    const unlock = await acquireLedgerLock(db);
    try {
      if (dataGeneration(db) !== generation) throw new Error(t("imports.run.dataReplaced"));
      for (const [accountId, due] of followUpsDue) {
        const account = await repo.getAccount(db, accountId);
        if (!account) continue;
        try {
          await afterStatements(db, account, { committed: true, auto: false, pick: due.pick });
          result.after.push(t("imports.run.stepsRan", { file: due.filename }));
        } catch (e) {
          const message = t("imports.run.stepsFailedAgain", { file: due.filename, reason: e instanceof Error ? e.message : String(e) });
          problem(message);
          result.failed.push({ lineId: due.lineId, filename: due.filename, message });
          stillDue.add(accountId);
        }
      }
      if (changedAny) result.after.push(...(await afterImport(db, { accountId: changedAny })).lines);
      // replays go again from here, under this lock: a price fetch waiting on it replays only after these steps
      releaseReplays();
      const replay = await afterImportCommitted(db);
      if (replay.applied > 0) result.after.push(t("imports.decisions.applied", { count: replay.applied }));
      for (const o of replay.outcomes) if (o.status === "failed") problem(o.message ? t("imports.decisions.couldNotApplyWhy", { what: o.what, reason: o.message }) : t("imports.decisions.couldNotApply", { what: o.what }));
      await markFollowed(db, [...wentInto].filter((id) => !stillDue.has(id)));
    } catch (e) {
      problem(t("imports.run.stepsStopped", { reason: e instanceof Error ? e.message : String(e) }));
    } finally {
      releaseReplays();
      unlock();
    }
  }
  releaseReplays();
  return result;
}
