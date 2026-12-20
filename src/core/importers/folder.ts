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
//
// Pure TS: file access comes in through callbacks.

import type { Db } from "@/core/db/drizzle";
import type { Account, ImportBatch, ImportPreset } from "@/core/db/schema";
import { resolveAccount, type AccountRef } from "@/core/decisions/refs";
import { acquireLedgerLock, dataGeneration } from "@/core/ledgerLock";
import type { IsoDate } from "@/core/model/dates";
import type { AccountType } from "@/core/model/enums";
import * as repo from "@/core/repo";
import { accountsOfGuide, catalogueAccounts, guideById, PLAN_SOURCES, sourceForAccount, sourceOfGuide, type CatalogueAccount } from "@/core/settle/catalogue";
import { identifiersOf, presetHints } from "./accountHints";
import { detectAll } from "./bespoke/registry";
import type { AccountHint } from "./bespoke/types";
import { participantMatches } from "./cas/nsdlCdsl";
import { sha256HexBytes } from "./commit";
import { identityKey, sha256Hex } from "./hash";
import type { ColumnMapping } from "./generic/mapping";
import { isPdf, loadGrid } from "./loadGrid";
import { PdfPasswordError } from "./pdf/extract";
import { headerSignatures, matchBuiltinPreset, toColumnMapping } from "./presets";
import { applyMapping } from "./generic/mapping";
import { afterImportCommitted } from "@/core/decisions";
import { deferReplays } from "@/core/decisions/journal";
import { afterImport } from "./afterImport";
import { afterStatements, changedLedger, closingOf, commitStatement, coversRecorded, freshRows, periodConflict, readStatement, type Reader, type StatementFileInput } from "./statementImport";

export type { Reader };
import type { CanonicalRow, Grid } from "./types";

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
  return (STATEMENT_EXTENSIONS as readonly string[]).includes(ext);
}

// -- Passwords ----------------------------------------------------------------------------------------------------------------

/**
 * The passwords of one run: a protected PDF is tried with each password that opened a file in this run before the user is asked,
 * so a run of CAS files asks once. Held in memory for the run only, never stored.
 */
export class RunPasswords {
  private readonly known: string[] = [];
  constructor(private readonly ask: (filename: string, reason: "needed" | "incorrect") => Promise<string | null>) {}

