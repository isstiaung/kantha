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
import type { ImportBatch } from "@/core/db/schema";
import { loadSetup, parseSetup, serialiseSetup } from "@/core/decisions";
import { describeDecision, requiredFileNames, waivedFiles } from "@/core/decisions/journal";
import { isStatementBatch, presentFiles } from "@/core/decisions/statements";
import { sha256HexBytes } from "@/core/importers/commit";
import { fileDayOf } from "@/core/importers/fileCovers";
import { isStatementPath, planFolder, runFolderPlan, type FolderEntry, type FolderPlan, type FolderRunIo, type FolderRunResult, type PlanLine, type RunPasswords } from "@/core/importers/folder";
import { withLedgerLock } from "@/core/ledgerLock";
import type { IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";

/** Where a kept copy is listed among the folder's files (for display and order): it is not in the folder. */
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

/**
 * Before the wipe: the kept copy of every imported statement file whose bytes are not in the folder (by SHA-256). `readKept`
 * reads a stored path (null where there is no file system: every such file is then missing).
 */
export async function holdKeptCopies(
  db: Db,
  folder: readonly FolderEntry[],
  io: { read(path: string): Promise<Uint8Array>; readKept: ((path: string) => Promise<Uint8Array>) | null },
): Promise<{ held: KeptFile[]; missing: MissingCopy[] }> {
  const inFolder = new Set<string>();
  for (const e of folder) {
    if (!isStatementPath(e.relPath)) continue;
    try {
      inFolder.add(await sha256HexBytes(await io.read(e.path)));
    } catch {
      // a file the folder cannot read now is not held there: its kept copy, if any, goes in instead
    }
  }
  // one file imported into two accounts (two parts of one statement) is one file; the first batch with a copy that reads serves
  const bySha = new Map<string, ImportBatch[]>();
  for (const b of await repo.listImportBatches(db)) {
    if (!isStatementBatch(b) || inFolder.has(b.sha256)) continue;
    bySha.set(b.sha256, [...(bySha.get(b.sha256) ?? []), b]);
  }
  const held: KeptFile[] = [];
  const missing: MissingCopy[] = [];
  for (const [sha, batches] of [...bySha].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))) {
    let why = "the app kept no copy of it";
    let got: KeptFile | null = null;
    for (const b of batches) {
      if (!b.storedPath) continue;
      if (!io.readKept) {
        why = "its kept copy cannot be read here";
        continue;
      }
      try {
        const bytes = await io.readKept(b.storedPath);
        if ((await sha256HexBytes(bytes)) !== sha) {
          why = `its kept copy (${b.storedPath}) is not the file imported`;
          continue;
        }
        got = { sha256: sha, filename: b.filename, bytes, fileDay: fileDayOf(b) };
        break;
      } catch (e) {
        why = `its kept copy (${b.storedPath}) could not be read: ${e instanceof Error ? e.message : String(e)}`;
      }
    }
    if (got) held.push(got);
    else missing.push({ sha256: sha, filename: batches[0]!.filename, why });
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
const some = (items: readonly string[]) => items.slice(0, SHOWN).join("; ") + (items.length > SHOWN ? `; and ${items.length - SHOWN} more` : "");
const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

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
  if (waiting > 0) {
    lines.push(`${plural(waiting, "saved decision")} ${waiting === 1 ? "is" : "are"} not applied: ${waiting === 1 ? "it waits" : "they wait"} for statement files that are not imported.`);
    for (const f of out) {
      const source = f.keptCopy ? `not in the folder, and ${f.keptCopy}` : "not imported";
      lines.push(`${f.filename} (${source}) is needed by ${plural(f.decisions.length, "decision")}: ${some(f.decisions.map((d) => d.what))}.`);
    }
    if (heldBehind.length > 0) lines.push(`${plural(heldBehind.length, "more decision")} ${heldBehind.length === 1 ? "has its" : "have their"} files but ${heldBehind.length === 1 ? "waits" : "wait"} behind those, as decisions apply in the order they were made: ${some(heldBehind.map((d) => d.what))}.`);
    lines.push("Put each file in Documents/statements and import it, or in Settings → Setup stop waiting for it.");
  }
  // a file whose kept copy could not be had but that no waiting decision needs: still named, the data it held is not rebuilt
  const unneeded = missing.filter((m) => !files.has(m.sha256));
  if (unneeded.length > 0) lines.push(`Not imported again, and not in the folder: ${unneeded.map((m) => `${m.filename} (${m.why})`).join("; ")}.`);
  return { waiting, failed: all.filter((d) => d.status === "failed").length, files: out, heldBehind, lines };
}

// -- The run ------------------------------------------------------------------------------------------------------------------

export type RebuildStepId = "setup" | "startOver" | "load" | "import";

/** Runs one step: `fn` says what it is doing and returns its value and the line to show when it is done. */
export type RunStep = <T>(id: RebuildStepId, fn: (say: (text: string) => void) => Promise<{ value: T; text: string }>) => Promise<T>;

