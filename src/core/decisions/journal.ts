// The journal: a click performs an action and appends it; a replay applies the waiting ones in their original order, each
// once every statement file it requires is imported again, and stops at the first whose files are not all back.

import type { Db } from "@/core/db/drizzle";
import { NotTakenBack, takeBackCutShort, wholeOrNothing } from "@/core/db/whole";
import type { DecisionRow } from "@/core/db/schema";
import { withLedgerLock, dataReplaced } from "@/core/ledgerLock";
import { writeUnderWay } from "@/core/quiet";
import { localDate, nowIso, type IsoTimestamp } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { t } from "@/strings";
import { ACTIONS, isActionKind, type ActionKind, type Actions } from "./actions";
import { ACCOUNT_WITH_HOLDING_KINDS, type AnyAction, type ApplyContext, type InputOf, type Payload, type ResultOf } from "./registry";
import { NoLongerNeeded, resolveAccount, type AccountRef } from "./refs";
import { importedStatementBatches, isStatementBatch, presentFiles, rememberedFileInfo, rememberFileInfo, statementFilesOf, type StatementFile } from "./statements";

/**
 * One at a time per database: a replay and a click never interleave, and two clicks never take one seq. Always taken inside the
 * ledger lock when both are held (a click on a ledger action takes the ledger lock first; a replay runs where its caller holds
 * it), so the two locks are never waited for in opposite orders.
 */
const queues = new WeakMap<Db, Promise<unknown>>();
export function exclusive<T>(db: Db, fn: () => Promise<T>): Promise<T> {
  const prev = queues.get(db) ?? Promise.resolve();
  // under way from when it is asked for: a lock of the app between two queued writes would cut the second
  const ended = writeUnderWay();
  const run = async () => {
    try {
      return await fn();
    } finally {
      ended();
    }
  };
  const next = prev.then(run, run);
  queues.set(db, next.catch(() => undefined));
  return next;
}

/**
 * Runs `fn` that replaces the data (Start over, Restore) with no decision being made or replayed meanwhile: it takes the ledger
 * lock, then the journal's, the order every other holder takes them in, so a setting or a goal saved mid-wipe (a decision that
 * takes no ledger lock) runs before the wipe or after it, never during.
 */
export function withDecisionsHeld<T>(db: Db, fn: () => Promise<T>): Promise<T> {
  // the data is replaced under these locks: work that holds the lock file by file stops at its next file
  return withLedgerLock(db, () => exclusive(db, () => (dataReplaced(db), fn())), true);
}

const contextAt = (recordedAt: IsoTimestamp, replay: boolean): ApplyContext => ({ recordedAt, today: localDate(new Date(recordedAt)), replay });

const actionOf = (kind: string): AnyAction | undefined => (isActionKind(kind) ? (ACTIONS[kind] as AnyAction) : undefined);

const safeTwice = (d: DecisionRow): boolean => actionOf(d.kind)?.retry === true;
/**
 * Cut short, and only the user can say whether it was made: nothing noted that it began, as in data an earlier build left. One
 * that `begun` holds had what it wrote taken back, so it is applied as if for the first time.
 */
const asksUser = (d: DecisionRow, begun: ReadonlySet<string>): boolean => d.status === "applying" && !begun.has(d.id) && !safeTwice(d);

/** One line for a decision; its kind when the payload cannot be read. */
export function describeDecision(kind: string, payload: unknown): string {
  try {
    return actionOf(kind)?.describe(payload) ?? kind;
  } catch {
    return kind;
  }
}

/**
 * Do what the user chose: prepare the payload (targets named by what they are), apply it, and only when that succeeds append it
 * to the journal with the statement files imported now. The click applies the payload as the journal keeps it (through JSON),
 * so a replay does exactly what the click did.
 *
 * It is written down as `applying` first, and marked applied with its last write: closed in between, the app finds it on the next
 * open, takes back what it had written and applies it, where a change would otherwise be on the ledger and in no journal.
 */
