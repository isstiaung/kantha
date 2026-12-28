// Rebuild from statements (Settings), the core of it: save the setup, take the kept copies of every imported file the folder no
// longer holds, back up and delete everything, load the setup, import the folder's files with those kept copies, and say which
// saved decisions are left waiting and for what. The page (src/features/settings/RebuildFromStatements.tsx) runs the snapshot
// before and the prices and the comparison after, and gives this the platform's files, backup and wipe.
//
// Why the kept copies: a decision requires the statement files imported when it was made, and the replay holds every
// later decision behind the first that waits. A report downloaded again (a ledger or tradebook "till date", an all-time
// report) replaces the older download in the folder, though both were imported; the decisions made while the older one was in
// would wait for ever, and every decision after them with them. So the rebuild imports every file the database had imported:
// the folder's, and for each import whose file the folder does not hold, the copy the app kept of it (its original bytes, at the
// import's stored path). They go through the same plan as the folder's files (the same reader, account and order; an encrypted
// one asks for its password the same way). A copy that is not there or not those bytes is named, with the decisions that wait
// for it. The copies are held in memory from before the wipe (which deletes the kept copies) until they are imported again;
// should the run stop in between, the backup taken before the wipe has them.

import type { Db } from "@/core/db/drizzle";
import { loadSetup, parseSetup, serialiseSetup } from "@/core/decisions";
import { describeDecision, replayWaiting, requiredFileNames, setupStatus, waivedFiles } from "@/core/decisions/journal";
import { isStatementBatch, presentFiles } from "@/core/decisions/statements";
import { sha256HexBytes } from "@/core/importers/commit";
import { fileDayOf } from "@/core/importers/fileCovers";
import { isFolderFile, planFolder, runFolderPlan, type FolderEntry, type FolderIo, type FolderPlan, type FolderRunIo, type FolderRunResult, type PlanLine, type RunPasswords } from "@/core/importers/folder";
import { dataGeneration, withLedgerLock } from "@/core/ledgerLock";
import { nowIso, type IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { applyReady } from "./applyReady";
import { forgetUnfinishedRebuild, REBUILD_UNFINISHED_SETTING, rebuildReached, unfinishedRebuild, type ImportedFile, type UnfinishedRebuild } from "./unfinished";
import { asWritten, t } from "@/strings";

/** Where a kept copy is listed among the folder's files (for display and order): it is not in the folder. A path, so a value
 * and not a text of the catalog. */
export const KEPT_COPY_FOLDER = "kept copies";
const KEPT_PATH = "kept-copy:";

/** An imported file the folder does not hold, read from the copy the app kept of it. */
export interface KeptFile {
  sha256: string;
  filename: string;
  bytes: Uint8Array;
  /** The day its import recorded for the file (its date on disk then), so it is read as of the same day. */
  fileDay: IsoDate | null;
}

/** An imported file the folder does not hold and whose kept copy could not be had. */
export interface MissingCopy {
  sha256: string;
  filename: string;
  why: string;
}

/** Every statement file the database has imported, by its bytes: one imported into two accounts is one file. */
export async function importedFiles(db: Db): Promise<ImportedFile[]> {
  const bySha = new Map<string, ImportedFile>();
  for (const b of await repo.listImportBatches(db)) {
    if (!isStatementBatch(b)) continue;
    const f = bySha.get(b.sha256) ?? { sha256: b.sha256, filename: b.filename, storedPaths: [], fileDay: fileDayOf(b) };
    if (b.storedPath && !f.storedPaths.includes(b.storedPath)) f.storedPaths.push(b.storedPath);
    bySha.set(b.sha256, f);
  }
  return [...bySha.values()].sort((x, y) => (x.sha256 < y.sha256 ? -1 : 1));
}

/**
 * The kept copy of every imported file whose bytes are not in the folder now (by SHA-256): before the wipe, and again when a run
 * cut short is carried on, as a file may have left the folder in between. `readKept` reads a stored path (null where there is no
 * file system: every such file is then missing).
 */
export async function holdKeptCopies(
  imported: readonly ImportedFile[],
  folder: readonly FolderEntry[],
  io: { read(path: string): Promise<Uint8Array>; readKept: ((path: string) => Promise<Uint8Array>) | null },
): Promise<{ held: KeptFile[]; missing: MissingCopy[] }> {
  const inFolder = new Set<string>();
  for (const e of folder) {
    // every file the folder import reads: a statement, or a tax document's file (a return's JSON or XML is no statement path)
    if (!isFolderFile(e.relPath)) continue;
    try {
      inFolder.add(await sha256HexBytes(await io.read(e.path)));
    } catch {
      // a file the folder cannot read now is not held there: its kept copy, if any, goes in instead
    }
  }
  const held: KeptFile[] = [];
  const missing: MissingCopy[] = [];
  for (const { sha256, filename, storedPaths, fileDay } of imported) {
    if (inFolder.has(sha256)) continue;
    let why = t("settings.rebuild.copy.none");
    let bytes: Uint8Array | null = null;
    // the first copy that reads serves
    for (const path of storedPaths) {
      if (!io.readKept) {
        why = t("settings.rebuild.copy.cannotReadHere");
        break;
      }
      try {
        const read = await io.readKept(path);
        if ((await sha256HexBytes(read)) === sha256) {
          bytes = read;
          break;
        }
        why = t("settings.rebuild.copy.notTheSame", { path });
      } catch (e) {
        why = t("settings.rebuild.copy.unreadable", { path, why: e instanceof Error ? e.message : String(e) });
      }
    }
    if (bytes) held.push({ sha256, filename, bytes, fileDay });
    else missing.push({ sha256, filename, why });
  }
  return { held, missing };
}

/** The folder's entries with the kept copies among them, and how to read and date both. */
export function withKeptCopies(
  folder: readonly FolderEntry[],
  held: readonly KeptFile[],
  io: { read(path: string): Promise<Uint8Array>; fileDay?: (path: string) => Promise<IsoDate | null> },
): { entries: FolderEntry[]; read(path: string): Promise<Uint8Array>; fileDay(path: string): Promise<IsoDate | null> } {
  const kept = new Map(held.map((k) => [`${KEPT_PATH}${k.sha256}`, k]));
  return {
    entries: [...folder, ...held.map((k) => ({ path: `${KEPT_PATH}${k.sha256}`, relPath: `${KEPT_COPY_FOLDER}/${k.filename}` }))],
    read: async (path) => {
      const k = kept.get(path);
      return k ? k.bytes : io.read(path);
    },
    fileDay: async (path) => {
      const k = kept.get(path);
      if (k) return k.fileDay;
      return io.fileDay ? io.fileDay(path) : null;
    },
  };
}

/** A saved decision still waiting, by its place in the journal. */
export interface WaitingDecision {
  seq: number;
  what: string;
}

export interface WaitingReport {
  waiting: number;
  failed: number;
  /** The files waiting decisions need that are not imported, each with the decisions that need it, in the order first needed. */
  files: { sha256: string; filename: string; keptCopy: string | null; decisions: WaitingDecision[] }[];
  /** Waiting decisions whose own files are all in: held behind an earlier one that waits (decisions apply in order). */
  heldBehind: WaitingDecision[];
  /** The same, in plain sentences. Empty when no decision waits and no file was left out. */
  lines: string[];
}

const SHOWN = 5;
/** The first few of a list, and how many more there are. */
const some = (items: readonly string[]) => {
  const list = items.slice(0, SHOWN).join("; ");
  return items.length > SHOWN ? t("settings.list.andMore", { list, count: items.length - SHOWN }) : list;
};

/** Which saved decisions wait now, and for which files; `missing` says why a file's kept copy could not be imported. */
export async function waitingReport(db: Db, missing: readonly MissingCopy[] = []): Promise<WaitingReport> {
  const all = await repo.listDecisions(db);
  const present = await presentFiles(db, waivedFiles(all));
  const why = new Map(missing.map((m) => [m.sha256, m.why]));
  const files = new Map<string, WaitingDecision[]>();
  const heldBehind: WaitingDecision[] = [];
  for (const d of all) {
    if (d.status !== "waiting") continue;
    const w = { seq: d.seq, what: describeDecision(d.kind, d.payload) };
    const need: string[] = [];
    for (const sha of d.requires) if (!(await present(sha))) need.push(sha);
    if (need.length === 0) heldBehind.push(w);
    for (const sha of need) files.set(sha, [...(files.get(sha) ?? []), w]);
  }
  const names = new Map((await requiredFileNames(db, files.keys())).map((f) => [f.sha256, f.filename]));
  const out: WaitingReport["files"] = [...files].map(([sha, decisions]) => ({ sha256: sha, filename: names.get(sha) ?? sha.slice(0, 12), keptCopy: why.get(sha) ?? null, decisions }));
  const waiting = all.filter((d) => d.status === "waiting").length;
  const lines: string[] = [];
  const unanswered = (await setupStatus(db)).cutShort.length;
  if (unanswered > 0) lines.push(t("settings.rebuild.waiting.unanswered", { count: unanswered }));
  if (waiting > 0) {
    if (out.length > 0) lines.push(t("settings.rebuild.waiting.notApplied", { count: waiting }));
    for (const f of out) {
      const list = some(f.decisions.map((d) => d.what));
      lines.push(
        f.keptCopy
          ? t("settings.rebuild.waiting.neededNotInFolder", { file: asWritten(f.filename), why: f.keptCopy, count: f.decisions.length, list })
          : t("settings.rebuild.waiting.neededNotImported", { file: asWritten(f.filename), count: f.decisions.length, list }),
      );
    }
    if (out.length === 0 && unanswered === 0) lines.push(t("settings.rebuild.waiting.ready"));
    else if (heldBehind.length > 0) lines.push(t("settings.rebuild.waiting.heldBehind", { count: heldBehind.length, list: some(heldBehind.map((d) => d.what)) }));
    if (out.length > 0) lines.push(t("settings.rebuild.waiting.whatToDo"));
  }
  // a file whose kept copy could not be had but that no waiting decision needs: still named, the data it held is not rebuilt
  const unneeded = missing.filter((m) => !files.has(m.sha256));
  if (unneeded.length > 0) lines.push(t("settings.rebuild.waiting.notImportedAgain", { list: unneeded.map((m) => t("settings.rebuild.waiting.fileWhy", { file: asWritten(m.filename), why: m.why })).join("; ") }));
  return { waiting, failed: all.filter((d) => d.status === "failed").length, files: out, heldBehind, lines };
}

// -- The run ------------------------------------------------------------------------------------------------------------------

export type RebuildStepId = "setup" | "startOver" | "load" | "import";

/** Runs one step: `fn` says what it is doing and returns its value and the line to show when it is done. */
export type RunStep = <T>(id: RebuildStepId, fn: (say: (text: string) => void) => Promise<StepDone<T>>) => Promise<T>;
/** `problem`: the step went to its end, but not all of it worked (a file that could not be imported); the run goes on. */
export interface StepDone<T> {
  value: T;
  text: string;
  problem?: boolean;
}

export interface RebuildIo {
  /** The statements folder's files. */
  folderEntries(): Promise<FolderEntry[]>;
  read(path: string): Promise<Uint8Array>;
  /** Reads an import's kept copy at its stored path; null where there is none to read. */
  readKept: ((path: string) => Promise<Uint8Array>) | null;
  fileDay?: (path: string) => Promise<IsoDate | null>;
  passwords: RunPasswords;
  /** The tax-document readers the folder's files are offered to; the app's own when not given (as `FolderIo`). */
  taxDocReaders?: FolderIo["taxDocReaders"];
  /** Saves the setup's text beside the statements; returns where. */
  saveSetup(text: string): Promise<string>;
  /** Backs everything up (the database and the kept copies); returns where. */
  backup(): Promise<string>;
  /** The results saved before the run, for the comparison at its end. */
  results: { path: string; asOf: IsoDate };
  /** Deletes all data and leaves `note` in the same step (`resetAllData`). The kept copies stay: a run cut short reads them again. */
  wipe(note: { key: string; value: UnfinishedRebuild }): Promise<void>;
  /** Reads the decisions file again, for a run carried on. */
  readSetup?: (path: string) => Promise<string>;
  /** After the setup is loaded and after the import: the screens read the data again. */
  changed?: () => Promise<void>;
  archive?: FolderRunIo["archive"];
  onFile?: (done: number, total: number, relPath: string) => void;
  onPlan?: (plan: FolderPlan) => void;
  onLine?: FolderRunIo["onLine"];
  afterLine?: FolderRunIo["afterLine"];
}

export interface RebuildResult {
  held: KeptFile[];
  missing: MissingCopy[];
  plan: FolderPlan;
  run: FolderRunResult;
  waiting: WaitingReport;
}

/** What waits for the user after the import: a file no reader reads, one with no account, one to import by hand, a download to choose. */
const leftOut = (l: PlanLine) => l.status === "unreadable" || l.status === "no_account" || l.status === "by_hand" || l.status === "choose";

type Copies = { held: KeptFile[]; missing: MissingCopy[] };

/** Steps 2 to 5 of Rebuild from statements (see the head of this file). A step that throws stops the run there. */
export async function rebuildFromStatements(db: Db, io: RebuildIo, step: RunStep): Promise<RebuildResult> {
  const setup = await step("setup", async () => {
    const text = await serialiseSetup(db);
    const path = await io.saveSetup(text);
    const n = parseSetup(text).decisions.length;
    return { value: { text, path }, text: t("settings.rebuild.run.decisionsSaved", { count: n, path }) };
  });

  const kept = await step("startOver", async (say) => {
    say(t("settings.rebuild.run.readingFolder"));
    const folder = await io.folderEntries();
    const imported = await importedFiles(db);
    const copies = await holdKeptCopies(imported, folder, io);
    say(t("settings.rebuild.run.backingUp"));
    const backup = await io.backup();
    say(t("settings.rebuild.run.deleting"));
    const note: UnfinishedRebuild = {
      startedAt: nowIso(),
      stage: "load",
      results: io.results,
      setupPath: setup.path,
      backupPath: backup,
      imported,
    };
    await io.wipe({ key: REBUILD_UNFINISHED_SETTING, value: note });
    const bits = [t("settings.rebuild.run.deleted", { path: backup })];
    if (copies.held.length > 0) bits.push(t("settings.rebuild.run.fromCopies", { count: copies.held.length, list: some(copies.held.map((k) => k.filename)) }));
    if (copies.missing.length > 0) bits.push(t("settings.rebuild.run.noCopies", { count: copies.missing.length, list: some(copies.missing.map((m) => t("settings.rebuild.waiting.fileWhy", { file: asWritten(m.filename), why: m.why }))) }));
    return { value: copies, text: bits.join(" ") };
  });

  await loadStep(db, io, step, async () => setup.text);
  return importStep(db, io, step, kept);
}

/**
 * Carries on a rebuild that was cut short, from the step it was at: the decisions are loaded if they were not, and the import
 * takes the files that are not in yet. The caller goes on with the prices and the comparison, as after a whole run.
 */
export async function carryOnRebuild(db: Db, note: UnfinishedRebuild, io: RebuildIo, step: RunStep): Promise<RebuildResult> {
  if (note.stage === "load") {
    await loadStep(db, io, step, () => {
      if (!io.readSetup) throw new Error(t("settings.rebuild.copy.cannotReadHere"));
      return io.readSetup(note.setupPath);
    });
  } else {
    // stored, but the app may have closed before those that need no statement applied: the import must meet the user's accounts
    await withLedgerLock(db, () => replayWaiting(db));
  }
  const copies = await holdKeptCopies(note.imported, await io.folderEntries(), io);
  // one that went in before the app closed is not missing, though its copy cannot be read any more
  const present = new Set((await importedFiles(db)).map((f) => f.sha256));
  return importStep(db, io, step, { held: copies.held, missing: copies.missing.filter((m) => !present.has(m.sha256)) });
}

async function loadStep(db: Db, io: RebuildIo, step: RunStep, setupText: () => Promise<string>): Promise<void> {
  await step("load", async () => {
    const setup = parseSetup(await setupText());
    // the note moves on in the same step as they are stored: at "load" they are not in, whatever else has been decided since
    const r = await withLedgerLock(db, async () => {
      const note = await unfinishedRebuild(db);
      return loadSetup(db, setup, { note: note ? { key: REBUILD_UNFINISHED_SETTING, value: { ...note, stage: "import" } } : null });
    });
    await io.changed?.();
    return { value: null, text: [t("settings.rebuild.run.loaded", { applied: r.applied, waiting: r.waiting }), ...(r.failed ? [t("settings.decisions.outcome.failed", { count: r.failed })] : [])].join(" ") };
  });
}

function importStep(db: Db, io: RebuildIo, step: RunStep, kept: Copies): Promise<RebuildResult> {
  return step("import", async (say) => {
    const generation = dataGeneration(db);
    const source = withKeptCopies(await io.folderEntries(), kept.held, io);
    const plan = await planFolder(db, source.entries, { read: source.read, fileDay: source.fileDay, passwords: io.passwords, ...(io.taxDocReaders ? { taxDocReaders: io.taxDocReaders } : {}), onFile: (i, n, name) => (io.onFile ? io.onFile(i, n, name) : say(name ? t("settings.rebuild.run.reading", { number: i + 1, total: n, file: asWritten(name) }) : t("settings.rebuild.run.importing"))) });
    io.onPlan?.(plan);
    const run = await runFolderPlan(db, plan.lines, {
      read: source.read,
      ...(io.archive ? { archive: io.archive } : {}),
      ...(io.onLine ? { onLine: io.onLine } : {}),
      ...(io.afterLine ? { afterLine: io.afterLine } : {}),
    });
    await io.changed?.();
    // the data was replaced under the run: what is there now is not the rebuild's, and saying "done" would hide it
    if (run.stopped || dataGeneration(db) !== generation) throw new Error(run.stopped ?? t("imports.run.dataReplaced"));
    // a run carried on may find every file in and nothing left to import: the app's own steps and the decisions still follow
    const late = run.done === 0 ? (await applyReady(db)).outcomes.filter((o) => o.status === "failed") : [];
    await rebuildReached(db, "prices", { missing: kept.missing });
    const left = plan.lines.filter(leftOut);
    // files that look wrong against the others (a second download, the wrong year, a gap): said, not stopped for
    const doubtful = [...new Map(plan.lines.filter((l) => l.warnings?.length).map((l) => [l.file.sha256, t("settings.rebuild.run.fileWarnings", { file: asWritten(l.file.relPath), warnings: l.warnings!.join("; ") })])).values()];
    const waiting = await waitingReport(db, kept.missing);
    // a file that fails does not keep the prices and the comparison from the rest: the comparison is what shows what it held
    const text = [
      ...(run.failed.length ? [t("settings.rebuild.run.failed", { count: run.failed.length, list: run.failed.map((f) => t("settings.rebuild.waiting.fileWhy", { file: asWritten(f.filename), why: f.message })).join("; ") })] : []),
      t("settings.rebuild.run.imported", { count: run.done }),
      ...(run.skipped ? [t("settings.rebuild.run.skipped", { count: run.skipped })] : []),
      ...(kept.held.length ? [t("settings.rebuild.run.importedFromCopies", { count: kept.held.length })] : []),
      ...(left.length ? [t("settings.rebuild.run.leftOut", { list: left.map((l) => l.file.relPath).join(", ") })] : []),
      ...run.after,
      ...late.map((o) => t("settings.decisions.failedItem", { what: o.what, why: o.message ?? "" })),
      ...(doubtful.length ? [t("settings.rebuild.run.check", { count: doubtful.length, list: doubtful.join(" | ") })] : []),
      ...waiting.lines,
    ].join(" ");
    return { value: { held: kept.held, missing: kept.missing, plan, run, waiting }, text, problem: run.failed.length > 0 || run.problems.length > 0 || late.length > 0 };
  });
}

/** The run reached its end: the note goes, and nothing is left to carry on. */
export const rebuildEnded = (db: Db): Promise<void> => forgetUnfinishedRebuild(db);