export interface RebuildIo {
  /** The statements folder's files. */
  folderEntries(): Promise<FolderEntry[]>;
  read(path: string): Promise<Uint8Array>;
  /** Reads an import's kept copy at its stored path; null where there is none to read. */
  readKept: ((path: string) => Promise<Uint8Array>) | null;
  fileDay?: (path: string) => Promise<IsoDate | null>;
  passwords: RunPasswords;
  /** Saves the setup's text beside the statements; returns where. */
  saveSetup(text: string): Promise<string>;
  /** Backs everything up (the database and the kept copies); returns where. */
  backup(): Promise<string>;
  /** Deletes all data and the kept copies. */
  wipe(): Promise<void>;
  /** After the setup is loaded and after the import: the screens read the data again. */
  changed?: () => Promise<void>;
  archive?: FolderRunIo["archive"];
  onFile?: (done: number, total: number, relPath: string) => void;
  onPlan?: (plan: FolderPlan) => void;
  onLine?: FolderRunIo["onLine"];
  afterLine?: FolderRunIo["afterLine"];
}

export interface RebuildResult {
  setupText: string;
  held: KeptFile[];
  missing: MissingCopy[];
  plan: FolderPlan;
  run: FolderRunResult;
  waiting: WaitingReport;
}

/** What waits for the user after the import: a file no reader reads, one with no account, one to import by hand, a download to choose. */
const leftOut = (l: PlanLine) => l.status === "unreadable" || l.status === "no_account" || l.status === "by_hand" || l.status === "choose";

/** Steps 2 to 5 of Rebuild from statements (see the head of this file). A step that throws stops the run there. */
export async function rebuildFromStatements(db: Db, io: RebuildIo, step: RunStep): Promise<RebuildResult> {
  const setupText = await step("setup", async () => {
    const text = await serialiseSetup(db);
    const path = await io.saveSetup(text);
    const n = parseSetup(text).decisions.length;
    return { value: text, text: `${plural(n, "decision")} saved to ${path}.` };
  });

  const kept = await step("startOver", async (say) => {
    say("Reading the folder, and the copies kept of files no longer in it…");
    const folder = await io.folderEntries();
    const copies = await holdKeptCopies(db, folder, io);
    say("Backing up…");
    const backup = await io.backup();
    say("Deleting all data…");
    await io.wipe();
    const bits = [`Backup at ${backup}; the database is empty.`];
    if (copies.held.length > 0) bits.push(`${plural(copies.held.length, "file")} imported before but no longer in the folder will be imported from the copies the app kept: ${some(copies.held.map((k) => k.filename))}.`);
    if (copies.missing.length > 0) bits.push(`${plural(copies.missing.length, "file")} imported before ${copies.missing.length === 1 ? "is" : "are"} not in the folder and ${copies.missing.length === 1 ? "has" : "have"} no copy to import: ${some(copies.missing.map((m) => `${m.filename} (${m.why})`))}.`);
    return { value: { folder, ...copies }, text: bits.join(" ") };
  });

  await step("load", async () => {
    const r = await withLedgerLock(db, () => loadSetup(db, parseSetup(setupText)));
    await io.changed?.();
    return { value: null, text: `${r.applied} applied now, ${r.waiting} waiting for their statement files${r.failed ? `, ${r.failed} could not apply` : ""}.` };
  });

  return step("import", async (say) => {
    const source = withKeptCopies(kept.folder, kept.held, io);
    const plan = await planFolder(db, source.entries, { read: source.read, fileDay: source.fileDay, passwords: io.passwords, onFile: (i, n, name) => (io.onFile ? io.onFile(i, n, name) : say(name ? `Reading ${i + 1} of ${n}: ${name}` : "Importing…")) });
    io.onPlan?.(plan);
    const run = await runFolderPlan(db, plan.lines, {
      read: source.read,
      ...(io.archive ? { archive: io.archive } : {}),
      ...(io.onLine ? { onLine: io.onLine } : {}),
      ...(io.afterLine ? { afterLine: io.afterLine } : {}),
    });
    await io.changed?.();
    const left = plan.lines.filter(leftOut);
    // files that look wrong against the others (a second download, the wrong year, a gap): said, not stopped for
    const doubtful = [...new Map(plan.lines.filter((l) => l.warnings?.length).map((l) => [l.file.sha256, `${l.file.relPath}: ${l.warnings!.join("; ")}`])).values()];
    const waiting = await waitingReport(db, kept.missing);
    if (run.failed.length > 0) throw new Error(`${plural(run.failed.length, "file")} failed: ${run.failed.map((f) => `${f.filename} (${f.message})`).join("; ")}.${waiting.lines.length ? ` ${waiting.lines.join(" ")}` : ""}`);
    const text = [
      `${run.done} imported${run.skipped ? `, ${run.skipped} with nothing to import` : ""}${kept.held.length ? ` (${kept.held.length} from kept copies)` : ""}${left.length ? `; not imported (can't read, no account, to import by hand, or a download to choose): ${left.map((l) => l.file.relPath).join(", ")}` : ""}.`,
      ...run.after,
      ...(doubtful.length ? [`Check ${plural(doubtful.length, "file")}: ${doubtful.join(" | ")}`] : []),
      ...waiting.lines,
    ].join(" ");
    return { value: { setupText, held: kept.held, missing: kept.missing, plan, run, waiting }, text };
  });
}