export function perform<K extends ActionKind>(db: Db, kind: K, input: InputOf<Actions[K]>): Promise<ResultOf<Actions[K]>> {
  const def = ACTIONS[kind] as AnyAction;
  const run = () => exclusive(db, async () => {
    // what the app was closed in the middle of comes first: finished later, it would go over what is chosen now
    await finishCutShort(db, def.ledger === true);
    // a file imported again since its import was deleted is noted first, in its place before this decision
    await noteImportsAgain(db);
    const prepared: unknown = def.prepare ? await def.prepare(db, input) : input;
    const payload = JSON.parse(JSON.stringify(prepared)) as Payload;
    const files = await requiredNow(db, def.accounts ? def.accounts(payload) : null);
    const recordedAt = nowIso();
    await rememberFileInfo(db, files);
    const row = await repo.appendDecision(db, { kind, payload, requires: Object.keys(files).sort(), recordedAt, status: "applying" });
    // whole or not at all: a step that fails takes back the ones before it, so choosing it again finds everything as it was
    return (await wholeOrNothing(db, row.id, (d) => def.apply(d, payload, contextAt(recordedAt, false)), {
      done: () => repo.endDecision(db, row.id, { status: "applied", message: null, appliedAt: nowIso() }),
      failed: () => repo.dropDecision(db, row.id),
    })) as ResultOf<Actions[K]>;
  });
  return def.ledger ? withLedgerLock(db, run) : run();
}

/**
 * Finishes the decisions the app was closed in the middle of, in their order, before anything newer is decided: what each had
 * written is taken back, and it is applied. One that writes the ledger only where the caller holds the ledger lock. Inside
 * `exclusive`.
 */
async function finishCutShort(db: Db, ledgerHeld: boolean): Promise<void> {
  const mayWrite = (d: DecisionRow) => ledgerHeld || actionOf(d.kind)?.ledger !== true;
  const cut = (await repo.listDecisions(db)).filter((d) => d.status === "applying" && mayWrite(d)).map((d) => d.id);
  if (cut.length === 0) return;
  await takeBackCutShort(db, (id) => cut.includes(id));
  const begun = await repo.begunDecisions(db);
  const all = await repo.listDecisions(db);
  const present = await presentFiles(db, waivedFiles(all));
  for (const d of all) {
    if (!cut.includes(d.id) || asksUser(d, begun)) continue;
    // the import it stood on was cut short too, and undone: it waits for the file again
    if (begun.has(d.id) && !(await allThere(d, present))) await repo.markDecision(db, d.id, { status: "waiting", message: null, appliedAt: null });
    else await applyOne(db, d, all);
  }
}

async function allThere(d: DecisionRow, present: (sha: string) => Promise<boolean>): Promise<boolean> {
  for (const sha of d.requires) if (!(await present(sha))) return false;
  return true;
}

/** The same on its own, for when the app opens. The caller holds the ledger lock, or nothing else runs yet. */
export function finishCutShortDecisions(db: Db): Promise<void> {
  return exclusive(db, () => finishCutShort(db, true));
}

/**
 * The statement files a decision made now requires: every one imported, or with `accounts` given only those imported into
 * these accounts (a ref no longer found requires nothing of its own).
 */
async function requiredNow(db: Db, accounts: readonly AccountRef[] | null): Promise<Record<string, StatementFile>> {
  let batches = [...(await importedStatementBatches(db)).values()];
  if (accounts !== null) {
    const ids = new Set<string>();
    for (const ref of accounts) {
      const r = await resolveAccount(db, ref);
      if ("found" in r) ids.add(r.found.id);
    }
    batches = batches.filter((b) => b.accountId !== null && ids.has(b.accountId));
  }
  return statementFilesOf(db, batches);
}

