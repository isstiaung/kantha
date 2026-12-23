import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "react-router";
import { useGuardWhileRunning } from "@/app/runGuard";
import type { Account, ImportPreset } from "@/core/db/schema";
import {
  applyMapping,
  balanceContinuity,
  checkpointFromRows,
  type BalanceBreak,
  detectAll,
  hashRows,
  legacyHashRows,
  possibleCrossFileDuplicates,
  loadGrid,
  openingBalanceFromRows,
  openingPlugsFrom,
  parserById,
  partitionByHash,
  PdfPasswordError,
  suggestMapping,
  featuresOf,
  importConflicts,
  type BespokeParser,
  type ColumnMapping,
  type Detection,
  type Grid,
  type HashedRow,
  type LoadGridOptions,
  type MappingError,
  type OpeningPlug,
  type PlugChange,
} from "@/core/importers";
import { statementChain } from "@/core/importers/chain";
import { LIABILITY_ACCOUNT_TYPES } from "@/core/model/enums";
import { sha256HexBytes } from "@/core/importers/commit";
import { afterStatements, changedLedger, commitStatement, type ReadStatement, type Reader, type StatementFileInput, type StatementOutcome } from "@/core/importers/statementImport";
import { headerSignatures, matchBuiltinPreset, toColumnMapping, type BuiltinPreset } from "@/core/importers/presets";
import { today } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { useDb } from "@/app/DbProvider";
import { useAccounts, useImportPresets, useInstruments } from "@/app/queries";
import { ensureImportsDir, fileDay, pickFiles, pickFolder, pickSavePath, readBytes, statementsDir, writeBytes } from "@/platform";
import { templateCsv } from "@/core/importers/template/template";
import { Badge, Button, Card, Checkbox, Dialog, ErrorText, Field, Input, PageHeader, Select, Table, Td, Th } from "@/ui/primitives";
import { fmtDate, fmtMoney } from "@/ui/format";
import { GridPreview, MappingEditor } from "./MappingEditor";
import { PasswordForm, saveTarget } from "./usePasswordPrompt";
import { savedPasswords } from "./savedPasswords";
import type { PasswordAnswer } from "@/core/importers/folder";
import { BespokeReview, type BespokeFile } from "./BespokeReview";
import { instrumentsToCheckAfterImport } from "@/core/market";
import { acquireLedgerLock } from "@/core/ledgerLock";
import { perform, type ReplayResult } from "@/core/decisions";

/** What a replay after an import did, for the done card. */
function replayLines(r: ReplayResult): string[] {
  const out: string[] = [];
  if (r.applied > 0) out.push(`${r.applied} saved decision${r.applied === 1 ? "" : "s"} applied.`);
  for (const o of r.outcomes) if (o.status === "failed") out.push(`Could not apply: ${o.what}. ${o.message ?? ""}`.trim());
  if (r.blocked) out.push(`${r.waiting} waiting for ${r.blocked.files.map((f) => f.filename).join(", ")}.`);
  return out;
}
import { useAutoPrices } from "@/features/market/hooks";
import { onFilesDropped } from "@/platform";
import { FolderImport } from "./FolderImport";
import { txnTypeLabel } from "@/ui/labels";
import { AutoPricesLine } from "@/features/market/AutoPricesLine";

const SOURCE = "generic";
/** Below this, a bespoke parser's claim is ignored and the file goes to the column mapper. */
const BESPOKE_MIN_CONFIDENCE = 0.5;
const EXTENSIONS = ["csv", "txt", "xls", "xlsx", "pdf", "json"];

type Step = "pick" | "map" | "preview" | "done";

interface LoadedFile {
  path: string;
  filename: string;
  bytes: Uint8Array;
  grid: Grid;
  kind?: "csv" | "sheet" | "pdf";
  /** Parser notes (e.g. a PDF page whose header differed); shown, not fatal. */
  warnings: string[];
  /** Password of an encrypted PDF, kept in memory only for re-parsing during this import. */
  password?: string;
  parseError?: string;
  /** The file's own day (its date on disk), recorded with its import. */
  day?: string;
}

interface PasswordPrompt {
  /** A new form for every question, so the field starts empty. */
  n: number;
  filename: string;
  reason: "needed" | "incorrect";
  resolve: (answer: PasswordAnswer | null) => void;
}

interface FileResult {
  file: LoadedFile;
  rows: import("@/core/importers").CanonicalRow[];
  errors: MappingError[];
  /** Set when the file's headers differ from the pick's and a built-in preset mapped it instead. */
  ownPreset?: string;
}

interface FilePartition {
  file: LoadedFile;
  fresh: HashedRow[];
  duplicates: HashedRow[];
  checkpoint: { date: string; balance: import("@/core/model/decimal").Dec } | null;
  /** What committing this summary report would do besides adding rows: skip it, or replace earlier imports. */
  outcome?: { skip?: string; replaces?: string[] };
}

interface Partitioned {
  files: FilePartition[];
  fresh: HashedRow[];
  duplicates: HashedRow[];
  /** Latest closing balance across all files. */
  checkpoint: FilePartition["checkpoint"];
  /** Balance before the earliest row: what the ledger the day before must reach; the import plugs any difference. */
  opening: { date: string; balance: import("@/core/model/decimal").Dec; firstRowDate: string; alreadyOnLedger: boolean } | null;
  /** Opening balances recorded earlier that these rows reach back over; re-derived after import. */
  priorPlugs: OpeningPlug[];
  /** Balance-less rows taken as the same row as one of another file ("possible duplicate: check"). */
  crossFile: string[];
}

