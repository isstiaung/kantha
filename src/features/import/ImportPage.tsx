import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate, useSearchParams } from "react-router";
import { useAskBeforeLeaving, useGuardWhileRunning } from "@/app/runGuard";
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
import { claimingTaxDocReader, isTaxDocPath, type PasswordAnswer } from "@/core/importers/folder";
import { BespokeReview, type BespokeFile } from "./BespokeReview";
import { instrumentsToCheckAfterImport } from "@/core/market";
import { acquireLedgerLock } from "@/core/ledgerLock";
import { perform, type ReplayResult } from "@/core/decisions";
import { asWritten, t, type StringKey } from "@/strings";
import type { TransactionsRowsState } from "@/features/transactions/TransactionsPage";
import { money, quantity, withDays } from "@/strings/format";
import { D } from "@/core/model/decimal";

/** What a replay after an import did, for the done card. */
function replayLines(r: ReplayResult): string[] {
  const out: string[] = [];
  if (r.applied > 0) out.push(t("imports.decisions.applied", { count: r.applied }));
  for (const o of r.outcomes) if (o.status === "failed") out.push(o.message ? t("imports.decisions.couldNotApplyWhy", { what: o.what, reason: o.message }) : t("imports.decisions.couldNotApply", { what: o.what }));
  if (r.blocked && r.blocked.files.length === 0) out.push(t("imports.decisions.unanswered", { what: r.blocked.what }));
  else if (r.blocked) out.push(t("imports.decisions.waiting", { count: r.waiting, files: r.blocked.files.map((f) => f.filename).join(", ") }));
  return out;
}
import { useAutoPrices } from "@/features/market/hooks";
import { onFilesDropped } from "@/platform";
import { claimedBy } from "./claimedBy";
import { FolderImport } from "./FolderImport";
import { txnTypeLabel } from "@/ui/labels";
import { AutoPricesLine } from "@/features/market/AutoPricesLine";

const SOURCE = "generic";
/** Below this, a bespoke parser's claim is ignored and the file goes to the column mapper. */
const BESPOKE_MIN_CONFIDENCE = 0.5;
// (XML: a filed return of an older year, which only a tax-document reader reads)
const EXTENSIONS = ["csv", "txt", "xls", "xlsx", "pdf", "json", "xml"];