// -- A file imported again after its import was deleted -------------------------------------------------------------------------
// Imports are not journalled: a replay imports a file once, from the folder, and then meets every import.delete of it. A file the
// user deleted and imported again would be deleted by the replay though the user's last act was to import it. So the journal
// notes the file back (`import.again`, naming the import the delete took: file, source, account) the first time it meets it:
// before any decision is made (`perform`), before a replay (after every import), and when the setup is saved. On a replay an
// import.delete that a later import.again names does nothing (it is marked applied, with the reason); one that none names
// deletes, as before. Every delete is answered by its own note: the next delete of the file is itself a decision, made after
// the note. Order-independent: it reads only the journal's order and which imports there are, never row ids or times.

type ImportRefPayload = { import?: { sha256?: unknown; source?: unknown; account?: unknown; filename?: unknown } };

/** A deleted (or re-imported) statement file's identity: its bytes, reader and account; null for an import no file is behind. */
function importIdentity(payload: unknown): string | null {
  const ref = (payload as ImportRefPayload | null)?.import;
  if (!ref || typeof ref.sha256 !== "string" || typeof ref.source !== "string") return null;
  return JSON.stringify([ref.sha256, ref.source, ref.account ?? null]);
}

/** The import.delete decisions a later import.again names: on a replay they do nothing. */
function supersededDeletes(all: readonly DecisionRow[]): Map<number, number> {
  const out = new Map<number, number>();
  const againAt = new Map<string, number>();
  for (const d of [...all].reverse()) {
    const key = d.kind === "import.again" || d.kind === "import.delete" ? importIdentity(d.payload) : null;
    if (key === null) continue;
    if (d.kind === "import.again") againAt.set(key, d.seq);
    else if (againAt.has(key)) out.set(d.seq, againAt.get(key)!);
  }
  return out;
}

/** Note every file imported again after an applied import.delete no import.again answers yet (see above). Inside `exclusive`. */
async function noteImportsAgain(db: Db): Promise<void> {
  const all = await repo.listDecisions(db);
  const deletes = all.filter((d) => d.kind === "import.delete" && d.status === "applied" && importIdentity(d.payload) !== null);
  if (deletes.length === 0) return;
  const answered = supersededDeletes(all);
  const open = new Map<string, Payload>();
  for (const d of deletes) if (!answered.has(d.seq)) open.set(importIdentity(d.payload)!, (d.payload as { import: Payload }).import);
  if (open.size === 0) return;
  const batches = (await repo.listImportBatches(db)).filter(isStatementBatch);
  for (const ref of open.values()) {
    const r = ref as { sha256: string; source: string; account: AccountRef | null; filename: string };
    let accountId: string | null = null;
    if (r.account) {
      const a = await resolveAccount(db, r.account);
      if (!("found" in a)) continue;
      accountId = a.found.id;
    }
    if (!batches.some((b) => b.sha256 === r.sha256 && b.source === r.source && b.accountId === accountId)) continue;
    const recordedAt = nowIso();
    await repo.appendDecision(db, { kind: "import.again", payload: { import: ref } as Payload, requires: [], recordedAt, status: "applied", appliedAt: recordedAt });
  }
}

/** `noteImportsAgain` on its own (saving the setup): the journal says what is imported as the user left it. */
export function noteImportsAgainNow(db: Db): Promise<void> {
  return exclusive(db, () => noteImportsAgain(db));
}

/** The files the user stopped waiting for: every `decision.skipFile` in the journal, wherever it stands. */
export function waivedFiles(all: readonly DecisionRow[]): Set<string> {
  return new Set(all.filter((d) => d.kind === "decision.skipFile" && typeof d.payload.sha256 === "string").map((d) => d.payload.sha256 as string));
}

export interface DecisionOutcome {
  seq: number;
  kind: string;
  what: string;
  status: "applied" | "failed";
  message: string | null;
}

export interface RequiredFile extends StatementFile {
  sha256: string;
}

export interface ReplayResult {
  applied: number;
  failed: number;
  /** Still waiting after this run. */
  waiting: number;
  outcomes: DecisionOutcome[];
  /**
   * The first decision still waiting, and the files it waits for: none when the app was closed in the middle of it and the user
   * has not said yet whether it was made (`settleCutShort`).
   */
  blocked: { seq: number; what: string; files: RequiredFile[] } | null;
}