  /** `fn` with the file's password (undefined when it needs none); null when the user gave none. */
  async open<T>(filename: string, fn: (password: string | undefined) => Promise<T>): Promise<{ value: T; password: string | undefined } | null> {
    const tries: (string | undefined)[] = [undefined, ...this.known];
    for (const pw of tries) {
      try {
        return { value: await fn(pw), password: pw };
      } catch (e) {
        if (!(e instanceof PdfPasswordError)) throw e;
      }
    }
    let reason: "needed" | "incorrect" = "needed";
    for (;;) {
      const answer = await this.ask(filename, reason);
      if (answer === null) return null;
      try {
        const value = await fn(answer);
        if (!this.known.includes(answer)) this.known.push(answer);
        return { value, password: answer };
      } catch (e) {
        if (!(e instanceof PdfPasswordError)) throw e;
        reason = "incorrect";
      }
    }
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
}

/** Whether a saved column mapping fits this table: every column it reads is there. */
export function mappingFits(grid: Grid, m: ColumnMapping): boolean {
  const cols = [m.date, ...(m.amount.mode === "debit_credit" ? [m.amount.debit, m.amount.credit] : m.amount.mode === "signed" ? [m.amount.column] : [m.amount.column, m.amount.typeColumn]), m.balance, m.narration].filter((c): c is string => typeof c === "string" && c !== "");
  return cols.length >= 2 && cols.every((c) => grid.headers.includes(c));
}

async function gridOf(bytes: Uint8Array, filename: string, password: string | undefined, m?: ColumnMapping): Promise<Grid> {
  const pdf = isPdf(bytes, filename);
  const loaded = await loadGrid(bytes, filename, {
    pdf: { preferHeaders: headerSignatures() },
    ...(m && !pdf ? { headerRow: m.headerRow, ...(m.sheet !== undefined ? { sheet: m.sheet } : {}) } : {}),
    ...(password !== undefined ? { password } : {}),
  });
  return loaded.grid;
}

/** A file's rows as one key, whatever its bytes or row order: what two downloads of the same report share. */
async function rowsKeyOf(rows: readonly CanonicalRow[]): Promise<string | null> {
  if (rows.length === 0) return null;
  return sha256Hex(rows.map((r) => identityKey(r)).sort().join("\n"));
}

function spanOf(rows: readonly CanonicalRow[], dates: readonly IsoDate[] = []): { from: IsoDate; to: IsoDate } | null {
  const all = [...rows.map((r) => r.tradeDate), ...dates].sort();
  return all.length > 0 ? { from: all[0]!, to: all.at(-1)! } : null;
}

export interface ReadFile {
  scanned: ScannedFile;
  input: StatementFileInput;
}

/** Read a file: its reader, its hints and its period (see the head of this file). Never throws for a bad file. */
export async function scanFile(entry: FolderEntry, io: FolderIo, savedPresets: readonly ImportPreset[], accounts: readonly Account[] = []): Promise<ReadFile> {
  const filename = entry.relPath.split(/[\\/]/).pop() ?? entry.relPath;
  const base: ScannedFile = { ...entry, filename, sha256: "", reader: null, hints: [], period: null, problem: null, rowsKey: null, printed: null };
  let bytes: Uint8Array;
  try {
    bytes = await io.read(entry.path);
    base.sha256 = await sha256HexBytes(bytes);
  } catch (e) {
    return { scanned: { ...base, problem: `Could not read the file: ${e instanceof Error ? e.message : String(e)}` }, input: { filename, bytes: new Uint8Array(), sha256: "" } };
  }
  const input: StatementFileInput = { filename, bytes, sha256: base.sha256 };
  try {
    const opened = await io.passwords.open(filename, async (pw) => {
      const grid = await gridOf(bytes, filename, pw).catch((e: unknown) => {
        if (e instanceof PdfPasswordError) throw e;
        return undefined; // a workbook a parser reads sheet by sheet need not make one table
      });
      const dets = await detectAll({ filename, bytes, ...(grid ? { grid } : {}), ...(pw !== undefined ? { password: pw } : {}) });
      return { grid, dets };
    });
    if (!opened) return { scanned: { ...base, problem: "Skipped: no password given" }, input };
    const { grid, dets } = opened.value;
    if (opened.password !== undefined) {
      base.password = opened.password;
      input.password = opened.password;
    }
    if (grid) input.grid = grid;
    const best = dets[0];
    if (best && best.confidence >= MIN_CONFIDENCE) {
      const parser = best.parser;
      base.reader = { kind: "parser", id: parser.id, label: parser.label, parser };
      const parsed = await parser.parse({ filename, bytes, ...(grid ? { grid } : {}), ...(input.password !== undefined ? { password: input.password } : {}) }, { accountCurrency: "INR" });
      base.hints = parsed.accountHints ?? [];
      base.period = parsed.period ?? spanOf(parsed.rows, parsed.checkpoints.map((c) => c.date));
      base.printed = parsed.period ?? null;
      base.rowsKey = await rowsKeyOf(parsed.rows);
      return { scanned: base, input };
    }
    const preset = grid ? matchBuiltinPreset(grid) : null;
    if (grid && preset) {
      base.reader = { kind: "preset", id: preset.id, label: preset.label, preset };
      base.hints = await presetHints({ filename, bytes, ...(input.password !== undefined ? { password: input.password } : {}) }, preset, grid);
      const rows = applyMapping(grid, toColumnMapping(preset, grid, "INR"), { accountType: preset.accountType }).rows;
      base.period = spanOf(rows);
      base.rowsKey = await rowsKeyOf(rows);
      return { scanned: base, input };
    }
    for (const saved of savedPresets) {
      const m = saved.mapping as unknown as ColumnMapping;
      const g = await gridOf(bytes, filename, input.password, m).catch(() => null);
      const owner = accounts.find((a) => a.id === saved.accountId);
      if (!g || !mappingFits(g, m) || !owner) continue;
      input.grid = g;
      base.reader = { kind: "saved", id: saved.id, label: `Saved mapping "${saved.name}"`, preset: saved };
      const rows = applyMapping(g, m, { accountType: owner.type }).rows;
      base.period = spanOf(rows);
      base.rowsKey = await rowsKeyOf(rows);
      return { scanned: base, input };
    }
    return { scanned: { ...base, problem: "No reader recognises this file: import it by hand, with the column mapper" }, input };
  } catch (e) {
    return { scanned: { ...base, problem: e instanceof Error ? e.message : String(e) }, input };
  }
}

// -- Accounts -----------------------------------------------------------------------------------------------------------------

/** A new account the import creates: the catalogue's, or the one the user chose by name. */
export type NewAccount = Pick<CatalogueAccount, "institution" | "name" | "type" | "currency" | "country">;

export type Target =
  | { kind: "existing"; account: Account; by: string }
  | { kind: "new"; account: NewAccount; by: string }
  | { kind: "none"; reason: string }
  | { kind: "skip"; by: string };

/** The guide each reader's file is downloaded by: its account to create, and its place in the plan. */
export const READER_GUIDES: Readonly<Record<string, string>> = {
  zerodha_tradebook: "zerodha-tradebook-equity",
  zerodha_coin: "zerodha-tradebook-mf",
  zerodha_taxpnl: "zerodha-taxpnl",
  zerodha_ledger: "zerodha-funds-statement",
  nsdl_cdsl_cas: "depository-cas",
  cams_cas: "cams-cas",
  axis_relationship: "bank-statement-axis",
  hdfc_fd_summary: "fd-advice-hdfc",
  stable_bonds_report: "stable-bonds-report",
  indmoney_us_stocks: "indmoney-us-statement",
  equitylist_grants: "equitylist-grants",
  epfo_passbook: "epf-passbook",
  nps_protean_statement: "nps-transactions",
  hdfc_savings_pdf: "bank-statement-hdfc",
  hdfc_savings: "bank-statement-hdfc",
  axis_savings: "bank-statement-axis",
  axis_savings_pdf: "bank-statement-axis",
  axis_savings_typed: "bank-statement-axis",
  canara_savings: "bank-statement-canara",
  boi_savings: "bank-statement-boi",
  jupiter_federal: "bank-statement-jupiter",
  dbs_sg: "bank-statement-dbs",
  hdfc_card: "card-statement-hdfc",
  axis_card: "card-statement-axis",
  icici_amazon_card: "card-statement-icici",
  sbi_card: "card-statement-sbi",
  amex_card: "card-statement-amex",
};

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
  if (participantMatches(hintInstitution, a)) return true;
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

const SAME_NUMBER: readonly { key: "demat" | "client_id" | "last4"; hint: "demat" | "clientId" | "last4"; label: string }[] = [
  { key: "demat", hint: "demat", label: "its demat number" },
  { key: "client_id", hint: "clientId", label: "its client id" },
  { key: "last4", hint: "last4", label: "its account number" },
];

/** Where one hint of a file goes (see the head of this file). */
export function placeHint(hintIn: AccountHint | null, ctx: PlaceContext): Target {
  if (ctx.reader.kind === "saved") {
    const owner = ctx.reader.preset.accountId;
    const a = ctx.accounts.find((x) => x.id === owner);
    return a ? { kind: "existing", account: a, by: "its saved mapping" } : { kind: "none", reason: "The saved mapping's account no longer exists" };
  }
  const hint = hintWithInstitution(hintIn, ctx);
  if (!hint) return { kind: "none", reason: "The file does not say whose it is: choose the account" };
  const types = typesFor(hint, ctx.reader);
  const fits = (a: Pick<Account, "institution" | "name" | "type" | "currency">) => types.includes(a.type) && (hint.currency === undefined || a.currency === hint.currency) && sameInstitution(hint.institution, a);
  // an account whose own number differs is another account
  const differs = (a: Account) => SAME_NUMBER.some((n) => hint[n.hint] !== undefined && a.identifiers[n.key] !== undefined && a.identifiers[n.key] !== hint[n.hint]);
  const candidates = ctx.accounts.filter((a) => fits(a) && !differs(a));
  const imported = candidates.find((a) => ctx.batches.some((b) => b.sha256 === ctx.sha256 && b.accountId === a.id));
  if (imported) return { kind: "existing", account: imported, by: "imported there before" };
  for (const n of SAME_NUMBER) {
    const v = hint[n.hint];
    const hit = v !== undefined ? candidates.find((a) => a.identifiers[n.key] === v) : undefined;
    if (hit) return { kind: "existing", account: hit, by: n.label };
  }
  if (hint.ifsc) {
    const same = candidates.filter((a) => a.identifiers.ifsc === hint.ifsc);
    if (same.length === 1) return { kind: "existing", account: same[0]!, by: "its IFSC" };
  }
  const open = [...candidates].sort((x, y) => Number(x.status === "closed") - Number(y.status === "closed"));
  if (open.length > 0) return { kind: "existing", account: open[0]!, by: open.length > 1 ? `institution and type (${open.length} alike; the first)` : "institution and type" };
  // none yet: the catalogue's account for it, the reader's own guide's first
  const guideId = READER_GUIDES[ctx.reader.id];
  const fromCatalogue = catalogueAccounts()
    .filter((c) => fits(c) && (hint.currency !== undefined || c.currency === "INR" || types.length === 1))
    .sort((x, y) => Number(!!guideId && y.guideIds.includes(guideId)) - Number(!!guideId && x.guideIds.includes(guideId)));
  const ca = fromCatalogue[0];
  if (ca) return { kind: "new", account: { institution: ca.institution, name: ca.name, type: ca.type, currency: ca.currency, country: ca.country }, by: `the "${guideById(guideId ?? ca.guideId).title}" guide` };
  return { kind: "none", reason: `No account of ${hint.institution}${hint.part ? ` (${hint.part})` : ""}, and the guides name none: choose the account` };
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

export type LineStatus = "new" | "imported" | "overlap" | "nothing_new" | "unreadable" | "no_account" | "skipped";

export const LINE_STATUS_LABELS: Record<LineStatus, string> = {
  new: "New",
  imported: "Already imported",
  overlap: "Overlaps an import",
  nothing_new: "Nothing new",
  unreadable: "Can't read",
  no_account: "No account",
  skipped: "Not imported",
};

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
  order: { source: number; rank: number; date: string; path: string; part: number };
}

/** The plan source a line is ordered by: its reader's guide's, else its account's. */
function orderOf(file: ScannedFile, target: Target, part: number): PlanLine["order"] {
  const guideId = file.reader ? READER_GUIDES[file.reader.id] : undefined;
  let source = guideId ? sourceOfGuide(guideId) : null;
  if (!source && (target.kind === "existing" || target.kind === "new")) source = sourceForAccount(target.account);
  const index = source ? PLAN_SOURCES.indexOf(source) : PLAN_SOURCES.length;
  const sourceRank = source?.importOrder ?? 1000 + index;
  const rank = source && guideId ? Math.max(0, source.guides.indexOf(guideId)) : 0;
  return { source: sourceRank, rank, date: file.period?.from ?? "9999-99-99", path: file.relPath, part };
}

export function compareLines(x: PlanLine, y: PlanLine): number {
  const a = x.order;
  const b = y.order;
  return a.source - b.source || a.rank - b.rank || a.date.localeCompare(b.date) || a.path.localeCompare(b.path) || a.part - b.part;
}

/** The status of a line whose target is an existing account: read the file as it would go in, and ask what it adds. */
async function statusFor(db: Db, read: ReadFile, target: Target, batches: readonly ImportBatch[]): Promise<{ status: LineStatus; detail: string }> {
  if (target.kind === "skip") return { status: "skipped", detail: "you chose not to import it" };
  if (target.kind === "none") return { status: "no_account", detail: target.reason };
  if (!read.scanned.reader) return { status: "unreadable", detail: read.scanned.problem ?? "" };
  if (target.kind === "new") return { status: "new", detail: `into a new account ${target.account.institution} · ${target.account.name}` };
  const account = target.account;
  const same = batches.find((b) => b.sha256 === read.scanned.sha256 && b.accountId === account.id);
  if (same) return { status: "imported", detail: `already imported as ${same.filename}` };
  const r = await readStatement(read.input, read.scanned.reader, account);
  const conflict = await periodConflict(db, r, account.id);
  if (conflict?.skip) return { status: conflict.skip.startsWith("already imported") ? "imported" : "overlap", detail: conflict.skip };
  const fresh = await freshRows(db, r, account.id);
  const holdings = (r.parsed?.checkpoints ?? []).some((c) => c.kind === "holding");
  const extras = holdings || (r.parsed?.instrumentsSeen ?? []).some((s) => s.terms) || (r.parsed?.reportedIncome?.length ?? 0) > 0 || (r.parsed?.lots?.length ?? 0) > 0;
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
  if (fresh.length === 0 && !extras && !newBalance && !recordsPeriod) {
    const detail = r.rows.length > 0 ? `every one of its ${r.rows.length} rows is already on the ledger` : recorded && period ? `${recorded.filename} already records ${period.from} to ${period.to}, and nothing in this file is new` : "nothing in it for this account";
    return { status: "nothing_new", detail };
  }
  const parts = [fresh.length > 0 ? `${fresh.length} new row${fresh.length === 1 ? "" : "s"}` : holdings ? "holdings" : extras || newBalance ? "what it reports" : `nothing new; records ${r.parsed!.period!.from} to ${r.parsed!.period!.to} as looked at`];
  if (conflict?.replaces) parts.push(`replaces ${conflict.replaces.join(", ")}`);
  return { status: "new", detail: parts.join("; ") };
}

export interface FolderPlan {
  lines: PlanLine[];
  files: ScannedFile[];
}

/** The lines of one read file, placed and with their status. */
export async function linesFor(db: Db, read: ReadFile): Promise<PlanLine[]> {
  const f = read.scanned;
  if (!f.reader) {
    const target: Target = { kind: "none", reason: f.problem ?? "" };
    return [{ id: f.sha256 ? `${f.sha256}:file` : f.path, file: f, hint: null, hintKey: "file", target, status: "unreadable", detail: f.problem ?? "", order: orderOf(f, target, 0) }];
  }
  const accounts = await repo.listAccounts(db);
  const batches = await repo.listImportBatches(db);
  const assigned = await savedAssignments(db);
  const hints: (AccountHint | null)[] = f.hints.length > 0 ? f.hints : [null];
  const out: PlanLine[] = [];
  for (const [k, hint] of hints.entries()) {
    const key = hintKey(hint);
    const choice = assigned.get(`${f.sha256}:${key}`);
    const target = choice !== undefined ? await assignedTarget(db, choice) : placeHint(hint, { accounts, reader: f.reader, filename: f.filename, sha256: f.sha256, batches });
    let status: { status: LineStatus; detail: string };
    try {
      status = await statusFor(db, read, target, batches);
    } catch (e) {
      status = { status: "unreadable", detail: e instanceof Error ? e.message : String(e) };
    }
    out.push({ id: `${f.sha256}:${key}`, file: f, hint, hintKey: key, target, ...status, order: orderOf(f, target, k) });
  }
  return out;
}

/** Read every file and plan its lines, in the suggested order. `onFile` reports progress. */
export async function planFolder(db: Db, entries: readonly FolderEntry[], io: FolderIo & { onFile?: (done: number, total: number, relPath: string) => void }): Promise<FolderPlan> {
  const savedPresets = await repo.listImportPresets(db);
  const accounts = await repo.listAccounts(db);
  const files: ScannedFile[] = [];
  const lines: PlanLine[] = [];
  const seen = new Set<string>();
  const statements = entries.filter((e) => isStatementPath(e.relPath));
  for (const [i, e] of statements.entries()) {
    io.onFile?.(i, statements.length, e.relPath);
    const read = await scanFile(e, io, savedPresets, accounts);
    // the same file twice in the folder (a copy) is one file
    if (read.scanned.sha256 && seen.has(read.scanned.sha256)) continue;
    if (read.scanned.sha256) seen.add(read.scanned.sha256);
    files.push(read.scanned);
    lines.push(...(await linesFor(db, read)));
  }
  io.onFile?.(statements.length, statements.length, "");
  // the periods already imported count as covered: a folder of this year's files says nothing of last year's, imported before
  const existing = (await repo.listImportBatches(db)).flatMap((b) => {
    const p = b.params.period as { from?: unknown; to?: unknown; scope?: unknown } | undefined;
    return b.accountId && p && typeof p.from === "string" && typeof p.to === "string" ? [{ source: b.source, accountId: b.accountId, period: { from: p.from, to: p.to, ...(typeof p.scope === "string" ? { scope: p.scope } : {}) } }] : [];
  });
  const warnings = folderChecks(files, lines, existing);
  for (const l of lines) {
    const w = warnings.get(l.file.sha256);
    if (w && w.length > 0) l.warnings = w;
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
    for (const f of same) add(f.sha256, `same rows as ${same.filter((x) => x !== f).map((x) => x.relPath).join(", ")}: one report downloaded twice, so the one meant for this name may be missing`);
  }
  for (const f of readable) {
    const year = yearInName(f.filename);
    const what = f.printed ?? f.period;
    if (!year || !what) continue;
    if (what.to < year.from || what.from > year.to) add(f.sha256, `its name says FY${year.from.slice(0, 4)}-${year.to.slice(2, 4)}, but it ${f.printed ? "prints the period" : "has rows from"} ${what.from} to ${what.to}`);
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
        add(f.sha256, `no file of this report covers ${dayAfter} to ${before.toISOString().slice(0, 10)}, just before it: a file missing?`);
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
}

export interface FolderRunResult {
  done: number;
  skipped: number;
  failed: { lineId: string; filename: string; message: string }[];
  accountsCreated: string[];
  /** What the app's own steps did once every file was in (Confirm all, Create all, Add all), and decisions they let through. */
  after: string[];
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
  const result: FolderRunResult = { done: 0, skipped: 0, failed: [], accountsCreated: [], after: [] };
  let changedAny: string | null = null;
  // the data the plan was made against: replaced mid-run, the rest of the plan is not written into what replaced it
  const generation = dataGeneration(db);
  // accounts whose file went in but whose follow-ups then failed: they run again at the end, once
  const followUpsDue = new Map<string, { lineId: string; filename: string; pick: { files: { name: string; rows: CanonicalRow[] }[]; committed: boolean } | null }>();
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
      result.stopped = "The data was replaced while the folder was importing (Start over or Restore): the rest was not imported. Read the folder again.";
      changedAny = null;
      break;
    }
    // the plan may be older than the ledger (the screen's plan run a second time): a file already in for this account is not
    // imported again. A statement of holdings has no rows to be recognised by, so it would go in whole each time
    const target = line.target;
    if (target.kind === "existing" && (await repo.listImportBatches(db)).some((b) => b.sha256 === line.file.sha256 && b.accountId === target.account.id)) {
      unlock();
      result.skipped += 1;
      io.onLine?.(line.id, "skipped", "Skipped: already imported.");
      continue;
    }
    io.onLine?.(line.id, "running", "Importing…");
    let madeHere: Account | null = null;
    let state: LineRunState = "failed";
    let committedTo: { account: Account; pick: { files: { name: string; rows: CanonicalRow[] }[]; committed: boolean } | null } | null = null;
    try {
      const reader = line.file.reader!;
      const bytes = await io.read(line.file.path);
      const sha = await sha256HexBytes(bytes);
      if (sha !== line.file.sha256) throw new Error("The file changed since the folder was read: read the folder again");
      const input: StatementFileInput = { filename: line.file.filename, bytes, sha256: sha, ...(line.file.password !== undefined ? { password: line.file.password } : {}) };
      const needsGrid = reader.kind !== "parser" || !isPdf(bytes, input.filename);
      if (needsGrid) {
        const m = reader.kind === "saved" ? (reader.preset.mapping as unknown as ColumnMapping) : undefined;
        const g = await gridOf(bytes, input.filename, input.password, m).catch(() => undefined);
        if (g) input.grid = g;
      }
      const before = result.accountsCreated.length;
      const account = await accountFor(db, line, result.accountsCreated);
      if (!account) throw new Error("No account to import into");
      if (result.accountsCreated.length > before) madeHere = account;
      const read = await readStatement(input, reader, account);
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
      const follow = await afterStatements(db, account, { committed: outcome.commit !== null, auto: false, pick: lastOfPick.get(key) === i ? pick : null });
      state = outcome.commit ? "done" : "skipped";
      if (outcome.commit) {
        result.done += 1;
        const c = outcome.commit;
        const bits = [`${c.inserted} row${c.inserted === 1 ? "" : "s"}`];
        if (c.holdingCheckpoints) bits.push(`${c.holdingCheckpoints} holding${c.holdingCheckpoints === 1 ? "" : "s"}`);
        if (outcome.instrumentsCreated) bits.push(`${outcome.instrumentsCreated} new instrument${outcome.instrumentsCreated === 1 ? "" : "s"}`);
        if (outcome.superseded.length) bits.push(`replaced ${outcome.superseded.join(", ")}`);
        io.onLine?.(line.id, "done", [`Imported into ${account.institution} · ${account.name}: ${bits.join(", ")}.`, ...follow.lines].join(" "));
      } else {
        result.skipped += 1;
        io.onLine?.(line.id, "skipped", [`Skipped: ${outcome.skipped ?? "nothing to import"}.`, ...follow.lines].join(" "));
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
        io.onLine?.(line.id, "done", `Imported, but the steps after it failed: ${message}. They run again once every file is in.`);
      } else {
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
      if (dataGeneration(db) !== generation) throw new Error("the data was replaced while the folder was importing");
      for (const [accountId, due] of followUpsDue) {
        const account = await repo.getAccount(db, accountId);
        if (!account) continue;
        try {
          await afterStatements(db, account, { committed: true, auto: false, pick: due.pick });
          result.after.push(`The steps after ${due.filename} ran.`);
        } catch (e) {
          const message = `The steps after ${due.filename} failed again: ${e instanceof Error ? e.message : String(e)}. Delete that import and import the file again.`;
          result.after.push(message);
          result.failed.push({ lineId: due.lineId, filename: due.filename, message });
        }
      }
      if (changedAny) result.after.push(...(await afterImport(db, { accountId: changedAny })).lines);
      // replays go again from here, under this lock: a price fetch waiting on it replays only after these steps
      releaseReplays();
      const replay = await afterImportCommitted(db);
      if (replay.applied > 0) result.after.push(`${replay.applied} saved decision${replay.applied === 1 ? "" : "s"} applied.`);
      for (const o of replay.outcomes) if (o.status === "failed") result.after.push(`Could not apply: ${o.what}. ${o.message ?? ""}`.trim());
    } catch (e) {
      result.after.push(`The steps after the imports stopped: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      releaseReplays();
      unlock();
    }
  }
  releaseReplays();
  return result;
}