type Step = "pick" | "map" | "preview" | "done";
const STEP_LABEL_KEYS: readonly StringKey[] = ["imports.steps.choose", "imports.steps.map", "imports.steps.preview", "imports.steps.done"];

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
      const dir = await pickFolder({ title: t("imports.choose.folderChooserTitle"), defaultPath: await statementsDir() });
      if (dir) setFolder([dir]);
    } catch (e) {
      setError(e);
    }
  }
  /** "Download template": the app's CSV template for the owner's own record, saved where the statements are. */
  const [templateSaved, setTemplateSaved] = useState<string | null>(null);
  async function downloadTemplate() {
    try {
      const path = await pickSavePath({ defaultName: "my-trades.csv", extensions: ["csv"], title: t("imports.choose.templateSaveTitle"), defaultDir: await statementsDir() });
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
    void onFilesDropped((paths) => {
      // files being read for a pick keep the page: a folder opened over them would be left half on screen when they are in
      if (busyNow.current) return setNotRead(true);
      setFromFolder(null);
      setFolder(paths);
    }).then((u) => (gone ? u() : (stop = u)));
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
  /** The readers the user turned down for "your own column layout instead". */
  const [setAside, setSetAside] = useState<string[]>([]);
  const [savePreset, setSavePreset] = useState(false);
  const [presetName, setPresetName] = useState("");
  const [partitioned, setPartitioned] = useState<Partitioned | null>(null);
  const [showDupes, setShowDupes] = useState(false);
  const [busy, setBusyShown] = useState(false);
  // the same as it is now, for a drop, which does not wait for the next render
  const busyNow = useRef(false);
  function setBusy(is: boolean) {
    busyNow.current = is;
    setBusyShown(is);
    if (is) setNotRead(false);
  }
  /** Files were dropped while others were being read: they were left alone, and the page says so. */
  const [notRead, setNotRead] = useState(false);
  useGuardWhileRunning(t("imports.guard.import"), busy);
  // files picked and read, columns named, nothing imported yet: all of it is lost by leaving the page
  useAskBeforeLeaving(t("imports.guard.unfinished"), !busy && (step === "map" || step === "preview"));
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<{ inserted: number; batches: number; checkpointed: boolean; holdingCheckpoints: number; instrumentsCreated: number; termsUpdated: number; gaps: number; mirrorsReplaced: number; openingRecorded: boolean; openingChanges: PlugChange[]; incomeReported: number; incomeMatched: number; superseded: string[]; skipped: string[]; mirrorsDropped: number; reconstructed: string[]; settled: string[]; deposits: string[]; decisions: string[]; auto: string[]; view: TransactionsRowsState } | null>(null);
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
        if (answer === null) return { path, filename, bytes, grid: empty, warnings: [], parseError: t("imports.problem.noPassword") };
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
        if (!p || !p.result) return { file, rows: [], errors: [{ rowIndex: -1, message: p?.error ?? file.parseError ?? t("imports.errors.notRead") }] };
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
      const owner = claimedBy(fileDetections[file.path], setAside, BESPOKE_MIN_CONFIDENCE);
      if (owner) return { file, rows: [], errors: [{ rowIndex: -1, message: t("imports.errors.otherReader", { reader: owner.label }) }] };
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
  }, [files, mapping, account, parser, parsedFiles, fileDetections, setAside]);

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
    // another file is another choice: into which account, and by which saved layout
    setAccountId("");
    setPresetId("");
    setNotRead(false);
    setFiles([]);
    setMapping(null);
    setBuiltin(null);
    lastPassword.current = undefined;
    setDetections([]);
    setFileDetections({});
    setParser(null);
    setParsedFiles([]);
    setSetAside([]);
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
      const paths = await pickFiles({ multiple: true, extensions: EXTENSIONS, title: t("imports.choose.chooserTitle") });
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
    // the plan's account, or none: never the one an earlier file was put in, nor its layout
    setAccountId(intoAccount ?? "");
    setPresetId("");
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

  // passwords typed for a pick that turned out to hold a tax document: the plan it is sent to tries them before asking again
  const typedPasswords = useRef<string[]>([]);
  /** Whether a tax-document reader claims any of the files (by what each prints, as in the folder import). */
  async function holdsTaxDocument(loaded: readonly LoadedFile[]): Promise<boolean> {
    for (const f of loaded) {
      if (!isTaxDocPath(f.filename)) continue;
      try {
        if (await claimingTaxDocReader({ filename: f.filename, bytes: f.bytes, ...(f.password !== undefined ? { password: f.password } : {}) })) return true;
      } catch {
        // a PDF left without its password: not known to be one of theirs
      }
    }
    return false;
  }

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
    // A tax document (the AIS, the TIS, an intimation, a filed return) is no account's statement: recognised as the folder
    // import recognises it, the pick goes to the plan, which keeps it with one click, with no account and no columns to map.
    if (await holdsTaxDocument(loadedFiles)) {
      typedPasswords.current = [...new Set(loadedFiles.flatMap((f) => (f.password !== undefined ? [f.password] : [])))];
      setFolder([...paths]);
      return;
    }
    let lead = loadedFiles.find((f) => !f.parseError);
    if (!lead) throw new Error(loadedFiles[0]?.parseError ?? t("imports.errors.noneRead"));
    setFiles(loadedFiles);
    setSetAside([]);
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
          error: other ? t("imports.errors.otherReaderNot", { other: other.parser.label, reader: p.label }) : t("imports.errors.notThisReader", { reader: p.label }),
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
    setSetAside([]);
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
        setSetAside([...new Set([detections[0]?.parser.id, parser?.id].filter((x) => x !== undefined))]);
        setParser(null);
        setParsedFiles([]);
        const recognised = matchBuiltinPreset(lead.grid, { accountType: account.type });
        setBuiltin(recognised);
        setMapping(recognised ? toColumnMapping(recognised, lead.grid, account.currency) : suggestMapping(lead.grid, { accountType: account.type, currency: account.currency }));
        setPresetName(recognised ? recognised.label : `${account.institution} ${lead.filename.split(".").pop()?.toUpperCase() ?? ""}`.trim());
        return;
      }
      const p = parserById(id);
      if (!p) throw new Error(t("imports.errors.readerNotFound"));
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
          if (c.duplicate) outcome = { skip: t("imports.detail.alreadyImportedAs", { file: c.duplicate.filename }) };
          else if (c.containing) outcome = { skip: t("imports.skip.alreadyCovers", { file: c.containing.filename, from: parsed.period.from, to: parsed.period.to }) };
          else if (c.partial.length > 0) outcome = { skip: t("imports.skip.overlapsPartly", { files: c.partial.map((b) => b.filename).join(", ") }) };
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
        for (const txn of await repo.allTransactions(db)) if (txn.sourceRowHash && loose.has(txn.sourceRowHash) && txn.importBatchId) storedFrom.set(txn.sourceRowHash, names.get(txn.importBatchId) ?? t("imports.preview.earlierImport"));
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
      const reader: Reader = parser ? { kind: "parser", id: parser.id, label: parser.label, parser } : { kind: "mapping", id: preset?.id ?? SOURCE, label: preset?.name ?? t("imports.reader.ownLayout"), mapping: mapping! };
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
        skipped: outcomes.flatMap((o) => (o.skipped && !o.nothingNew ? [t("imports.done.skipped", { file: o.filename, reason: o.skipped })] : [])),
        mirrorsDropped: results.reduce((n, x) => n + x.mirrorsDropped, 0),
        reconstructed: follow.reconstructed,
        settled: follow.settled,
        deposits: follow.deposits,
        decisions: replayLines(follow.replay),
        auto: follow.auto?.lines ?? [],
        // what "View transactions" opens: the rows these files brought; where they brought none (all of it was in already, or
        // the file has no transactions: holdings, a quiet month), the account's rows
        view: await (async (): Promise<TransactionsRowsState> => {
          const written = outcomes.flatMap((o) => (o.commit ? [{ batchId: o.commit.batchId, filename: o.filename }] : []));
          const withRows = new Set(await repo.importsWithRows(db, written.map((b) => b.batchId)));
          const brought = written.filter((b) => withRows.has(b.batchId));
          if (brought.length === 0) return { accountId: account.id };
          const label = brought.length === 1 ? t("transactions.labels.import", { file: asWritten(brought[0]!.filename), date: day }) : t("transactions.labels.imports", { count: brought.length, date: day });
          return { importBatchIds: brought.map((b) => b.batchId), label };
        })(),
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
      void qc.invalidateQueries();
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
        title={t("imports.page.title")}
        subtitle={t("imports.page.subtitle")}
        actions={step !== "pick" ? <Button onClick={reset} disabled={busy}>{t("imports.page.chooseAnother")}</Button> : undefined}
      />
      <ol className="mb-5 flex gap-2 text-xs">
        {STEP_LABEL_KEYS.map((key, i) => (
          <li key={key} className={`rounded-full px-2.5 py-1 ${i === stepIdx ? "bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900" : i < stepIdx ? "bg-neutral-200 dark:bg-neutral-800" : "text-neutral-400"}`}>
            {i + 1}. {t(key)}
          </li>
        ))}
      </ol>
      <ErrorText error={error} />
      {notRead && <div className="mb-3 text-xs text-amber-700 dark:text-amber-300">{t("imports.folder.notReadNow")}</div>}

      {step === "pick" && folder !== false && (
        <FolderImport
          paths={folder}
          knownPasswords={typedPasswords.current}
          onClose={() => {
            typedPasswords.current = [];
            setFolder(false);
          }}
          onOpenFile={openFromFolder}
        />
      )}

      {step === "pick" && folder === false && (
        <Card className="p-5">
          <div className="grid max-w-2xl grid-cols-2 gap-4">
            <Field label={t("imports.choose.intoAccount")}>
              <Select value={accountId} onChange={(e) => { setAccountId(e.target.value); setPresetId(""); }}>
                <option value="">{t("terms.format.none")}</option>
                {(accounts.data ?? []).map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.institution} · {a.name}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={t("imports.choose.layout")} hint={t("imports.choose.layoutHint")}>
              <Select value={presetId} onChange={(e) => setPresetId(e.target.value)} disabled={!accountId}>
                <option value="">{t("imports.choose.layoutAuto")}</option>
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
              {t("imports.choose.fromFolder", { file: fromFolder.split(/[\\/]/).pop() ?? fromFolder })}
            </div>
          )}
          <div className="mt-4 flex items-center gap-3">
            <Button variant="primary" disabled={!account || busy} onClick={chooseFile}>
              {t("imports.choose.chooseStatements")}
            </Button>
            <span className="text-xs text-neutral-500">{t("imports.choose.formats")}</span>
          </div>
          <div className="mt-4 flex items-center gap-3 border-t border-neutral-200 pt-4 dark:border-neutral-800">
            <Button disabled={busy} onClick={() => void chooseFolder()}>
              {t("imports.choose.importFolder")}
            </Button>
            <Button disabled={busy} onClick={() => setFolder(null)}>
              {t("imports.choose.importStatementsFolder")}
            </Button>
            <span className="text-xs text-neutral-500">{t("imports.choose.folderHint")}</span>
          </div>
          <div className="mt-2 text-xs text-neutral-500">{t("imports.taxDocs.plan.hint")}</div>
          <div className="mt-3 flex items-center gap-3">
            <Button disabled={busy} onClick={() => void downloadTemplate()}>
              {t("imports.choose.downloadTemplate")}
            </Button>
            <span className="text-xs text-neutral-500">
              {t("imports.choose.templateHint")}
            </span>
          </div>
          {templateSaved && <div className="mt-2 text-xs text-emerald-700 dark:text-emerald-300">{t("imports.choose.templateSaved", { path: templateSaved })}</div>}
          {(accounts.data?.length ?? 0) === 0 && <div className="mt-3 text-xs text-amber-700">{t("imports.choose.addAccountFirst")}</div>}
        </Card>
      )}

      {step === "map" && first && (mapping || parser) && account && applied && (
        <div className="flex flex-col gap-4">
          <div className="text-sm">
            <span className="font-medium">
              {files.length === 1 ? first.filename : t("imports.count.statements", { count: files.length })}
            </span>
            <span className="text-neutral-500"> → {account.institution} · {account.name}</span>
            {!parser && first.grid.sheetNames && first.grid.sheetNames.length > 1 && (
              <span className="ml-3 text-xs text-neutral-500">{t("imports.map.sheets", { names: first.grid.sheetNames.join(", ") })}</span>
            )}
            {!parser && files.length > 1 && <span className="ml-3 text-xs text-neutral-500">{t("imports.map.columnsFrom", { file: first.filename })}</span>}
            {parser && files.length > 1 && <span className="ml-3 text-xs text-neutral-500">{t("imports.map.readerForAll", { reader: parser.label })}</span>}
            {builtin && (
              <span className="ml-3 inline-flex items-center gap-2 text-xs">
                <Badge tone={builtin.confidence === "known" ? "green" : "amber"}>
                  {builtin.confidence === "guess" ? t("imports.map.readerGuessed", { reader: builtin.label }) : t("imports.map.readerFound", { reader: builtin.label })}
                </Badge>
                {builtin.notes && <span className="text-neutral-500">{builtin.notes}</span>}
              </span>
            )}
          </div>
          {files.some((f) => f.warnings.length > 0) && (
            <ul className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-950 dark:text-amber-300">
              {files.flatMap((f) => f.warnings.map((w, i) => <li key={`${f.path}-${i}`}>{files.length > 1 ? t("imports.note.file", { file: asWritten(f.filename), text: withDays(w) }) : withDays(w)}</li>))}
            </ul>
          )}
          {detections.length > 0 && (
            <Card className="p-4">
              <Field label={t("imports.map.readerLabel")} hint={t("imports.map.readerHint")}>
                <Select value={parser?.id ?? "generic"} onChange={(e) => void switchParser(e.target.value)} disabled={busy}>
                  {detections.map((d) => (
                    <option key={d.parser.id} value={d.parser.id}>
                      {d.confidence >= 0.8 ? t("imports.reader.fitsWell", { reader: d.parser.label }) : t("imports.reader.mayFit", { reader: d.parser.label })}
                    </option>
                  ))}
                  {parser && !detections.some((d) => d.parser.id === parser.id) && <option value={parser.id}>{parser.label}</option>}
                  <option value="generic">{t("imports.map.ownLayoutInstead")}</option>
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
                      {t("imports.count.rows", { count: f.rows.length })}
                      {f.errors.length ? ` · ${t("imports.count.notRead", { count: f.errors.length })}` : ""}
                    </span>
                  </li>
                ))}
              </ul>
            )}
            <div className="flex flex-wrap items-center gap-3 text-sm">
              <Badge tone={totalRows ? "green" : "red"}>{t("imports.count.rowsRead", { count: totalRows })}</Badge>
              <Badge tone={allErrors.length ? "amber" : "neutral"}>{t("imports.count.notRead", { count: allErrors.length })}</Badge>
              {checkpoint && (
                <span className="text-xs text-neutral-500">
                  {t("imports.map.statementBalance", { amount: money(checkpoint.balance, currency), date: checkpoint.date })}
                </span>
              )}
              {continuity && (
                <Badge tone={continuity.breaks.length ? "red" : "green"}>
                  {continuity.breaks.length ? t("imports.map.runningBreaks", { count: continuity.breaks.length }) : t("imports.map.runningAgrees", { count: continuity.checked })}
                </Badge>
              )}
              {chain && (
                <Badge tone={chain.breaks.length ? "red" : "green"}>
                  {chain.breaks.length
                    ? t("imports.map.statementsBreak", { count: chain.breaks.length })
                    : t("imports.map.statementsFollow", { count: chain.links.length, from: chain.links[0]!.from, to: chain.links[chain.links.length - 1]!.to })}
                </Badge>
              )}
            </div>
            {applied?.some((f) => f.ownPreset) && (
              <div className="mt-2 text-xs text-neutral-500">
                {t("imports.map.otherLayouts", {
                  list: applied
                    .filter((f) => f.ownPreset)
                    .map((f) => t("imports.reader.fileWithReader", { file: f.file.filename, reader: f.ownPreset ?? "" }))
                    .join("; "),
                })}
              </div>
            )}
            {chain && chain.breaks.length > 0 && (
              <div className="mt-2 rounded-md bg-red-50 p-2 text-xs dark:bg-red-950">
                <div className="mb-1 text-red-800 dark:text-red-300">
                  {t("imports.map.breakExplained")}
                </div>
                <ul className="space-y-0.5">
                  {chain.breaks.slice(0, 12).map((b) => (
                    <li key={`${b.before.name}|${b.after.name}`}>
                      <span className="font-medium">{b.before.name}</span> {t("imports.map.breakLine.closes", { amount: money(b.before.closing, currency), date: b.before.to })} <span className="font-medium">{b.after.name}</span>{" "}
                      {b.overlap
                        ? t("imports.map.breakLine.opensOverlap", { amount: money(b.after.opening, currency), date: b.after.from, difference: money(b.delta, currency) })
                        : t("imports.map.breakLine.opens", { amount: money(b.after.opening, currency), date: b.after.from, difference: money(b.delta, currency) })}
                    </li>
                  ))}
                  {chain.breaks.length > 12 && <li className="text-neutral-500">{t("imports.count.more", { count: chain.breaks.length - 12 })}</li>}
                </ul>
                <div className="mt-2">
                  {chain.breaks.some((b) => b.overlap) ? (
                    <div className="text-neutral-600">
                      {t("imports.map.overlapExplained")}
                    </div>
                  ) : (
                    <div className="text-neutral-600">
                      {t("imports.map.openingExplained")}
                    </div>
                  )}
                </div>
              </div>
            )}
            {continuity && continuity.breaks.length > 0 && (
              <div className="mt-2 rounded-md bg-red-50 p-2 text-xs dark:bg-red-950">
                <div className="mb-1 text-red-800 dark:text-red-300">
                  {t("imports.map.runningExplained")}
                </div>
                <Table>
                  <thead>
                    <tr>
                      <Th>{t("imports.th.row")}</Th>
                      <Th>{t("terms.date")}</Th>
                      <Th>{t("terms.narration")}</Th>
                      <Th right>{t("imports.map.thStatement")}</Th>
                      <Th right>{t("imports.map.thRowsRead")}</Th>
                      <Th right>{t("imports.map.thDifference")}</Th>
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
                        <Td colSpan={6} className="text-center text-neutral-500">{t("imports.count.more", { count: continuity.breaks.length - 12 })}</Td>
                      </tr>
                    )}
                  </tbody>
                </Table>
              </div>
            )}
            {allErrors.length > 0 && (
              <ul className="mt-2 max-h-32 overflow-auto text-xs text-amber-800 dark:text-amber-300">
                {allErrors.slice(0, 20).map((e, i) => {
                  const text = e.rowIndex >= 0 ? t("imports.note.row", { row: e.rowIndex + 1, text: withDays(e.message) }) : withDays(e.message);
                  return <li key={i}>{files.length > 1 ? t("imports.note.file", { file: e.file, text }) : text}</li>;
                })}
              </ul>
            )}
            {totalRows > 0 && <CanonicalTable rows={(applied.find((f) => f.rows.length)?.rows ?? []).slice(0, 8).map((row) => ({ row, hash: "" }))} currency={currency} compact />}
          </Card>
          <div className="flex items-center justify-between">
            <div className="flex items-center gap-3">
              {!parser && (
                <>
                  <Checkbox label={preset ? t("imports.map.updateLayout") : t("imports.map.saveLayout")} checked={savePreset} onChange={(e) => setSavePreset(e.target.checked)} />
                  {savePreset && <Input aria-label={t("imports.map.layoutName")} value={presetName} onChange={(e) => setPresetName(e.target.value)} className="w-64" placeholder={t("imports.map.layoutName")} />}
                  {presetNameMissing && <span className="text-xs text-red-700 dark:text-red-400">{t("imports.map.layoutNameMissing")}</span>}
                </>
              )}
              {parser && !detections.some((d) => d.parser.id === parser.id) && <span className="text-xs text-neutral-500">{t("imports.map.readerChosenByYou")}</span>}
            </div>
            <Button variant="primary" disabled={busy || (totalRows === 0 && !extrasToCommit) || presetNameMissing} onClick={toPreview}>
              {t("imports.map.preview")}
            </Button>
          </div>
        </div>
      )}

      {step === "preview" && partitioned && (mapping || parser) && (
        <div className="flex flex-col gap-4">
          <div className="grid grid-cols-3 gap-3">
            <Stat label={t("imports.preview.newRows")} value={partitioned.fresh.length} tone="green" />
            <Stat label={t("imports.preview.alreadyImported")} value={partitioned.duplicates.length} tone="neutral" />
            <Stat label={t("imports.preview.couldNotRead")} value={allErrors.length} tone={allErrors.length ? "amber" : "neutral"} />
          </div>
          {(partitioned.files.length > 1 || partitioned.files.some((p) => p.outcome)) && (
            <Card className="p-3">
              <ul className="grid grid-cols-2 gap-x-6 gap-y-0.5 text-xs">
                {partitioned.files.map((p) => (
                  <li key={p.file.path} className="flex justify-between gap-3">
                    <span className="truncate">
                      {p.file.filename}
                      {p.outcome?.skip ? <span className="ml-2 text-amber-800 dark:text-amber-300">{t("imports.preview.skipped", { reason: p.outcome.skip })}</span> : ""}
                      {p.outcome?.replaces ? <span className="ml-2 text-neutral-500">{t("imports.preview.replaces", { files: p.outcome.replaces.join(", ") })}</span> : ""}
                    </span>
                    <span className="num whitespace-nowrap text-neutral-500">
                      {t("imports.preview.newAndAlready", { fresh: p.fresh.length, already: p.duplicates.length })}
                    </span>
                  </li>
                ))}
              </ul>
            </Card>
          )}
          {partitioned.checkpoint && partitioned.fresh.length > 0 && (
            <div className="text-xs text-neutral-500">
              {t("imports.map.statementBalance", { amount: money(partitioned.checkpoint.balance, currency), date: partitioned.checkpoint.date })}
            </div>
          )}
          {partitioned.opening && partitioned.fresh.length > 0 && (
            <Card className="p-3 text-xs">
              <span className="text-neutral-500">
                {t("imports.preview.openingShown", { amount: money(partitioned.opening.balance, currency), date: partitioned.opening.firstRowDate })}{" "}
                {partitioned.opening.alreadyOnLedger ? t("imports.preview.openingDifference") : t("imports.preview.openingRecorded", { date: partitioned.opening.date })}{" "}
                {t("imports.preview.adjustmentNote")}
              </span>
            </Card>
          )}
          {partitioned.priorPlugs.length > 0 && partitioned.fresh.length > 0 && (
            <Card className="p-3 text-xs text-neutral-600">
              {t("imports.preview.reachBack", {
                count: partitioned.priorPlugs.length,
                list: partitioned.priorPlugs.map((p) => t("imports.preview.balanceBefore", { amount: money(p.impliedBalance, p.currency), date: p.firstRowDate ?? p.date })).join("; "),
              })}
            </Card>
          )}
          {partitioned.fresh.length === 0 ? (
            <Card className="p-5 text-sm text-neutral-600">
              {partitioned.files.every((p) => p.outcome?.skip)
                ? t("imports.preview.allSkipped")
                : extrasToCommit
                  ? t("imports.preview.onlyExtras")
                  : t("imports.preview.allImported")}
            </Card>
          ) : (
            <CanonicalTable rows={partitioned.fresh} currency={currency} />
          )}
          {partitioned.crossFile.length > 0 && (
            <Card>
              <ul className="list-disc pl-5 text-sm text-amber-800 dark:text-amber-300">
                {partitioned.crossFile.map((w, i) => (
                  <li key={i}>{withDays(w)}</li>
                ))}
              </ul>
            </Card>
          )}
          {partitioned.duplicates.length > 0 && (
            <div>
              <Button size="sm" variant="ghost" onClick={() => setShowDupes((s) => !s)}>
                {showDupes ? t("imports.preview.hideAlready", { count: partitioned.duplicates.length }) : t("imports.preview.showAlready", { count: partitioned.duplicates.length })}
              </Button>
              {showDupes && <CanonicalTable rows={partitioned.duplicates} currency={currency} />}
            </div>
          )}
          <div className="flex justify-between">
            <Button onClick={() => setStep("map")}>← {t("terms.actions.back")}</Button>
            <Button variant="primary" disabled={busy || partitioned.files.every((p) => p.outcome?.skip) || (partitioned.fresh.length === 0 && !extrasToCommit)} onClick={commit}>
              {busy ? t("imports.preview.importing") : partitioned.fresh.length === 0 ? t("imports.preview.recordReported") : t("imports.preview.importRows", { count: partitioned.fresh.length })}
            </Button>
          </div>
        </div>
      )}

      <Dialog open={pwPrompt !== null} onClose={() => answerPassword(null)} title={t("imports.password.title")} width="max-w-md">
        {pwPrompt && <PasswordForm key={pwPrompt.n} filename={pwPrompt.filename} reason={pwPrompt.reason} defaultSave={pwSave.current} onAnswer={answerPassword} />}
      </Dialog>

      {step === "done" && result && (
        <Card className="p-5">
          <div className="text-sm font-medium">
            {[
              t("imports.done.imported", { count: result.inserted, statements: t("imports.count.statements", { count: result.batches }) }),
              ...(result.checkpointed ? [t("imports.done.statementBalance")] : []),
              ...(result.holdingCheckpoints ? [t("imports.done.holdings", { count: result.holdingCheckpoints })] : []),
              ...(result.instrumentsCreated ? [t("imports.done.instruments", { count: result.instrumentsCreated })] : []),
              ...(result.termsUpdated ? [t("imports.done.terms", { count: result.termsUpdated })] : []),
              ...(result.gaps ? [t("imports.follow.adjustments", { count: result.gaps })] : []),
              ...(result.mirrorsReplaced ? [t("imports.done.otherSidesReplaced", { count: result.mirrorsReplaced })] : []),
              ...(result.mirrorsDropped ? [t("imports.done.otherSidesRemoved", { count: result.mirrorsDropped })] : []),
              ...(result.incomeReported ? [t("imports.done.incomeReported", { count: result.incomeReported })] : []),
              ...(result.incomeMatched ? [t("imports.follow.incomeLinked", { count: result.incomeMatched })] : []),
              ...(result.openingRecorded ? [t("imports.done.openingRecorded")] : []),
            ].join(" ")}
          </div>
          <AutoPricesLine status={autoPrices.status} className="mt-2" />
          {result.superseded.length > 0 && (
            <div className="mt-2 text-xs text-neutral-600">{t("imports.done.replacedEarlier", { count: result.superseded.length, files: result.superseded.join(", ") })}</div>
          )}
          {result.skipped.length > 0 && (
            <ul className="mt-2 space-y-0.5 text-xs text-amber-800 dark:text-amber-300">
              {result.skipped.map((s) => (
                <li key={s}>{s}</li>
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
              <div className="font-medium">{t("imports.done.decisions")}</div>
              <ul className="mt-1 list-disc pl-5">
                {result.decisions.map((l) => (
                  <li key={l}>{l}</li>
                ))}
              </ul>
            </div>
          )}
          {result.deposits.length > 0 && (
            <div className="mt-2 text-xs text-neutral-600 dark:text-neutral-400">
              <div className="font-medium">{t("imports.done.deposits", { count: result.deposits.length })}</div>
              <ul className="mt-1 list-disc pl-5">
                {result.deposits.map((l) => (
                  <li key={l}>{l}</li>
                ))}
              </ul>
            </div>
          )}
          {result.settled.length > 0 && (
            <div className="mt-2 text-xs text-neutral-600 dark:text-neutral-400">
              <div className="font-medium">{t("imports.done.redemptions", { count: result.settled.length })}</div>
              <ul className="mt-1 list-disc pl-5">
                {result.settled.map((l) => (
                  <li key={l}>{l}</li>
                ))}
              </ul>
            </div>
          )}
          {result.reconstructed.length > 0 && (
            <div className="mt-2 text-xs text-neutral-600 dark:text-neutral-400">
              <div className="font-medium">{t("imports.done.holdingsRebuilt", { count: result.reconstructed.length })}</div>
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
                    ? t("imports.done.openingZero", { before: money(c.before, c.currency), date: c.date, shown: money(c.impliedBalance, c.currency) })
                    : t("imports.done.openingChanged", { date: c.date, before: money(c.before, c.currency), after: money(c.after, c.currency), shown: money(c.impliedBalance, c.currency), reached: money(c.ledger, c.currency) })}
                </li>
              ))}
            </ul>
          )}
          <div className="mt-1 text-xs text-neutral-500">{t("imports.done.copiesKept")}</div>
          <div className="mt-4 flex gap-2">
            <Button variant="primary" onClick={() => void navigate("/transactions", { state: result.view })}>
              {t("imports.done.viewTransactions")}
            </Button>
            <Button onClick={reset}>{t("imports.done.importMore")}</Button>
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
      <div className={`num text-2xl font-semibold ${color}`}>{quantity(D(value))}</div>
    </Card>
  );
}

function CanonicalTable({ rows, currency, compact = false }: { rows: readonly HashedRow[]; currency: string; compact?: boolean }) {
  const shown = compact ? rows : rows.slice(0, 300);
  return (
    <Table className={compact ? "mt-3" : ""}>
      <thead>
        <tr>
          <Th>{t("terms.date")}</Th>
          <Th>{t("imports.th.type")}</Th>
          <Th>{t("terms.narration")}</Th>
          <Th right>{t("terms.amount")}</Th>
          <Th right>{t("terms.balance")}</Th>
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
            <Td right className="text-neutral-500">{fmtMoney(row.balance, row.currency || currency)}</Td>
          </tr>
        ))}
        {!compact && rows.length > shown.length && (
          <tr>
            <Td colSpan={5} className="text-center text-xs text-neutral-500">
              {t("imports.count.more", { count: rows.length - shown.length })}
            </Td>
          </tr>
        )}
      </tbody>
    </Table>
  );
}