/** File names for display: the imports there are now, else the names remembered when the decision was made or loaded. */
async function fileNames(db: Db): Promise<Map<string, string>> {
  const out = new Map(Object.entries(await repo.decisionFileNames(db)));
  for (const b of await repo.listImportBatches(db)) out.set(b.sha256, b.filename);
  return out;
}

/**
 * Decisions that shape the accounts themselves: nothing the app's steps make, nothing another decision makes, only the files of
 * the account they name. They apply as soon as their own files are in, ahead of an earlier decision still waiting, and while a
 * folder run holds the rest back: an import, Create all and the saved transfers then meet the accounts the user made,
 * never a second one an import names its own way, and never money filed into the wrong one of two.
 */
// (a delete too: the account decisions stay in their own order among themselves, so a create never jumps the delete before it)
const ACCOUNT_KINDS: ReadonlySet<string> = new Set(["account.create", "account.update", "account.delete", "account.statementBalance"]);

/**
 * Decisions about nothing on the ledger, by what they are about: a goal, a target or a tax setting needs no statement, so one
 * does not wait behind a decision that does; only behind an earlier one about the same thing. The app's own settings are
 * not among them: some say what an import does by itself, and must change where they changed.
 */
const ABOUT: Readonly<Record<string, string>> = {
  "goal.create": "goals",
  "goal.update": "goals",
  "goal.delete": "goals",
  "goalLink.add": "goals",
  "goalLink.update": "goals",
  "goalLink.delete": "goals",
  "targets.replace": "targets",
  "tax.setting": "tax",
};
const NAMES_NOTHING: ReadonlySet<string> = new Set(["goal.create", "goal.update", "goal.delete", "targets.replace", "tax.setting"]);

/**
 * The app settings chosen since a waiting `settings.save` was made: the later choice stands, so the replay leaves those alone.
 * What is left of the payload, or null when it all was chosen again.
 */
function settingsNotChosenSince(d: DecisionRow, all: readonly DecisionRow[]): Payload | null {
  const patch = { ...((d.payload as { patch?: Record<string, unknown> }).patch ?? {}) };
  for (const later of all) {
    if (later.kind !== "settings.save" || later.seq <= d.seq || later.status !== "applied") continue;
    for (const key of Object.keys((later.payload as { patch?: Record<string, unknown> }).patch ?? {})) delete patch[key];
  }
  return Object.keys(patch).length > 0 ? ({ ...d.payload, patch } as Payload) : null;
}

/** What a decision chooses whole, so that of two the later stands: one dimension's targets, one tax setting. Null for any other. */
function choiceOf(d: DecisionRow): string | null {
  const p = d.payload as { dimension?: unknown; what?: unknown; key?: unknown; fy?: unknown };
  if (d.kind === "targets.replace") return JSON.stringify([d.kind, p.dimension]);
  if (d.kind === "tax.setting") return JSON.stringify([d.kind, p.what, p.key ?? null, p.fy ?? null]);
  return null;
}

function chosenAgainSince(d: DecisionRow, all: readonly DecisionRow[]): boolean {
  const choice = choiceOf(d);
  return choice !== null && all.some((later) => later.seq > d.seq && later.status === "applied" && choiceOf(later) === choice);
}

