import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router";
import type { Account, ImportPreset } from "@/core/db/schema";
import {
  applyMapping,
  checkpointFromRows,
  detectAll,
  hashRows,
  instrumentIdLookup,
  loadGrid,
  openingBalanceFromRows,
  parserById,
  partitionByHash,
  PdfPasswordError,
  resolveInstruments,
  suggestMapping,
  type BespokeParser,
  type CanonicalRow,
  type ColumnMapping,
  type Detection,
  type Grid,
  type HashedRow,
  type InstrumentRef,
  type LoadGridOptions,
  type MappingError,
} from "@/core/importers";
import { commitImport, sha256HexBytes, type CommitImportResult } from "@/core/importers/commit";
import { matchBuiltinPreset, toColumnMapping, type BuiltinPreset } from "@/core/importers/presets";
import { isFixedIncomeKind, rebuildAccrualPrices } from "@/core/fixedincome";
import * as repo from "@/core/repo";
import { ZERO } from "@/core/model/decimal";
import { useDb } from "@/app/DbProvider";
import { useAccounts, useImportPresets, useInstruments } from "@/app/queries";
import { ensureImportsDir, pickFiles, readBytes, writeBytes } from "@/platform";
import { Badge, Button, Card, Checkbox, Dialog, ErrorText, Field, Input, PageHeader, Select, Table, Td, Th } from "@/ui/primitives";
import { fmtDate, fmtMoney } from "@/ui/format";
import { GridPreview, MappingEditor } from "./MappingEditor";
import { BespokeReview, type BespokeFile } from "./BespokeReview";

const SOURCE = "generic";
/** Below this, a bespoke parser's claim is ignored and the file goes to the column mapper. */
const BESPOKE_MIN_CONFIDENCE = 0.5;
const EXTENSIONS = ["csv", "txt", "xls", "xlsx", "pdf"];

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
}

interface PasswordPrompt {
  filename: string;
  reason: "needed" | "incorrect";
  resolve: (password: string | null) => void;
}

interface FileResult {
  file: LoadedFile;
  rows: import("@/core/importers").CanonicalRow[];
  errors: MappingError[];
}

interface FilePartition {
  file: LoadedFile;
  fresh: HashedRow[];
  duplicates: HashedRow[];
  checkpoint: { date: string; balance: import("@/core/model/decimal").Dec } | null;
}

interface Partitioned {
  files: FilePartition[];
  fresh: HashedRow[];
  duplicates: HashedRow[];
  /** Latest closing balance across all files. */
  checkpoint: FilePartition["checkpoint"];
  /** Balance before the earliest row, when the account has nothing on the ledger up to that date. */
  opening: { date: string; balance: import("@/core/model/decimal").Dec; firstRowDate: string; alreadyOnLedger: boolean } | null;
}