export function ImportPage() {
  const { db } = useDb();
  const qc = useQueryClient();
  const autoPrices = useAutoPrices();
  const navigate = useNavigate();
  const accounts = useAccounts();
  const presets = useImportPresets();
  const instruments = useInstruments();

  const [step, setStep] = useState<Step>("pick");
  // Import a folder (or files dropped on the page): the paths to plan, null for Documents/statements, false when not open
  const [folder, setFolder] = useState<string[] | null | false>(false);
  /** "Import a folder…": the folder is chosen first (the dialog opens at Documents/statements); nothing is read until it is. */
  async function chooseFolder() {
    try {
      const dir = await pickFolder({ title: "Choose the folder of statements", defaultPath: await statementsDir() });
      if (dir) setFolder([dir]);
    } catch (e) {
      setError(e);
    }
  }
  /** "Download template": the app's CSV template for the owner's own record, saved where the statements are. */
  const [templateSaved, setTemplateSaved] = useState<string | null>(null);
  async function downloadTemplate() {
    try {
      const path = await pickSavePath({ defaultName: "my-trades.csv", extensions: ["csv"], title: "Save the template", defaultDir: await statementsDir() });
      if (!path) return;
      await writeBytes(path, new TextEncoder().encode(templateCsv()));
      setTemplateSaved(path);
    } catch (e) {
      setError(e);
    }
  }
  useEffect(() => {
    if (step !== "pick") return;
    let stop: (() => void) | undefined;
    let gone = false;
    void onFilesDropped((paths) => setFolder(paths)).then((u) => (gone ? u() : (stop = u)));
    return () => {
      gone = true;
      stop?.();
    };
  }, [step]);
  const [searchParams] = useSearchParams();
  // ?account=<id>: preselected from the Sources page
  const [accountId, setAccountId] = useState(() => searchParams.get("account") ?? "");
  const [presetId, setPresetId] = useState("");
  const [files, setFiles] = useState<LoadedFile[]>([]);
  const [mapping, setMapping] = useState<ColumnMapping | null>(null);
  /** Built-in layout recognised from the headers (shown as provenance; a saved preset still wins). */
  const [builtin, setBuiltin] = useState<BuiltinPreset | null>(null);
  /** Bespoke parser path: every parser's opinion of the lead file, the one in use, and what it read per file. */
  const [detections, setDetections] = useState<Detection[]>([]);
  /** Every file's own detections (by path), so a pick mapped by columns can still name the file a bespoke parser owns. */
  const [fileDetections, setFileDetections] = useState<Record<string, Detection[]>>({});
  const [parser, setParser] = useState<BespokeParser | null>(null);
  const [parsedFiles, setParsedFiles] = useState<BespokeFile[]>([]);
  const [savePreset, setSavePreset] = useState(false);
  const [presetName, setPresetName] = useState("");
  const [partitioned, setPartitioned] = useState<Partitioned | null>(null);
  const [showDupes, setShowDupes] = useState(false);
  const [busy, setBusy] = useState(false);
  useGuardWhileRunning("The import", busy);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<{ inserted: number; batches: number; checkpointed: boolean; holdingCheckpoints: number; instrumentsCreated: number; termsUpdated: number; gaps: number; mirrorsReplaced: number; openingRecorded: boolean; openingChanges: PlugChange[]; incomeReported: number; incomeMatched: number; superseded: string[]; skipped: string[]; mirrorsDropped: number; reconstructed: string[]; settled: string[]; deposits: string[]; decisions: string[]; auto: string[] } | null>(null);
  const [pwPrompt, setPwPrompt] = useState<PasswordPrompt | null>(null);
  const pwAsked = useRef(0);
  // the choice to save a password carries from one question to the next
  const pwSave = useRef(true);
  // Last password that opened a file in this pick: card statements share one password across months. Cleared after each pick.
  const lastPassword = useRef<string | undefined>(undefined);
  // Re-entrancy guard for commit: React's `disabled` only applies after a re-render.
  const committing = useRef(false);

  function askPassword(filename: string, reason: PasswordPrompt["reason"]): Promise<PasswordAnswer | null> {
    return new Promise((resolve) => {
      setPwPrompt({ n: ++pwAsked.current, filename, reason, resolve });
    });
  }

  /** Hand the answer to the waiting loader. The prompt stays open on a retry; `loadOne` clears it when the file resolves. */
  function answerPassword(answer: PasswordAnswer | null) {
    if (answer && saveTarget() !== null) pwSave.current = answer.save;
    pwPrompt?.resolve(answer);
    if (answer === null) setPwPrompt(null);
  }

  /**
   * Parse one file. A protected PDF is tried with the password that opened the last file of this pick, with none, then with
   * each saved one; the prompt appears only when none opens it, and a password typed there is saved when the owner
   * leaves that ticked. Never throws for a bad file: the error rides on the LoadedFile.
   */
  async function loadOne(path: string, opts: LoadGridOptions): Promise<LoadedFile> {
    const bytes = await readBytes(path);
    const filename = path.split(/[\\/]/).pop() ?? path;
    const onDisk = await fileDay(path).catch(() => null);
    const day = onDisk ? (onDisk < today() ? onDisk : today()) : undefined;
    const empty: Grid = { headers: [], rows: [], headerRow: 0 };
    const attempt = (password: string | undefined) => loadGrid(bytes, filename, { pdf: { preferHeaders: headerSignatures(account?.type) }, ...opts, ...(password !== undefined ? { password } : {}) });
    const opened = (loaded: Awaited<ReturnType<typeof attempt>>, password: string | undefined): LoadedFile => {
      if (password !== undefined) lastPassword.current = password;
      return { path, filename, bytes, grid: loaded.grid, kind: loaded.kind, warnings: loaded.warnings, ...(password !== undefined ? { password } : {}), ...(day ? { day } : {}) };
    };
    try {
      const remembered = opts.password ?? lastPassword.current;
      if (remembered !== undefined) {
        try {
          return opened(await attempt(remembered), remembered);
        } catch (e) {
          // a remembered password that fails is not the user's mistake: go on to the saved ones, then ask
          if (!(e instanceof PdfPasswordError)) throw e;
        }
      }
      const silent = await savedPasswords.open(attempt);
      if (silent) return opened(silent.value, silent.password);
      let reason: PasswordPrompt["reason"] = "needed";
      for (;;) {
        const answer = await askPassword(filename, reason);
        if (answer === null) return { path, filename, bytes, grid: empty, warnings: [], parseError: "Skipped: no password given" };
        try {
          const loaded = await attempt(answer.password);
          if (answer.save) await savedPasswords.remember(answer.password, filename);
          return opened(loaded, answer.password);
        } catch (e) {
          if (!(e instanceof PdfPasswordError)) throw e;
          reason = "incorrect";
        }
      }
    } catch (e) {
      return { path, filename, bytes, grid: empty, warnings: [], parseError: e instanceof Error ? e.message : String(e) };
    } finally {
      setPwPrompt(null);
    }
  }

  const account: Account | undefined = useMemo(() => accounts.data?.find((a) => a.id === accountId), [accounts.data, accountId]);
  const preset: ImportPreset | undefined = useMemo(() => presets.data?.find((p) => p.id === presetId), [presets.data, presetId]);
  const presetOptions = useMemo(
    () => (presets.data ?? []).filter((p) => !p.accountId || p.accountId === accountId),
    [presets.data, accountId],
  );

  useEffect(() => {
    if (preset) setPresetName(preset.name);
  }, [preset]);

  const first = files[0];

  /**
   * The pick's mapping applied to every file with the lead file's headers; a file with a different
   * layout (an XLS among PDFs) is mapped by the built-in preset that knows it, else it surfaces as
   * errors on that file.
   */
  const applied = useMemo<FileResult[] | null>(() => {
    if (files.length === 0 || !account) return null;
    if (parser) {
      return files.map((file) => {
        const p = parsedFiles.find((x) => x.path === file.path);
        if (!p || !p.result) return { file, rows: [], errors: [{ rowIndex: -1, message: p?.error ?? file.parseError ?? "Not parsed" }] };
        return { file, rows: p.result.rows, errors: [] };
      });
    }
    if (!mapping) return null;
    const headerKey = (f: LoadedFile) => f.grid.headers.map((h) => h.toLowerCase().replace(/[\s.*]+/g, "")).join("|");
    const lead = files.find((f) => !f.parseError);
    const leadKey = lead ? headerKey(lead) : null;
    return files.map((file) => {
      if (file.parseError) return { file, rows: [], errors: [{ rowIndex: -1, message: file.parseError }] };
      // a file a bespoke parser owns is not a flat table; mapping its columns would make rows of nothing
      const owner = fileDetections[file.path]?.[0];
      if (owner && owner.confidence >= BESPOKE_MIN_CONFIDENCE) return { file, rows: [], errors: [{ rowIndex: -1, message: `This is a ${owner.parser.label} file. Import it in a pick of its own.` }] };
      try {
        let m = mapping;
        let ownPreset: string | undefined;
        if (headerKey(file) !== leadKey) {
          const p = matchBuiltinPreset(file.grid, { accountType: account.type });
          if (p) {
            m = toColumnMapping(p, file.grid, mapping.currency);
            ownPreset = p.label;
          }
        }
        const r = applyMapping(file.grid, m, { accountType: account.type });
        return { file, rows: r.rows, errors: r.errors, ...(ownPreset ? { ownPreset } : {}) };
      } catch (e) {
        return { file, rows: [], errors: [{ rowIndex: -1, message: e instanceof Error ? e.message : String(e) }] };
      }
    });
  }, [files, mapping, account, parser, parsedFiles, fileDetections]);

  const totalRows = applied?.reduce((n, f) => n + f.rows.length, 0) ?? 0;
  const presetNameMissing = !parser && savePreset && presetName.trim() === "";
  /** Statement running-balance check across all files (bank/card statements carry a balance per row). */
  const continuity = useMemo(() => {
    if (!applied) return null;
    let checked = 0;
    const breaks: (BalanceBreak & { file: string })[] = [];
    for (const f of applied) {
      const c = balanceContinuity(f.rows, account ? { liability: LIABILITY_ACCOUNT_TYPES.has(account.type) } : {});
      checked += c.checked;
      for (const b of c.breaks) breaks.push({ ...b, file: f.file.filename });
    }
    return checked === 0 ? null : { checked, breaks };
  }, [applied]);
  /** How the files hand over to each other: each statement must open where the previous one closed. */
  const chain = useMemo(() => {
    if (!applied || applied.length < 2) return null;
    const c = statementChain(applied.map((f) => ({ name: f.file.filename, rows: f.rows })), account ? { liability: LIABILITY_ACCOUNT_TYPES.has(account.type) } : {});
    return c.links.length < 2 ? null : c;
  }, [applied]);
  /** A bespoke file can carry holdings or deposit terms without a single transaction (a deposit summary). */
  const extrasToCommit = parser ? parsedFiles.some((p) => (p.result?.checkpoints.some((c) => c.kind === "holding") ?? false) || (p.result?.instrumentsSeen.some((s) => s.terms) ?? false) || (p.result?.reportedIncome?.length ?? 0) > 0) : false;
  /** Cash currency the balance checkpoint is recorded in. */
  const currency = mapping?.currency ?? account?.currency ?? "INR";

  /** Statement balance per file: the parser's own balance checkpoint when it has one, else the rows' running balance. */
  function fileCheckpoint(f: FileResult): { date: string; balance: import("@/core/model/decimal").Dec } | null {
    const parsed = parser ? parsedFiles.find((x) => x.path === f.file.path)?.result : undefined;
    const fromParser = parsed?.checkpoints.filter((c) => c.kind === "balance" && c.value !== undefined).sort((a, b) => (a.date < b.date ? 1 : -1))[0];
    if (fromParser && fromParser.value) return { date: fromParser.date, balance: fromParser.value };
    return checkpointFromRows(f.rows);
  }
  const allErrors = useMemo(() => (applied ?? []).flatMap((f) => f.errors.map((e) => ({ ...e, file: f.file.filename }))), [applied]);
  const checkpoint = useMemo(() => {
    if (!applied) return null;
    let best: { date: string; balance: import("@/core/model/decimal").Dec } | null = null;
    for (const f of applied) {
      const c = fileCheckpoint(f);
      if (c && (!best || c.date > best.date)) best = c;
    }
    return best;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [applied, parser, parsedFiles]);

  function reset() {
    setStep("pick");
    setFiles([]);
    setMapping(null);
    setBuiltin(null);
    lastPassword.current = undefined;
    setDetections([]);
    setFileDetections({});
    setParser(null);
    setParsedFiles([]);
    setPartitioned(null);
    setResult(null);
    setError(null);
    setSavePreset(false);
    setShowDupes(false);
  }

  async function chooseFile() {
    if (!account) return;
    setError(null);
    setBusy(true);
    try {
      const paths = await pickFiles({ multiple: true, extensions: EXTENSIONS, title: "Choose one or more statement exports" });
      if (paths.length === 0) return;
      await loadPaths(paths, account);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  // a file the folder import sends here to be imported by hand (a line its reader could not read, a guessed layout):
  // it opens once its account is chosen
  const [fromFolder, setFromFolder] = useState<string | null>(null);
  function openFromFolder(path: string, intoAccount: string | null) {
    setFolder(false);
    if (intoAccount) setAccountId(intoAccount);
    setFromFolder(path);
  }
  useEffect(() => {
    if (!fromFolder || !account || step !== "pick" || busy) return;
    const path = fromFolder;
    setFromFolder(null);
    setError(null);
    setBusy(true);
    void loadPaths([path], account)
      .catch((e: unknown) => setError(e))
      .finally(() => setBusy(false));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [fromFolder, account, step, busy]);

  /** Read the chosen files for the account: the parser that claims them, else the column mapping, and on to the mapping step. */
  async function loadPaths(paths: readonly string[], account: Account) {
    const presetMapping = preset?.mapping as ColumnMapping | undefined;
    // PDFs find their own header row; a preset's headerRow only applies to sheet/CSV files.
    const opts: LoadGridOptions = presetMapping ? { headerRow: presetMapping.headerRow, sheet: presetMapping.sheet } : {};
    const loadedFiles: LoadedFile[] = [];
    for (const path of [...paths].sort()) {
      const isPdfPath = /\.pdf$/i.test(path);
      loadedFiles.push(await loadOne(path, isPdfPath ? { sheet: opts.sheet } : opts));
    }
    // The password served this pick; each LoadedFile keeps its own for re-parsing.
    lastPassword.current = undefined;
    let lead = loadedFiles.find((f) => !f.parseError);
    if (!lead) throw new Error(loadedFiles[0]?.parseError ?? "Could not read the selected files");
    setFiles(loadedFiles);
    // A saved preset means the user already decided this is a flat table; otherwise ask the bespoke parsers first.
    // One parser serves the whole pick: the one most of the files are recognised as (a stray Tax P&L among
    // tradebooks is then the odd one out, whatever the filenames sort to).
    if (!presetMapping) {
      const perFile: { file: LoadedFile; dets: Detection[] }[] = [];
      for (const f of loadedFiles) {
        if (f.parseError) continue;
        perFile.push({ file: f, dets: await detectAll({ filename: f.filename, bytes: f.bytes, grid: f.grid, ...(f.password !== undefined ? { password: f.password } : {}) }) });
      }
      setFileDetections(Object.fromEntries(perFile.map((p) => [p.file.path, p.dets])));
      // a file no bespoke parser recognises votes for the column mapper (a bank's statements with one deposit summary among them stay a bank pick)
      const votes = new Map<string, number>();
      for (const { dets } of perFile) {
        const best = dets[0];
        const id = best && best.confidence >= BESPOKE_MIN_CONFIDENCE ? best.parser.id : "generic";
        votes.set(id, (votes.get(id) ?? 0) + 1);
      }
      const leadId = [...votes.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
      if (leadId && leadId !== "generic") {
        const leadEntry = perFile.find((p) => p.dets[0]?.parser.id === leadId) ?? perFile[0];
        const dets = leadEntry?.dets ?? [];
        setDetections(dets);
        const best = dets[0];
        if (best && best.confidence >= BESPOKE_MIN_CONFIDENCE) {
          await parseWith(best.parser, loadedFiles, account);
          setStep("map");
          return;
        }
      } else {
        // the mapper leads: its headers come from a file the mapper owns, not from a stray bespoke file that sorts first
        const generic = perFile.find((p) => !(p.dets[0] && p.dets[0].confidence >= BESPOKE_MIN_CONFIDENCE)) ?? perFile[0];
        if (generic) lead = generic.file;
        setDetections(generic?.dets ?? []);
      }
    }
    const recognised = presetMapping ? null : matchBuiltinPreset(lead.grid, { accountType: account.type });
    setBuiltin(recognised);
    setMapping(
      presetMapping ??
        (recognised ? toColumnMapping(recognised, lead.grid, account.currency) : suggestMapping(lead.grid, { accountType: account.type, currency: account.currency })),
    );
    if (!presetMapping) setPresetName(recognised ? recognised.label : `${account.institution} ${lead.filename.split(".").pop()?.toUpperCase() ?? ""}`.trim());
    setStep("map");
  }

  /** Run one bespoke parser over every file; per-file failures are reported, not thrown. */
  async function parseWith(p: BespokeParser, loaded: LoadedFile[], acct: Account) {
    const out: BespokeFile[] = [];
    for (const f of loaded) {
      if (f.parseError) {
        out.push({ filename: f.filename, path: f.path, result: null, error: f.parseError });
        continue;
      }
      // One parser per pick. A file another parser owns (a Tax P&L among tradebooks) is named, not silently read as nothing.
      const input = { filename: f.filename, bytes: f.bytes, grid: f.grid, ...(f.password !== undefined ? { password: f.password } : {}) };
      if (loaded.length > 1 && (await p.detect(input)) < BESPOKE_MIN_CONFIDENCE) {
        const other = (await detectAll(input)).find((d) => d.parser.id !== p.id && d.confidence >= BESPOKE_MIN_CONFIDENCE);
        out.push({
          filename: f.filename,
          path: f.path,
          result: null,
          error: other ? `This is a ${other.parser.label} file, not a ${p.label} file. Import it in a pick of its own.` : `Not a ${p.label} file. Import it with the column mapper in a pick of its own.`,
        });
        continue;
      }
      try {
        const result = await p.parse(
          { filename: f.filename, bytes: f.bytes, grid: f.grid, ...(f.password !== undefined ? { password: f.password } : {}) },
          { accountCurrency: acct.currency, account: { institution: acct.institution, name: acct.name, type: acct.type } },
        );
        out.push({ filename: f.filename, path: f.path, result });
      } catch (e) {
        out.push({ filename: f.filename, path: f.path, result: null, error: e instanceof Error ? e.message : String(e) });
      }
    }
    setParser(p);
    setParsedFiles(out);
    setMapping(null);
    setBuiltin(null);
  }

  /** Switch between the detected parsers, or fall back to the column mapper. */
  async function switchParser(id: string) {
    if (!account || files.length === 0) return;
    setBusy(true);
    setError(null);
    try {
      if (id === "generic") {
        const lead = files.find((f) => !f.parseError);
        if (!lead) return;
        setParser(null);
        setParsedFiles([]);
        const recognised = matchBuiltinPreset(lead.grid, { accountType: account.type });
        setBuiltin(recognised);
        setMapping(recognised ? toColumnMapping(recognised, lead.grid, account.currency) : suggestMapping(lead.grid, { accountType: account.type, currency: account.currency }));
        setPresetName(recognised ? recognised.label : `${account.institution} ${lead.filename.split(".").pop()?.toUpperCase() ?? ""}`.trim());
        return;
      }
      const p = parserById(id);
      if (!p) throw new Error(`Unknown parser ${id}`);
      await parseWith(p, files, account);
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  async function reparse(headerRow: number) {
    if (files.length === 0 || !account || !mapping) return;
    setBusy(true);
    try {
      const next: LoadedFile[] = [];
      for (const f of files) {
        try {
          const loaded = await loadGrid(f.bytes, f.filename, { headerRow, sheet: mapping.sheet, pdf: { preferHeaders: headerSignatures(account?.type) }, ...(f.password !== undefined ? { password: f.password } : {}) });
          next.push({ ...f, grid: loaded.grid, kind: loaded.kind, warnings: loaded.warnings, parseError: undefined });
        } catch (e) {
          next.push({ ...f, parseError: e instanceof Error ? e.message : String(e) });
        }
      }
      setFiles(next);
      const lead = next.find((f) => !f.parseError);
      if (lead) {
        const recognised = matchBuiltinPreset(lead.grid, { accountType: account.type });
        setBuiltin(recognised);
        const base = recognised ? toColumnMapping(recognised, lead.grid, account.currency) : suggestMapping(lead.grid, { accountType: account.type, currency: account.currency });
        setMapping({ ...base, headerRow, sheet: mapping.sheet });
      }
    } finally {
      setBusy(false);
    }
  }

  async function toPreview() {
    if (!applied || !account) return;
    setBusy(true);
    setError(null);
    try {
      // rows stored under the legacy identity (type, parser id) are found through their legacy hashes too
      const perFile: { f: FileResult; hashes: string[]; legacy: string[][] }[] = [];
      for (const f of applied) perFile.push({ f, hashes: await hashRows(parser?.id ?? SOURCE, account.id, f.rows), legacy: await legacyHashRows(parser?.id ?? SOURCE, account.id, f.rows) });
      const existing = new Set(await repo.existingHashes(db, perFile.flatMap((p) => [...p.hashes, ...p.legacy.flat()])));
      const parts: FilePartition[] = [];
      for (const { f, hashes, legacy } of perFile) {
        // a summary report may be skipped (same file, or a larger / partly overlapping one already imported) or replace
        // earlier imports of periods inside its own; the preview says so, and a replaced import's rows do not count as duplicates
        let outcome: FilePartition["outcome"];
        const parsed = parser ? parsedFiles.find((p) => p.path === f.file.path)?.result : undefined;
        if (parser && parsed?.period) {
          const c = await importConflicts(db, { source: parser.id, accountId: account.id, period: parsed.period, sha256: await sha256HexBytes(f.file.bytes), features: featuresOf(parsed) });
          if (c.duplicate) outcome = { skip: `already imported as ${c.duplicate.filename}` };
          else if (c.containing) outcome = { skip: `${c.containing.filename} already covers ${fmtDate(parsed.period.from)} – ${fmtDate(parsed.period.to)}` };
          else if (c.partial.length > 0) outcome = { skip: `its period overlaps ${c.partial.map((b) => b.filename).join(", ")} only partly; delete that import first or download a report covering both` };
          else if (c.replaces.length > 0) {
            outcome = { replaces: c.replaces.map((b) => b.filename) };
            for (const b of c.replaces) for (const r of (await repo.listTransactions(db, { importBatchId: b.id }, { limit: 1_000_000, offset: 0 })).rows) if (r.sourceRowHash) existing.delete(r.sourceRowHash);
          }
        }
        if (outcome?.skip) {
          parts.push({ file: f.file, fresh: [], duplicates: [], checkpoint: null, outcome });
          continue;
        }
        // rows accepted from earlier files count as existing for later ones (overlapping date ranges)
        const part = partitionByHash(f.rows, hashes, existing, legacy);
        for (const h of part.fresh) existing.add(h.hash);
        parts.push({ file: f.file, fresh: part.fresh, duplicates: part.duplicates, checkpoint: fileCheckpoint(f), ...(outcome ? { outcome } : {}) });
      }
      let best: FilePartition["checkpoint"] = null;
      for (const p of parts) if (p.checkpoint && (!best || p.checkpoint.date > best.date)) best = p.checkpoint;
      // Opening balance implied by the earliest statement's first row: shown, and plugged by the import's one rule.
      let opening: Partitioned["opening"] = null;
      let earliest: ReturnType<typeof openingBalanceFromRows> = null;
      for (const f of applied) {
        const o = openingBalanceFromRows(f.rows, { liability: LIABILITY_ACCOUNT_TYPES.has(account.type) });
        if (o && (!earliest || o.firstRowDate < earliest.firstRowDate)) earliest = o;
      }
      if (earliest) {
        const prior = await repo.listTransactions(db, { accountId: account.id, to: earliest.firstRowDate }, { limit: 1, offset: 0 });
        opening = { ...earliest, alreadyOnLedger: prior.total > 0 };
      }
      const fresh = parts.flatMap((p) => p.fresh);
      let earliestFresh: string | null = null;
      for (const h of fresh) if (earliestFresh === null || h.row.tradeDate < earliestFresh) earliestFresh = h.row.tradeDate;
      const priorPlugs = earliestFresh ? await openingPlugsFrom(db, account.id, earliestFresh) : [];
      // a balance-less row that dedupes against another file may be a second, real spend (identical rows are numbered per file only)
      const loose = new Set(parts.flatMap((p) => p.duplicates).filter((d) => d.row.balance === undefined).map((d) => d.hash));
      const storedFrom = new Map<string, string>();
      if (loose.size > 0) {
        const names = new Map((await repo.listImportBatches(db)).map((b) => [b.id, b.filename]));
        for (const t of await repo.allTransactions(db)) if (t.sourceRowHash && loose.has(t.sourceRowHash) && t.importBatchId) storedFrom.set(t.sourceRowHash, names.get(t.importBatchId) ?? "an earlier import");
      }
      const crossFile = possibleCrossFileDuplicates(perFile.filter((p) => !parts.find((x) => x.file === p.f.file)?.outcome?.skip).map((p) => ({ filename: p.f.file.filename, rows: p.f.rows, hashes: p.hashes })), storedFrom);
      setPartitioned({ files: parts, fresh, duplicates: parts.flatMap((p) => p.duplicates), checkpoint: best, opening, priorPlugs, crossFile });
      setStep("preview");
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  async function commit() {
    if (files.length === 0 || !account || !partitioned || (!mapping && !parser)) return;
    if (committing.current) return;
    committing.current = true;
    setBusy(true);
    setError(null);
    // the commit and everything after it hold the ledger: a price fetch's rebuilds wait for this import, and it for them
    const unlock = await acquireLedgerLock(db);
    try {
      const dir = await ensureImportsDir();
      // the day only names the folder the files are kept in; what the import books never reads the clock
      const day = today();
      const reader: Reader = parser ? { kind: "parser", id: parser.id, label: parser.label, parser } : { kind: "mapping", id: preset?.id ?? SOURCE, label: preset?.name ?? "Column mapping", mapping: mapping! };
      const archive = async (f: StatementFileInput) => {
        const storedPath = `${dir}/${day}/${f.sha256.slice(0, 12)}-${f.filename}`;
        await writeBytes(storedPath, f.bytes);
        return storedPath;
      };
      // each file through the one commit path the folder import uses too (statementImport.ts): each records the opening balance
      // its own rows imply, plugged where the ledger does not reach it; the page gives none of its own
      const outcomes: StatementOutcome[] = [];
      for (const part of partitioned.files) {
        const parsed = parser ? (parsedFiles.find((p) => p.path === part.file.path)?.result ?? null) : null;
        const rows = applied?.find((f) => f.file.path === part.file.path)?.rows ?? [];
        const file: StatementFileInput = { filename: part.file.filename, bytes: part.file.bytes, sha256: await sha256HexBytes(part.file.bytes), grid: part.file.grid, ...(part.file.password !== undefined ? { password: part.file.password } : {}), ...(part.file.day ? { day: part.file.day } : {}) };
        const read: ReadStatement = { file, reader, source: parser?.id ?? SOURCE, rows, parsed, mapping: parser ? null : mapping, errors: [] };
        const o = await commitStatement(db, account, read, { archive, filesInPick: partitioned.files.length });
        outcomes.push(o);
      }
      const results = outcomes.flatMap((o) => (o.commit ? [o.commit] : []));
      // then the follow-ups, once for the pick: a statement's own differences, deposits, income, redemptions,
      // reconstruction, the app's own steps after an import and the saved decisions this import lets through
      const follow = await afterStatements(db, account, {
        committed: results.length > 0,
        changed: outcomes.some(changedLedger),
        pick: { files: (applied ?? []).map((f) => ({ name: f.file.filename, rows: f.rows })), committed: results.length > 0 },
      });
      const r = {
        inserted: results.reduce((n, x) => n + x.inserted, 0),
        batches: results.length,
        checkpointed: results.some((x) => x.checkpointed),
        holdingCheckpoints: results.reduce((n, x) => n + x.holdingCheckpoints, 0),
        instrumentsCreated: outcomes.reduce((n, o) => n + o.instrumentsCreated, 0),
        termsUpdated: outcomes.reduce((n, o) => n + o.termsUpdated, 0),
        gaps: follow.gaps,
        mirrorsReplaced: results.reduce((n, x) => n + x.mirrorsReplaced, 0),
        openingRecorded: results.some((x) => x.openingRecorded),
        openingChanges: results.flatMap((x) => x.openingChanges),
        incomeReported: results.reduce((n, x) => n + x.incomeReported, 0),
        incomeMatched: follow.incomeMatched,
        superseded: outcomes.flatMap((o) => o.superseded),
        skipped: outcomes.flatMap((o) => (o.skipped && !o.nothingNew ? [`${o.filename}: ${o.skipped}`] : [])),
        mirrorsDropped: results.reduce((n, x) => n + x.mirrorsDropped, 0),
        reconstructed: follow.reconstructed,
        settled: follow.settled,
        deposits: follow.deposits,
        decisions: replayLines(follow.replay),
        auto: follow.auto?.lines ?? [],
      };
      if (!parser && mapping && savePreset && presetName.trim()) {
        await perform(db, "preset.save", {
          id: preset?.id,
          name: presetName.trim(),
          accountId: account.id,
          mapping: mapping as unknown as Record<string, unknown>,
        });
      }
      await qc.invalidateQueries();
      setResult(r);
      setStep("done");
      // the instruments this import brought, or whose holdings it dated earlier, get their prices in the background
      autoPrices.fetchNew(instrumentsToCheckAfterImport(db));
      // the done screen needs only the result: the file bytes, parsed grids and preview tables go now, so a
      // 5,000-row statement does not sit in the page's memory after it is committed
      setFiles([]);
      setParsedFiles([]);
      setFileDetections({});
      setPartitioned(null);
    } catch (e) {
      setError(e);
    } finally {
      unlock();
      committing.current = false;
      setBusy(false);
    }
  }

  const stepIdx = ["pick", "map", "preview", "done"].indexOf(step);

  return (
    <>
      <PageHeader
        title="Import"
        subtitle="Drop a statement export; map its columns once; preview; commit. Re-importing an overlapping statement is a no-op."
        actions={step !== "pick" ? <Button onClick={reset} disabled={busy}>Pick another file</Button> : undefined}
      />
      <ol className="mb-5 flex gap-2 text-xs">
        {["Pick file", "Map columns", "Preview", "Done"].map((label, i) => (
          <li key={label} className={`rounded-full px-2.5 py-1 ${i === stepIdx ? "bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900" : i < stepIdx ? "bg-neutral-200 dark:bg-neutral-800" : "text-neutral-400"}`}>
            {i + 1}. {label}
          </li>
        ))}
      </ol>
      <ErrorText error={error} />

      {step === "pick" && folder !== false && <FolderImport paths={folder} onClose={() => setFolder(false)} onOpenFile={openFromFolder} />}

      {step === "pick" && folder === false && (
        <Card className="p-5">
          <div className="grid max-w-2xl grid-cols-2 gap-4">
            <Field label="Into account">
              <Select value={accountId} onChange={(e) => { setAccountId(e.target.value); setPresetId(""); }}>
                <option value="">—</option>
                {(accounts.data ?? []).map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.institution} · {a.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Column mapping preset" hint="Leave empty to auto-detect">
              <Select value={presetId} onChange={(e) => setPresetId(e.target.value)} disabled={!accountId}>
                <option value="">Auto-detect</option>
                {presetOptions.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </Select>
            </Field>
          </div>
          {fromFolder && (
            <div className="mt-3 text-xs text-amber-700 dark:text-amber-300">
              From the folder: {fromFolder.split(/[\\/]/).pop()}. Choose the account it goes into; it opens as soon as you do.
            </div>
          )}
          <div className="mt-4 flex items-center gap-3">
            <Button variant="primary" disabled={!account || busy} onClick={chooseFile}>
              Choose file…
            </Button>
            <span className="text-xs text-neutral-500">CSV, XLS, XLSX or PDF. Statement PDFs are read as tables; a protected PDF asks for its password once; you choose whether it is saved on this computer.</span>
          </div>
          <div className="mt-4 flex items-center gap-3 border-t border-neutral-200 pt-4 dark:border-neutral-800">
            <Button disabled={busy} onClick={() => void chooseFolder()}>
              Import a folder…
            </Button>
            <Button disabled={busy} onClick={() => setFolder(null)}>
              Import Documents/statements
            </Button>
            <span className="text-xs text-neutral-500">Choose a folder, or read every statement in Documents/statements (or drop files and folders here): each file matched to its account, in one plan.</span>
          </div>
          <div className="mt-3 flex items-center gap-3">
            <Button disabled={busy} onClick={() => void downloadTemplate()}>
              Download template
            </Button>
            <span className="text-xs text-neutral-500">
              No export to be had? Fill in this CSV yourself (one row per trade, deposit or fee; the example rows show how), save it in Documents/statements, and import the folder. Rows missing a price are listed on To settle. A Ghostfolio export saved there is read as it is.
            </span>
          </div>
          {templateSaved && <div className="mt-2 text-xs text-emerald-700 dark:text-emerald-300">Saved {templateSaved}.</div>}
          {(accounts.data?.length ?? 0) === 0 && <div className="mt-3 text-xs text-amber-700">Create the account first under Accounts.</div>}
        </Card>
      )}

      {step === "map" && first && (mapping || parser) && account && applied && (
        <div className="flex flex-col gap-4">
          <div className="text-sm">
            <span className="font-medium">
              {files.length === 1 ? first.filename : `${files.length} files`}
            </span>
            <span className="text-neutral-500"> → {account.institution} · {account.name}</span>
            {!parser && first.grid.sheetNames && first.grid.sheetNames.length > 1 && (
              <span className="ml-3 text-xs text-neutral-500">Sheets: {first.grid.sheetNames.join(", ")}</span>
            )}
            {!parser && files.length > 1 && <span className="ml-3 text-xs text-neutral-500">Layout detected from {first.filename}; the same mapping is applied to every file.</span>}
            {parser && files.length > 1 && <span className="ml-3 text-xs text-neutral-500">{parser.label} applied to every file.</span>}
            {builtin && (
              <span className="ml-3 inline-flex items-center gap-2 text-xs">
                <Badge tone={builtin.confidence === "known" ? "green" : "amber"}>
                  Recognised: {builtin.label}
                  {builtin.confidence === "guess" ? " (unverified layout)" : ""}
                </Badge>
                {builtin.notes && <span className="text-neutral-500">{builtin.notes}</span>}
              </span>
            )}
          </div>
          {files.some((f) => f.warnings.length > 0) && (
            <ul className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-950 dark:text-amber-300">
              {files.flatMap((f) => f.warnings.map((w, i) => <li key={`${f.path}-${i}`}>{files.length > 1 ? `${f.filename}: ` : ""}{w}</li>))}
            </ul>
          )}
          {detections.length > 0 && (
            <Card className="p-4">
              <Field label="Recognised as" hint="Switch to another reader, or map the columns by hand">
                <Select value={parser?.id ?? "generic"} onChange={(e) => void switchParser(e.target.value)} disabled={busy}>
                  {detections.map((d) => (
                    <option key={d.parser.id} value={d.parser.id}>
                      {d.parser.label} ({Math.round(d.confidence * 100)}%)
                    </option>
                  ))}
                  {parser && !detections.some((d) => d.parser.id === parser.id) && <option value={parser.id}>{parser.label}</option>}
                  <option value="generic">Generic column mapping instead</option>
                </Select>
              </Field>
            </Card>
          )}
          {parser ? (
            <BespokeReview parser={parser} detections={detections} account={account} files={parsedFiles} instruments={instruments.data ?? []} />
          ) : (
            mapping && (
              <>
                <GridPreview grid={first.grid} />
                <Card className="p-4">
                  <MappingEditor grid={first.grid} mapping={mapping} onChange={setMapping} onHeaderRowChange={reparse} hideHeaderRow={first.kind === "pdf"} />
                </Card>
              </>
            )
          )}
          <Card className="p-4">
            {files.length > 1 && (
              <ul className="mb-3 grid grid-cols-2 gap-x-6 gap-y-0.5 text-xs">
                {applied.map((f) => (
                  <li key={f.file.path} className="flex justify-between gap-3">
                    <span className="truncate">{f.file.filename}</span>
                    <span className="num whitespace-nowrap text-neutral-500">
                      {f.rows.length} rows{f.errors.length ? ` · ${f.errors.length} errors` : ""}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <Badge tone={totalRows ? "green" : "red"}>{totalRows} rows parsed</Badge>
              <Badge tone={allErrors.length ? "amber" : "neutral"}>{allErrors.length} errors</Badge>
              {checkpoint && (
                <span className="text-xs text-neutral-500">
                  Closing balance {fmtMoney(checkpoint.balance, currency)} on {fmtDate(checkpoint.date)} will be recorded as a checkpoint
                </span>
              )}
              {continuity && (
                <Badge tone={continuity.breaks.length ? "red" : "green"}>
                  Running balance {continuity.breaks.length ? `breaks at ${continuity.breaks.length} row${continuity.breaks.length === 1 ? "" : "s"}` : `consistent across ${continuity.checked} rows`}
                </Badge>
              )}
              {chain && (
                <Badge tone={chain.breaks.length ? "red" : "green"}>
                  {chain.breaks.length
                    ? `Statements do not chain at ${chain.breaks.length} handover${chain.breaks.length === 1 ? "" : "s"}`
                    : `${chain.links.length} statements chain ${fmtDate(chain.links[0]!.from)} to ${fmtDate(chain.links[chain.links.length - 1]!.to)}`}
                </Badge>
              )}
            </div>
            {applied?.some((f) => f.ownPreset) && (
              <div className="mt-2 text-xs text-neutral-500">
                Other layouts in this pick, mapped by their own preset:{" "}
                {applied
                  .filter((f) => f.ownPreset)
                  .map((f) => `${f.file.filename} (${f.ownPreset})`)
                  .join("; ")}
              </div>
            )}
            {chain && chain.breaks.length > 0 && (
              <div className="mt-2 rounded-md bg-red-50 p-2 text-xs dark:bg-red-950">
                <div className="mb-1 text-red-800 dark:text-red-300">
                  A statement opens with a different balance from the one before it closed with: a month is missing, a file belongs to another account, or rows were lost in one of them.
                </div>
                <ul className="space-y-0.5">
                  {chain.breaks.slice(0, 12).map((b) => (
                    <li key={`${b.before.name}|${b.after.name}`}>
                      <span className="font-medium">{b.before.name}</span> closes at {fmtMoney(b.before.closing, currency)} on {fmtDate(b.before.to)}; <span className="font-medium">{b.after.name}</span> opens at {fmtMoney(b.after.opening, currency)} before {fmtDate(b.after.from)} (difference {fmtMoney(b.delta, currency)}{b.overlap ? ", dates overlap" : ""})
                    </li>
                  ))}
                  {chain.breaks.length > 12 && <li className="text-neutral-500">… {chain.breaks.length - 12} more</li>}
                </ul>
                <div className="mt-2">
                  {chain.breaks.some((b) => b.overlap) ? (
                    <div className="text-neutral-600">
                      Some of these statements overlap in dates. Overlapping rows in different formats can land twice (the import tells them apart only by their printed text), which is a duplicate, not a gap: nothing is adjusted for them. Import one format per period instead.
                    </div>
                  ) : (
                    <div className="text-neutral-600">
                      Each statement's opening balance is recorded with it: where the ledger the day before does not reach it, the difference is booked on that day as an opening balance, and worked out again as statements come in, so a missing month that arrives later brings it to nothing.
                    </div>
                  )}
                </div>
              </div>
            )}
            {continuity && continuity.breaks.length > 0 && (
              <div className="mt-2 rounded-md bg-red-50 p-2 text-xs dark:bg-red-950">
                <div className="mb-1 text-red-800 dark:text-red-300">
                  The statement's own running balance disagrees with the parsed rows here. Delta = statement minus parsed; a positive delta means credits are missing or debits are over-counted.
                </div>
                <Table>
                  <thead>
                    <tr>
                      <Th>Row</Th>
                      <Th>Date</Th>
                      <Th>Narration</Th>
                      <Th right>Statement</Th>
                      <Th right>Parsed</Th>
                      <Th right>Delta</Th>
                    </tr>
                  </thead>
                  <tbody>
                    {continuity.breaks.slice(0, 12).map((b, i) => {
                      // The parsed cells of this row and its neighbours, as the PDF/sheet layout bucketed them: shows what was folded or mis-filed.
                      const grid = files.find((f) => f.filename === b.file)?.grid;
                      const around = grid ? [b.rowIndex - 1, b.rowIndex, b.rowIndex + 1].filter((r) => r >= 0 && r < grid.rows.length) : [];
                      return (
                        <Fragment key={i}>
                          <tr>
                            <Td className="num">{files.length > 1 ? `${b.file} · ` : ""}{b.rowIndex + 1}</Td>
                            <Td className="num whitespace-nowrap">{fmtDate(b.tradeDate)}</Td>
                            <Td className="max-w-md truncate">{b.narration}</Td>
                            <Td right>{fmtMoney(b.statement, currency)}</Td>
                            <Td right>{fmtMoney(b.computed, currency)}</Td>
                            <Td right className={b.delta.isNegative() ? "text-red-700 dark:text-red-400" : "text-emerald-700 dark:text-emerald-400"}>{fmtMoney(b.delta, currency)}</Td>
                          </tr>
                          {grid && (
                            <tr>
                              <Td colSpan={6} className="mono whitespace-pre-wrap text-[11px] leading-4 text-neutral-500">
                                {around.map((r) => `${r === b.rowIndex ? "▶" : " "} ${r + 1}: ${grid.rows[r]!.map((c) => (c === "" ? "·" : c)).join("  |  ")}`).join("\n")}
                              </Td>
                            </tr>
                          )}
                        </Fragment>
                      );
                    })}
                    {continuity.breaks.length > 12 && (
                      <tr>
                        <Td colSpan={6} className="text-center text-neutral-500">… {continuity.breaks.length - 12} more</Td>
                      </tr>
                    )}
                  </tbody>
                </Table>
              </div>
            )}
            {allErrors.length > 0 && (
              <ul className="mt-2 max-h-32 overflow-auto text-xs text-amber-800 dark:text-amber-300">
                {allErrors.slice(0, 20).map((e, i) => (
                  <li key={i}>
                    {files.length > 1 ? `${e.file} · ` : ""}
                    {e.rowIndex >= 0 ? `row ${e.rowIndex + 1}: ` : ""}
                    {e.message}
                  </li>
                ))}
              </ul>
            )}
            {totalRows > 0 && <CanonicalTable rows={(applied.find((f) => f.rows.length)?.rows ?? []).slice(0, 8).map((row) => ({ row, hash: "" }))} currency={currency} compact />}
          </Card>
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              {!parser && (
                <>
                  <Checkbox label={preset ? "Update preset" : "Save mapping as preset"} checked={savePreset} onChange={(e) => setSavePreset(e.target.checked)} />
                  {savePreset && <Input aria-label="Preset name" value={presetName} onChange={(e) => setPresetName(e.target.value)} className="w-64" placeholder="Preset name" />}
                  {presetNameMissing && <span className="text-xs text-red-700 dark:text-red-400">Give the preset a name or untick it.</span>}
                </>
              )}
              {parser && !detections.some((d) => d.parser.id === parser.id) && <span className="text-xs text-neutral-500">Reader chosen by hand.</span>}
            </div>
            <Button variant="primary" disabled={busy || (totalRows === 0 && !extrasToCommit) || presetNameMissing} onClick={toPreview}>
              Preview import →
            </Button>
          </div>
        </div>
      )}

      {step === "preview" && partitioned && (mapping || parser) && (
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-3 gap-3">
            <Stat label="New rows" value={partitioned.fresh.length} tone="green" />
            <Stat label="Already imported" value={partitioned.duplicates.length} tone="neutral" />
            <Stat label="Parse errors" value={allErrors.length} tone={allErrors.length ? "amber" : "neutral"} />
          </div>
          {(partitioned.files.length > 1 || partitioned.files.some((p) => p.outcome)) && (
            <Card className="p-3">
              <ul className="grid grid-cols-2 gap-x-6 gap-y-0.5 text-xs">
                {partitioned.files.map((p) => (
                  <li key={p.file.path} className="flex justify-between gap-3">
                    <span className="truncate">
                      {p.file.filename}
                      {p.outcome?.skip ? <span className="ml-2 text-amber-800 dark:text-amber-300">skipped: {p.outcome.skip}</span> : ""}
                      {p.outcome?.replaces ? <span className="ml-2 text-neutral-500">replaces {p.outcome.replaces.join(", ")}</span> : ""}
                    </span>
                    <span className="num whitespace-nowrap text-neutral-500">
                      {p.fresh.length} new · {p.duplicates.length} dup
                    </span>
                  </li>
                ))}
              </ul>
            </Card>
          )}
          {partitioned.checkpoint && partitioned.fresh.length > 0 && (
            <div className="text-xs text-neutral-500">
              Closing balance {fmtMoney(partitioned.checkpoint.balance, currency)} on {fmtDate(partitioned.checkpoint.date)} will be recorded as a checkpoint.
            </div>
          )}
          {partitioned.opening && partitioned.fresh.length > 0 && (
            <Card className="p-3 text-xs">
              <span className="text-neutral-500">
                The statement shows a balance of {fmtMoney(partitioned.opening.balance, currency)} before {fmtDate(partitioned.opening.firstRowDate)}.{" "}
                {partitioned.opening.alreadyOnLedger
                  ? "Where the ledger up to then does not reach it, the difference is booked as an opening balance on the day before, and worked out again as statements come in."
                  : `It is booked as the opening balance on ${fmtDate(partitioned.opening.date)}, and worked out again if earlier statements come in.`}{" "}
                A statement whose own rows do not add up to the balance it prints gets a balance adjustment, listed on To settle.
              </span>
            </Card>
          )}
          {partitioned.priorPlugs.length > 0 && partitioned.fresh.length > 0 && (
            <Card className="p-3 text-xs text-neutral-600">
              These rows reach back before {partitioned.priorPlugs.length === 1 ? "an opening balance" : `${partitioned.priorPlugs.length} opening balances`} recorded from a later statement (
              {partitioned.priorPlugs.map((p) => `${fmtMoney(p.impliedBalance, p.currency)} before ${fmtDate(p.firstRowDate ?? p.date)}`).join("; ")}). After the import each one is recomputed:
              removed when the statements join up, otherwise the difference, labelled so.
            </Card>
          )}
          {partitioned.fresh.length === 0 ? (
            <Card className="p-5 text-sm text-neutral-600">
              {partitioned.files.every((p) => p.outcome?.skip)
                ? "Nothing to import: every file in this pick is skipped (see above)."
                : extrasToCommit
                  ? "No new transactions in this pick, but it reports holdings, deposit terms or dividends; importing records those."
                  : "Nothing new in this file — every row is already in the ledger."}
            </Card>
          ) : (
            <CanonicalTable rows={partitioned.fresh} currency={currency} />
          )}
          {partitioned.crossFile.length > 0 && (
            <Card>
              <ul className="list-disc pl-5 text-sm text-amber-800 dark:text-amber-300">
                {partitioned.crossFile.map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            </Card>
          )}
          {partitioned.duplicates.length > 0 && (
            <div>
              <Button size="sm" variant="ghost" onClick={() => setShowDupes((s) => !s)}>
                {showDupes ? "Hide" : "Show"} {partitioned.duplicates.length} duplicates
              </Button>
              {showDupes && <CanonicalTable rows={partitioned.duplicates} currency={currency} />}
            </div>
          )}
          <div className="flex justify-between">
            <Button onClick={() => setStep("map")}>← Back to mapping</Button>
            <Button variant="primary" disabled={busy || partitioned.files.every((p) => p.outcome?.skip) || (partitioned.fresh.length === 0 && !extrasToCommit)} onClick={commit}>
              {busy ? "Importing…" : partitioned.fresh.length === 0 ? "Record what the files report" : `Import ${partitioned.fresh.length} rows`}
            </Button>
          </div>
        </div>
      )}

      <Dialog open={pwPrompt !== null} onClose={() => answerPassword(null)} title="PDF password" width="max-w-md">
        {pwPrompt && <PasswordForm key={pwPrompt.n} filename={pwPrompt.filename} reason={pwPrompt.reason} defaultSave={pwSave.current} onAnswer={answerPassword} />}
      </Dialog>

      {step === "done" && result && (
        <Card className="p-5">
          <div className="text-sm font-medium">
            Imported {result.inserted} transactions from {result.batches} file{result.batches === 1 ? "" : "s"}
            {result.checkpointed ? ", recorded a balance checkpoint" : ""}
            {result.holdingCheckpoints ? `, ${result.holdingCheckpoints} holding checkpoint${result.holdingCheckpoints === 1 ? "" : "s"}` : ""}
            {result.instrumentsCreated ? `, created ${result.instrumentsCreated} new instrument${result.instrumentsCreated === 1 ? "" : "s"}` : ""}
            {result.termsUpdated ? `, replaced the terms of ${result.termsUpdated} deposit${result.termsUpdated === 1 ? "" : "s"} with the bank's printed ones` : ""}
            {result.gaps ? `, recorded ${result.gaps} balance adjustment${result.gaps === 1 ? "" : "s"} where a statement's rows do not add up to the balance it prints (listed on To settle)` : ""}
            {result.mirrorsReplaced ? `, replaced ${result.mirrorsReplaced} created counterpart${result.mirrorsReplaced === 1 ? "" : "s"} with the statement's own rows` : ""}
            {result.mirrorsDropped ? `, removed ${result.mirrorsDropped} created counterpart${result.mirrorsDropped === 1 ? "" : "s"} the statement does not show (their other sides are unmatched again)` : ""}
            {result.incomeReported ? `, noted ${result.incomeReported} reported dividend / interest payment${result.incomeReported === 1 ? "" : "s"}` : ""}
            {result.incomeMatched ? `, matched ${result.incomeMatched} dividend / interest payment${result.incomeMatched === 1 ? "" : "s"} to bank credits` : ""}
            {result.openingRecorded ? ", recorded the opening balance the statement implies" : ""}.
          </div>
          <AutoPricesLine status={autoPrices.status} className="mt-2" />
          {result.superseded.length > 0 && (
            <div className="mt-2 text-xs text-neutral-600">Replaced the earlier import{result.superseded.length === 1 ? "" : "s"} of the same period: {result.superseded.join(", ")}.</div>
          )}
          {result.skipped.length > 0 && (
            <ul className="mt-2 space-y-0.5 text-xs text-amber-800 dark:text-amber-300">
              {result.skipped.map((s) => (
                <li key={s}>Skipped {s}.</li>
              ))}
            </ul>
          )}
          {result.auto.length > 0 && (
            <ul className="mt-2 list-disc pl-5 text-xs text-neutral-600 dark:text-neutral-400">
              {result.auto.map((l) => (
                <li key={l}>{l}</li>
              ))}
            </ul>
          )}
          {result.decisions.length > 0 && (
            <div className="mt-2 text-xs text-neutral-600 dark:text-neutral-400">
              <div className="font-medium">Saved setup</div>
              <ul className="mt-1 list-disc pl-5">
                {result.decisions.map((l) => (
                  <li key={l}>{l}</li>
                ))}
              </ul>
            </div>
          )}
          {result.deposits.length > 0 && (
            <div className="mt-2 text-xs text-neutral-600 dark:text-neutral-400">
              <div className="font-medium">Deposits brought up to date from this statement ({result.deposits.length}):</div>
              <ul className="mt-1 list-disc pl-5">
                {result.deposits.map((l) => (
                  <li key={l}>{l}</li>
                ))}
              </ul>
            </div>
          )}
          {result.settled.length > 0 && (
            <div className="mt-2 text-xs text-neutral-600 dark:text-neutral-400">
              <div className="font-medium">Redemptions paid straight to the bank, now paired with their credits ({result.settled.length}):</div>
              <ul className="mt-1 list-disc pl-5">
                {result.settled.map((l) => (
                  <li key={l}>{l}</li>
                ))}
              </ul>
            </div>
          )}
          {result.reconstructed.length > 0 && (
            <div className="mt-2 text-xs text-neutral-600 dark:text-neutral-400">
              <div className="font-medium">Holdings reconstructed from the broker's reports ({result.reconstructed.length}):</div>
              <ul className="mt-1 max-h-48 list-disc overflow-auto pl-5">
                {result.reconstructed.map((l) => (
                  <li key={l}>{l}</li>
                ))}
              </ul>
            </div>
          )}
          {result.openingChanges.length > 0 && (
            <ul className="mt-2 space-y-1 text-xs text-neutral-600">
              {result.openingChanges.map((c) => (
                <li key={c.date}>
                  {c.after.isZero()
                    ? `Opening balance of ${fmtMoney(c.before, c.currency)} on ${fmtDate(c.date)} set to zero: the earlier rows reach exactly ${fmtMoney(c.impliedBalance, c.currency)}, so the statements join up.`
                    : `Opening balance on ${fmtDate(c.date)} changed from ${fmtMoney(c.before, c.currency)} to ${fmtMoney(c.after, c.currency)}: the statement shows ${fmtMoney(c.impliedBalance, c.currency)} but the earlier rows reach ${fmtMoney(c.ledger, c.currency)}. Something between the two statements is still missing.`}
                </li>
              ))}
            </ul>
          )}
          <div className="mt-1 text-xs text-neutral-500">The raw files are archived with the backup set.</div>
          <div className="mt-4 flex gap-2">
            <Button variant="primary" onClick={() => navigate("/transactions")}>
              View transactions
            </Button>
            <Button onClick={reset}>Import more files</Button>
          </div>
        </Card>
      )}
    </>
  );
}

function Stat({ label, value, tone }: { label: string; value: number; tone: "green" | "neutral" | "amber" }) {
  const color = tone === "green" ? "text-emerald-700 dark:text-emerald-400" : tone === "amber" ? "text-amber-700 dark:text-amber-400" : "";
  return (
    <Card className="p-4">
      <div className="text-xs text-neutral-500">{label}</div>
      <div className={`num text-2xl font-semibold ${color}`}>{value.toLocaleString("en-IN")}</div>
    </Card>
  );
}

function CanonicalTable({ rows, currency, compact = false }: { rows: readonly HashedRow[]; currency: string; compact?: boolean }) {
  const shown = compact ? rows : rows.slice(0, 300);
  return (
    <Table className={compact ? "mt-3" : ""}>
      <thead>
        <tr>
          <Th>Date</Th>
          <Th>Type</Th>
          <Th>Narration</Th>
          <Th right>Amount</Th>
          <Th right>Balance</Th>
        </tr>
      </thead>
      <tbody>
        {shown.map(({ row }, i) => (
          <tr key={i}>
            <Td className="num whitespace-nowrap">{fmtDate(row.tradeDate)}</Td>
            <Td>
              <Badge>{txnTypeLabel(row.type)}</Badge>
            </Td>
            <Td className="max-w-lg truncate text-xs">{row.narration ?? row.instrumentRef?.name ?? ""}</Td>
            <Td right>{fmtMoney(row.amount, row.currency || currency)}</Td>
            <Td right className="text-neutral-500">{row.balance ? fmtMoney(row.balance, row.currency || currency) : "—"}</Td>
          </tr>
        ))}
        {!compact && rows.length > shown.length && (
          <tr>
            <Td colSpan={5} className="text-center text-xs text-neutral-500">
              … {rows.length - shown.length} more
            </Td>
          </tr>
        )}
      </tbody>
    </Table>
  );
}