async function replay(db: Db, opts: { accountsOnly?: boolean } = {}): Promise<ReplayResult> {
  await takeBackCutShort(db);
  await noteImportsAgain(db);
  const all = await repo.listDecisions(db);
  const begun = await repo.begunDecisions(db);
  const superseded = supersededDeletes(all);
  // a decision that could not apply is tried again, in its place, whenever the replay passes it: what it needed may be
  // there now (a link the app's steps make, a price, a later statement); one that fails again keeps its newest reason
  // only an action that is safe to apply twice (`retry`), and never one whose files are gone: that one stays failed and does not
  // hold the decisions after it back
  const waiting = all.filter((d) => d.status === "waiting" || d.status === "applying" || (d.status === "failed" && safeTwice(d)));
  let accountsBlocked = false;
  /** What the decisions passed over are about: a later one about the same thing keeps its place behind them. */
  const heldAbout = new Set<string>();
  const waived = waivedFiles(all);
  const outcomes: DecisionOutcome[] = [];
  let blocked: ReplayResult["blocked"] = null;
  let done = 0;
  for (const d of waiting) {
    const accountKind = ACCOUNT_KINDS.has(d.kind) || ACCOUNT_WITH_HOLDING_KINDS.has(d.kind);
    // the app was closed in the middle of it, and only the user can say whether it was made: what came after it may stand on it,
    // so that waits for the answer in its place (`settleCutShort` goes on from there)
    if (asksUser(d, begun)) {
      if (accountKind) accountsBlocked = true;
      if (ABOUT[d.kind]) heldAbout.add(ABOUT[d.kind]!);
      if (!opts.accountsOnly) blocked ??= { seq: d.seq, what: describeDecision(d.kind, d.payload), files: [] };
      continue;
    }
    if (accountKind && accountsBlocked) continue;
    // a delete of a file imported again after it does nothing (see noteImportsAgain): settled, whatever waits before it
    const again = d.kind === "import.delete" && d.status === "waiting" ? superseded.get(d.seq) : undefined;
    if (again !== undefined && !opts.accountsOnly) {
      const what = describeDecision(d.kind, d.payload);
      const message = t("core.journal.notDeletedImportedAgain", { number: again });
      await repo.markDecision(db, d.id, { status: "applied", message, appliedAt: nowIso() });
      outcomes.push({ seq: d.seq, kind: d.kind, what, status: "applied", message });
      done += 1;
      continue;
    }
    if (opts.accountsOnly && !accountKind) continue;
    // past the first decision still waiting, only the account decisions go on (in their order)
    const about = ABOUT[d.kind];
    if (blocked && !accountKind && !(NAMES_NOTHING.has(d.kind) && !heldAbout.has(about!))) {
      if (about) heldAbout.add(about);
      continue;
    }
    // read each time: a replayed import.delete takes a file away again
    const present = await presentFiles(db, waived);
    const missing: string[] = [];
    for (const sha of d.requires) if (!(await present(sha))) missing.push(sha);
    if (missing.length > 0 && d.status !== "waiting") continue;
    if (missing.length > 0) {
      // passed over, whether or not it is the first: a later one about the same thing stays behind it
      if (about) heldAbout.add(about);
      if (!blocked && !opts.accountsOnly) {
        const names = await fileNames(db);
        blocked = { seq: d.seq, what: describeDecision(d.kind, d.payload), files: missing.map((sha) => ({ sha256: sha, filename: names.get(sha) ?? sha.slice(0, 12) })) };
      }
      continue;
    }
    outcomes.push(await applyOne(db, d, all));
    done += 1;
  }
  return {
    applied: outcomes.filter((o) => o.status === "applied").length,
    failed: outcomes.filter((o) => o.status === "failed").length,
    waiting: (await repo.listDecisions(db)).filter((d) => d.status === "waiting").length,
    outcomes,
    blocked,
  };
}

/** Apply one waiting decision and mark it: applied, or could not apply with the reason. The same row; nothing is appended. */
async function applyOne(db: Db, d: DecisionRow, all: readonly DecisionRow[] = []): Promise<DecisionOutcome> {
  const def = actionOf(d.kind);
  const what = describeDecision(d.kind, d.payload);
  let message: string | null = null;
  let status: "applied" | "failed" = "failed";
  const payload = d.kind === "settings.save" ? settingsNotChosenSince(d, all) : chosenAgainSince(d, all) ? null : d.payload;
  const end = () => repo.endDecision(db, d.id, { status, message, appliedAt: status === "applied" ? nowIso() : null });
  if (!def || payload === null) {
    message = def ? t("core.journal.chosenAgainSince") : t("core.journal.unknownDecision", { kind: d.kind });
    if (def) status = "applied";
    const [mark, letGo] = end();
    await db.batch([mark!, letGo!]);
  } else {
    // marked first: closed while it applies, the app finds what it had written and takes it back
    await repo.beginDecision(db, d.id);
    try {
      await wholeOrNothing(db, d.id, (w) => def.apply(w, payload, contextAt(d.recordedAt, true)), {
        done: () => ((status = "applied"), end()),
        failed: (e) => {
          message = e instanceof Error ? e.message : String(e);
          // nothing left to act on is the decision's end, not a failure
          status = e instanceof NoLongerNeeded ? "applied" : "failed";
          return end();
        },
      });
    } catch (e) {
      // left half made, it stays `applying` to be taken back, and nothing after it is applied over it
      if (e instanceof NotTakenBack) throw e;
    }
  }
  return { seq: d.seq, kind: d.kind, what, status, message };
}