export function ImportPage() {
  const { db } = useDb();
  const qc = useQueryClient();
  const navigate = useNavigate();
  const accounts = useAccounts();
  const presets = useImportPresets();
  const instruments = useInstruments();

  const [step, setStep] = useState<Step>("pick");
  const [accountId, setAccountId] = useState("");
  const [presetId, setPresetId] = useState("");
  const [files, setFiles] = useState<LoadedFile[]>([]);
  const [mapping, setMapping] = useState<ColumnMapping | null>(null);
  /** Built-in layout recognised from the headers (shown as provenance; a saved preset still wins). */
  const [builtin, setBuiltin] = useState<BuiltinPreset | null>(null);
  /** Bespoke parser path: every parser's opinion of the lead file, the one in use, and what it read per file. */
  const [detections, setDetections] = useState<Detection[]>([]);
  const [parser, setParser] = useState<BespokeParser | null>(null);
  const [parsedFiles, setParsedFiles] = useState<BespokeFile[]>([]);
  const [savePreset, setSavePreset] = useState(false);
  const [presetName, setPresetName] = useState("");
  const [partitioned, setPartitioned] = useState<Partitioned | null>(null);
  const [showDupes, setShowDupes] = useState(false);
  const [recordOpening, setRecordOpening] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [result, setResult] = useState<{ inserted: number; batches: number; checkpointed: boolean; holdingCheckpoints: number; instrumentsCreated: number } | null>(null);
  const [pwPrompt, setPwPrompt] = useState<PasswordPrompt | null>(null);
  const [pwValue, setPwValue] = useState("");
  // Last password that opened a file in this pick: card statements share one password across months. Cleared after each pick.
  const lastPassword = useRef<string | undefined>(undefined);
  // Re-entrancy guard for commit: React's `disabled` only applies after a re-render.
  const committing = useRef(false);

  function askPassword(filename: string, reason: PasswordPrompt["reason"]): Promise<string | null> {
    return new Promise((resolve) => {
      setPwValue("");
      setPwPrompt({ filename, reason, resolve });
    });
  }

  /** Hand the answer to the waiting loader. The prompt stays open on a retry; `loadOne` clears it when the file resolves. */
  function answerPassword(password: string | null) {
    pwPrompt?.resolve(password);
    if (password === null) setPwPrompt(null);
  }

  /** Parse one file, prompting for a PDF password as needed. Never throws for a bad file: the error rides on the LoadedFile. */
  async function loadOne(path: string, opts: LoadGridOptions): Promise<LoadedFile> {
    const bytes = await readBytes(path);
    const filename = path.split("/").pop() ?? path;
    const empty: Grid = { headers: [], rows: [], headerRow: 0 };
    let password = opts.password ?? lastPassword.current;
    let triedRemembered = false;
    for (;;) {
      try {
        const loaded = await loadGrid(bytes, filename, { ...opts, ...(password !== undefined ? { password } : {}) });
        if (password !== undefined) lastPassword.current = password;
        setPwPrompt(null);
        return { path, filename, bytes, grid: loaded.grid, kind: loaded.kind, warnings: loaded.warnings, ...(password !== undefined ? { password } : {}) };
      } catch (e) {
        if (!(e instanceof PdfPasswordError)) {
          setPwPrompt(null);
          return { path, filename, bytes, grid: empty, warnings: [], parseError: e instanceof Error ? e.message : String(e) };
        }
        // A remembered password that fails is not the user's mistake; ask without the "wrong password" wording.
        const usedRemembered = !triedRemembered && opts.password === undefined && password !== undefined && password === lastPassword.current;
        const reason: PasswordPrompt["reason"] = usedRemembered ? "needed" : e.reason;
        triedRemembered = true;
        const answer = await askPassword(filename, reason);
        if (answer === null) return { path, filename, bytes, grid: empty, warnings: [], parseError: "Skipped: no password given" };
        password = answer;
      }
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

  /** Same mapping applied to every file; a file whose layout differs surfaces as errors on that file. */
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
    return files.map((file) => {
      if (file.parseError) return { file, rows: [], errors: [{ rowIndex: -1, message: file.parseError }] };
      try {
        const r = applyMapping(file.grid, mapping, { accountType: account.type });
        return { file, rows: r.rows, errors: r.errors };
      } catch (e) {
        return { file, rows: [], errors: [{ rowIndex: -1, message: e instanceof Error ? e.message : String(e) }] };
      }
    });
  }, [files, mapping, account, parser, parsedFiles]);

  const totalRows = applied?.reduce((n, f) => n + f.rows.length, 0) ?? 0;
  const presetNameMissing = !parser && savePreset && presetName.trim() === "";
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
      const lead = loadedFiles.find((f) => !f.parseError);
      if (!lead) throw new Error(loadedFiles[0]?.parseError ?? "Could not read the selected files");
      setFiles(loadedFiles);
      // A saved preset means the user already decided this is a flat table; otherwise ask the bespoke parsers first.
      if (!presetMapping) {
        const dets = await detectAll({ filename: lead.filename, bytes: lead.bytes, grid: lead.grid, ...(lead.password !== undefined ? { password: lead.password } : {}) });
        setDetections(dets);
        const best = dets[0];
        if (best && best.confidence >= BESPOKE_MIN_CONFIDENCE) {
          await parseWith(best.parser, loadedFiles, account);
          setStep("map");
          return;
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
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }

  /** Run one bespoke parser over every file; per-file failures are reported, not thrown. */
  async function parseWith(p: BespokeParser, loaded: LoadedFile[], acct: Account) {
    const out: BespokeFile[] = [];
    for (const f of loaded) {
      if (f.parseError) {
        out.push({ filename: f.filename, path: f.path, result: null, error: f.parseError });
        continue;
      }
      try {
        const result = await p.parse(
          { filename: f.filename, bytes: f.bytes, grid: f.grid, ...(f.password !== undefined ? { password: f.password } : {}) },
          { accountCurrency: acct.currency },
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
          const loaded = await loadGrid(f.bytes, f.filename, { headerRow, sheet: mapping.sheet, ...(f.password !== undefined ? { password: f.password } : {}) });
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
      const perFile: { f: FileResult; hashes: string[] }[] = [];
      for (const f of applied) perFile.push({ f, hashes: await hashRows(parser?.id ?? SOURCE, account.id, f.rows) });
      const existing = new Set(await repo.existingHashes(db, perFile.flatMap((p) => p.hashes)));
      const parts: FilePartition[] = [];
      for (const { f, hashes } of perFile) {
        // rows accepted from earlier files count as existing for later ones (overlapping date ranges)
        const part = partitionByHash(f.rows, hashes, existing);
        for (const h of part.fresh) existing.add(h.hash);
        parts.push({ file: f.file, fresh: part.fresh, duplicates: part.duplicates, checkpoint: fileCheckpoint(f) });
      }
      let best: FilePartition["checkpoint"] = null;
      for (const p of parts) if (p.checkpoint && (!best || p.checkpoint.date > best.date)) best = p.checkpoint;
      // Opening balance implied by the statement's first row; only offered when the ledger is empty up to that date.
      let opening: Partitioned["opening"] = null;
      let earliest: ReturnType<typeof openingBalanceFromRows> = null;
      for (const f of applied) {
        const o = openingBalanceFromRows(f.rows);
        if (o && (!earliest || o.firstRowDate < earliest.firstRowDate)) earliest = o;
      }
      if (earliest) {
        const prior = await repo.listTransactions(db, { accountId: account.id, to: earliest.firstRowDate }, { limit: 1, offset: 0 });
        opening = { ...earliest, alreadyOnLedger: prior.total > 0 };
        setRecordOpening(prior.total === 0 && !earliest.balance.isZero());
      }
      setPartitioned({ files: parts, fresh: parts.flatMap((p) => p.fresh), duplicates: parts.flatMap((p) => p.duplicates), checkpoint: best, opening });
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
    try {
      const dir = await ensureImportsDir();
      const day = new Date().toISOString().slice(0, 10);
      const results: CommitImportResult[] = [];

      // Bespoke path: resolve every referenced instrument once (creating the unknown ones), then link rows and holdings to them.
      let instrumentIdFor: ((ref: InstrumentRef) => string | null) | undefined;
      let instrumentsCreated = 0;
      if (parser) {
        const refs = parsedFiles.flatMap((p) => p.result?.instrumentsSeen ?? []);
        const hints = new Map<string, { segment?: string; exchange?: string }>();
        for (const p of parsedFiles) {
          for (const r of p.result?.rows ?? []) {
            if (!r.instrumentRef) continue;
            const key = `${r.instrumentRef.isin ?? ""}|${r.instrumentRef.symbol ?? ""}|${r.instrumentRef.name ?? ""}`;
            if (hints.has(key)) continue;
            const segment = typeof r.raw.segment === "string" ? r.raw.segment : undefined;
            const exchange = typeof r.raw.exchange === "string" ? r.raw.exchange : undefined;
            if (segment || exchange) hints.set(key, { ...(segment ? { segment } : {}), ...(exchange ? { exchange } : {}) });
          }
        }
        const before = new Set((instruments.data ?? []).map((i) => i.id));
        const resolved = await resolveInstruments(db, refs, parser.id, {
          hintFor: (ref) => hints.get(`${ref.isin ?? ""}|${ref.symbol ?? ""}|${ref.name ?? ""}`) ?? {},
        });
        for (const inst of resolved.values()) {
          if (before.has(inst.id)) continue;
          instrumentsCreated += 1;
          // An FD/bond created from a holdings export needs its accrual price series before it can be valued.
          if (isFixedIncomeKind(inst.kind)) await rebuildAccrualPrices(db, inst);
        }
        instrumentIdFor = instrumentIdLookup(resolved);
      }
      // the checkpoint rides with whichever file holds the latest closing balance
      const cpOwner = partitioned.files.find((p) => p.checkpoint && partitioned.checkpoint && p.checkpoint.date === partitioned.checkpoint.date);
      // Files with nothing new are not committed, so if the owner is all duplicates the checkpoint rides with the first file that is.
      const cpCarrier = cpOwner && cpOwner.fresh.length > 0 ? cpOwner : partitioned.files.find((p) => p.fresh.length > 0);
      // The opening balance rides with the first committed file, hashed under its own source so a re-import skips it.
      let openingRows: HashedRow[] = [];
      if (recordOpening && partitioned.opening && !partitioned.opening.alreadyOnLedger) {
        const o = partitioned.opening;
        const row: CanonicalRow = {
          tradeDate: o.date,
          type: "OPENING_BALANCE",
          amount: o.balance,
          fees: ZERO,
          taxes: ZERO,
          currency,
          narration: `Opening balance before statement starting ${o.firstRowDate}`,
          rowIndex: -1,
          raw: {},
        };
        const [hash] = await hashRows(`${parser?.id ?? SOURCE}:opening`, account.id, [row]);
        if (hash && (await repo.existingHashes(db, [hash])).size === 0) openingRows = [{ row, hash }];
      }
      let first = true;
      for (const part of partitioned.files) {
        if (part.fresh.length === 0) continue;
        const sha = await sha256HexBytes(part.file.bytes);
        const storedPath = `${dir}/${day}/${sha.slice(0, 12)}-${part.file.filename}`;
        await writeBytes(storedPath, part.file.bytes);
        const parsed = parser ? parsedFiles.find((p) => p.path === part.file.path)?.result : undefined;
        const holdingCheckpoints = (parsed?.checkpoints ?? [])
          .filter((c) => c.kind === "holding")
          .map((c) => ({
            date: c.date,
            instrumentId: c.instrumentRef && instrumentIdFor ? instrumentIdFor(c.instrumentRef) : null,
            quantity: c.quantity ?? null,
            value: c.value ?? null,
            currency: c.currency,
          }));
        first = false;
        results.push(
          await commitImport(db, {
            source: parser?.id ?? SOURCE,
            accountId: account.id,
            currency,
            filename: part.file.filename,
            sha256: sha,
            storedPath,
            params: parser
              ? { parser: parser.id, files: partitioned.files.length }
              : { mapping: mapping as unknown as Record<string, unknown>, files: partitioned.files.length },
            fresh: first ? [...openingRows, ...part.fresh] : part.fresh,
            checkpoint: part === cpCarrier ? partitioned.checkpoint : null,
            holdingCheckpoints,
            instrumentIdFor,
          }),
        );
      }
      const r = {
        inserted: results.reduce((n, x) => n + x.inserted, 0),
        batches: results.length,
        checkpointed: results.some((x) => x.checkpointed),
        holdingCheckpoints: results.reduce((n, x) => n + x.holdingCheckpoints, 0),
        instrumentsCreated,
      };
      if (!parser && mapping && savePreset && presetName.trim()) {
        await repo.saveImportPreset(db, {
          id: preset?.id,
          name: presetName.trim(),
          accountId: account.id,
          mapping: mapping as unknown as Record<string, unknown>,
        });
      }
      await qc.invalidateQueries();
      setResult(r);
      setStep("done");
    } catch (e) {
      setError(e);
    } finally {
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
        actions={step !== "pick" ? <Button onClick={reset}>Start over</Button> : undefined}
      />
      <ol className="mb-5 flex gap-2 text-xs">
        {["Pick file", "Map columns", "Preview", "Done"].map((label, i) => (
          <li key={label} className={`rounded-full px-2.5 py-1 ${i === stepIdx ? "bg-neutral-900 text-white dark:bg-neutral-100 dark:text-neutral-900" : i < stepIdx ? "bg-neutral-200 dark:bg-neutral-800" : "text-neutral-400"}`}>
            {i + 1}. {label}
          </li>
        ))}
      </ol>
      <ErrorText error={error} />

      {step === "pick" && (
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
          <div className="mt-4 flex items-center gap-3">
            <Button variant="primary" disabled={!account || busy} onClick={chooseFile}>
              Choose file…
            </Button>
            <span className="text-xs text-neutral-500">CSV, XLS, XLSX or PDF. Statement PDFs are read as tables; a protected PDF asks for its password, which is never stored.</span>
          </div>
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
              <Field label="Recognised as" hint="Switch parsers, or fall back to mapping the columns by hand">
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
            </div>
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
              {parser && !detections.some((d) => d.parser.id === parser.id) && <span className="text-xs text-neutral-500">Parser chosen by hand.</span>}
            </div>
            <Button variant="primary" disabled={busy || totalRows === 0 || presetNameMissing} onClick={toPreview}>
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
          {partitioned.files.length > 1 && (
            <Card className="p-3">
              <ul className="grid grid-cols-2 gap-x-6 gap-y-0.5 text-xs">
                {partitioned.files.map((p) => (
                  <li key={p.file.path} className="flex justify-between gap-3">
                    <span className="truncate">{p.file.filename}</span>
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
              {partitioned.opening.alreadyOnLedger ? (
                <span className="text-neutral-500">
                  The statement implies a balance of {fmtMoney(partitioned.opening.balance, currency)} before {fmtDate(partitioned.opening.firstRowDate)}; the ledger already has entries up to then, so nothing is added.
                </span>
              ) : (
                <Checkbox
                  label={`Record an opening balance of ${fmtMoney(partitioned.opening.balance, currency)} on ${fmtDate(partitioned.opening.date)} (implied by the first row; needed for the balance to reconcile)`}
                  checked={recordOpening}
                  onChange={(e) => setRecordOpening(e.target.checked)}
                />
              )}
            </Card>
          )}
          {partitioned.fresh.length === 0 ? (
            <Card className="p-5 text-sm text-neutral-600">Nothing new in this file — every row is already in the ledger.</Card>
          ) : (
            <CanonicalTable rows={partitioned.fresh} currency={currency} />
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
            <Button variant="primary" disabled={busy || partitioned.fresh.length === 0} onClick={commit}>
              {busy ? "Importing…" : `Import ${partitioned.fresh.length} rows`}
            </Button>
          </div>
        </div>
      )}

      <Dialog open={pwPrompt !== null} onClose={() => answerPassword(null)} title="PDF password" width="max-w-md">
        {pwPrompt && (
          <form
            className="flex flex-col gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              answerPassword(pwValue);
            }}
          >
            <div className="text-sm">
              <span className="font-medium">{pwPrompt.filename}</span> is password-protected.
              {pwPrompt.reason === "incorrect" && <span className="ml-1 text-red-700 dark:text-red-400">That password did not work.</span>}
            </div>
            <Field label="Password" hint="Used only to open the file now; it is not saved anywhere.">
              <Input type="password" value={pwValue} onChange={(e) => setPwValue(e.target.value)} autoFocus autoComplete="off" />
            </Field>
            <div className="flex justify-end gap-2">
              <Button type="button" onClick={() => answerPassword(null)}>
                Skip this file
              </Button>
              <Button type="submit" variant="primary" disabled={pwValue === ""}>
                Open
              </Button>
            </div>
          </form>
        )}
      </Dialog>

      {step === "done" && result && (
        <Card className="p-5">
          <div className="text-sm font-medium">
            Imported {result.inserted} transactions from {result.batches} file{result.batches === 1 ? "" : "s"}
            {result.checkpointed ? ", recorded a balance checkpoint" : ""}
            {result.holdingCheckpoints ? `, ${result.holdingCheckpoints} holding checkpoint${result.holdingCheckpoints === 1 ? "" : "s"}` : ""}
            {result.instrumentsCreated ? `, created ${result.instrumentsCreated} new instrument${result.instrumentsCreated === 1 ? "" : "s"}` : ""}.
          </div>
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
              <Badge>{row.type}</Badge>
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