/**
 * Apply the waiting decisions whose files are all imported, in their original order (see `replay`). The caller holds the ledger
 * lock: the import page inside its commit, Load setup around it.
 */
export function replayWaiting(db: Db): Promise<ReplayResult> {
  // held back by a folder run: only the account decisions
  if ((deferredRuns.get(db) ?? 0) > 0) return exclusive(db, () => replay(db, { accountsOnly: true }));
  return exclusive(db, () => replay(db));
}

const deferredRuns = new WeakMap<Db, number>();

/**
 * Hold every replay back while work that runs the app's own steps at its end is under way (a folder run): a price fetch
 * between its files must not replay a decision about a link or other side those steps have not made yet. Returns the release;
 * the caller replays once after its steps.
 */
export function deferReplays(db: Db): () => void {
  deferredRuns.set(db, (deferredRuns.get(db) ?? 0) + 1);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    deferredRuns.set(db, Math.max(0, (deferredRuns.get(db) ?? 1) - 1));
  };
}

/**
 * After an import commits: the decisions it lets through. The import page calls this once the import and everything that follows
 * it (links, reconstruction) is done, so a decision meets the ledger as it stood when the decision was made.
 */
export function afterImportCommitted(db: Db, opts: { accountsOnly?: boolean } = {}): Promise<ReplayResult> {
  return opts.accountsOnly ? exclusive(db, () => replay(db, { accountsOnly: true })) : replayWaiting(db);
}

/**
 * Loading a setup: stored as waiting, then replayed as far as the files already imported allow. The caller holds the ledger lock.
 *
 * `rebuild`: a rebuild's own decisions, put back after its wipe. What was decided since the wipe (the app was closed in between,
 * opened and used) is newer than all of them and is numbered after them; `note` is written in the same step as they are, so a
 * run cut short right here knows they are in.
 */
export function loadDecisions(
  db: Db,
  decisions: readonly { seq: number; kind: string; payload: Payload; requires: string[]; recordedAt: IsoTimestamp }[],
  files: readonly RequiredFile[],
  rebuild?: { note: { key: string; value: unknown } | null },
): Promise<ReplayResult> {
  return exclusive(db, async () => {
    const n = await repo.countDecisions(db);
    if (n > 0 && !rebuild) throw new Error(t("core.journal.alreadyHasDecisions", { count: n }));
    await rememberFileInfo(db, Object.fromEntries(files.map(({ sha256, ...f }) => [sha256, f])));
    await repo.insertDecisions(db, decisions.map((d) => ({ ...d, status: "waiting" as const })), { before: n > 0, note: rebuild?.note ?? null });
    return replay(db);
  });
}

/**
 * What the user says of a decision an earlier build was closed in the middle of (`asksUser`): it is there (it is marked applied),
 * or it is not (it is applied now). Then what waited behind it goes on.
 */
export function settleCutShort(db: Db, seq: number, isThere: boolean): Promise<DecisionOutcome> {
  return withLedgerLock(db, () =>
    exclusive(db, async () => {
      const all = await repo.listDecisions(db);
      const d = all.find((x) => x.seq === seq);
      if (!d || d.status !== "applying") throw new Error(t("core.journal.notCutShort"));
      let outcome: DecisionOutcome;
      if (isThere) {
        await repo.markDecision(db, d.id, { status: "applied", message: null, appliedAt: nowIso() });
        outcome = { seq: d.seq, kind: d.kind, what: describeDecision(d.kind, d.payload), status: "applied", message: null };
      } else outcome = await applyOne(db, d, all);
      await replay(db, { accountsOnly: (deferredRuns.get(db) ?? 0) > 0 });
      return outcome;
    }),
  );
}

export interface SetupStatus {
  total: number;
  applied: number;
  waiting: number;
  /** The files the waiting decisions need, in the order they are first needed. */
  waitingFor: RequiredFile[];
  /**
   * Waiting though every statement they need is in: the app closed before it came to them. None while one is `cutShort`:
   * they wait for that answer, and go on by themselves after it.
   */
  ready: number;
  /** The app closed while they were being applied, and nothing says what they had written (`asksUser`): the user says whether each is there. */
  cutShort: { seq: number; what: string }[];
  failed: { seq: number; what: string; message: string }[];
  /** Applied with a note: what they were about was no longer there. Shown so nothing goes silently. */
  notNeeded: { seq: number; what: string; message: string }[];
}

/** What Settings → Setup shows. */
export function setupStatus(db: Db): Promise<SetupStatus> {
  // in its turn, so a decision being applied right now is not read as one cut short
  return exclusive(db, () => readSetupStatus(db));
}

async function readSetupStatus(db: Db): Promise<SetupStatus> {
  const all = await repo.listDecisions(db);
  const present = await presentFiles(db, waivedFiles(all));
  const names = await fileNames(db);
  const begun = await repo.begunDecisions(db);
  const waitingFor = new Map<string, RequiredFile>();
  const cutShort = all.filter((d) => asksUser(d, begun));
  let ready = 0;
  for (const d of all) {
    if (d.status !== "waiting" && (d.status !== "applying" || asksUser(d, begun))) continue;
    let whole = true;
    for (const sha of d.requires) {
      if (await present(sha)) continue;
      whole = false;
      if (d.status === "waiting" && !waitingFor.has(sha)) waitingFor.set(sha, { sha256: sha, filename: names.get(sha) ?? sha.slice(0, 12) });
    }
    if (whole) ready += 1;
  }
  return {
    total: all.length,
    applied: all.filter((d) => d.status === "applied").length,
    waiting: all.filter((d) => d.status === "waiting").length,
    waitingFor: [...waitingFor.values()],
    ready: waitingFor.size === 0 && cutShort.length === 0 ? ready : 0,
    cutShort: cutShort.map((d) => ({ seq: d.seq, what: describeDecision(d.kind, d.payload) })),
    failed: all.filter((d) => d.status === "failed").map((d) => ({ seq: d.seq, what: describeDecision(d.kind, d.payload), message: d.message ?? "" })),
    notNeeded: all.filter((d) => d.status === "applied" && d.message).map((d) => ({ seq: d.seq, what: describeDecision(d.kind, d.payload), message: d.message ?? "" })),
  };
}

/** Every required file's name, and what it was imported as (source, account, period), for the setup file. */
export async function requiredFileNames(db: Db, shas: Iterable<string>): Promise<RequiredFile[]> {
  const names = await fileNames(db);
  const info = await rememberedFileInfo(db);
  // a file whose source, account and period were never remembered (required by decisions loaded from an older setup) but which
  // is imported now: read from its import, so the setup saved now knows a re-download of it
  const batches = await importedStatementBatches(db);
  const out: RequiredFile[] = [];
  for (const sha of [...new Set(shas)].sort()) {
    const known = info[sha];
    const b = batches.get(sha);
    const fromImport = (!known?.source || !known.account || !known.period) && b ? (await statementFilesOf(db, [b]))[sha] : undefined;
    out.push({ sha256: sha, filename: names.get(sha) ?? sha.slice(0, 12), ...(fromImport ?? {}), ...(known ?? {}), ...(fromImport ? { filename: names.get(sha) ?? fromImport.filename } : {}) });
  }
  return out;
}
