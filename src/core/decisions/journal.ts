// The journal: a click performs an action and appends it; a replay applies the waiting ones in their original order, each
// once every statement file it requires is imported again, and stops at the first whose files are not all back.

import type { Db } from "@/core/db/drizzle";
import type { DecisionRow } from "@/core/db/schema";
import { withLedgerLock } from "@/core/ledgerLock";
import { localDate, nowIso, type IsoTimestamp } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { ACTIONS, isActionKind, type ActionKind, type Actions } from "./actions";
import type { AnyAction, ApplyContext, InputOf, Payload, ResultOf } from "./registry";
import { importedStatementFiles } from "./statements";

/**
 * One at a time per database: a replay and a click never interleave, and two clicks never take one seq. Always taken inside the
 * ledger lock when both are held (a click on a ledger action takes the ledger lock first; a replay runs where its caller holds
 * it), so the two locks are never waited for in opposite orders.
 */
const queues = new WeakMap<Db, Promise<unknown>>();
export function exclusive<T>(db: Db, fn: () => Promise<T>): Promise<T> {
  const prev = queues.get(db) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  queues.set(db, next.catch(() => undefined));
  return next;
}

const contextAt = (recordedAt: IsoTimestamp, replay: boolean): ApplyContext => ({ recordedAt, today: localDate(new Date(recordedAt)), replay });

const actionOf = (kind: string): AnyAction | undefined => (isActionKind(kind) ? (ACTIONS[kind] as AnyAction) : undefined);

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
 */
export function perform<K extends ActionKind>(db: Db, kind: K, input: InputOf<Actions[K]>): Promise<ResultOf<Actions[K]>> {
  const def = ACTIONS[kind] as AnyAction;
  const run = () => exclusive(db, async () => {
    const prepared: unknown = def.prepare ? await def.prepare(db, input) : input;
    const payload = JSON.parse(JSON.stringify(prepared)) as Payload;
    const files = await importedStatementFiles(db);
    const recordedAt = nowIso();
    const result = (await def.apply(db, payload, contextAt(recordedAt, false))) as ResultOf<Actions[K]>;
    await repo.rememberDecisionFiles(db, Object.fromEntries(files));
    await repo.appendDecision(db, { kind, payload, requires: [...files.keys()], recordedAt, status: "applied", appliedAt: nowIso() });
    return result;
  });
  return def.ledger ? withLedgerLock(db, run) : run();
}

export interface DecisionOutcome {
  seq: number;
  kind: string;
  what: string;
  status: "applied" | "failed";
  message: string | null;
}

export interface RequiredFile {
  sha256: string;
  filename: string;
}

export interface ReplayResult {
  applied: number;
  failed: number;
  /** Still waiting after this run. */
  waiting: number;
  outcomes: DecisionOutcome[];
  /** The first decision still waiting, and the files it waits for. */
  blocked: { seq: number; what: string; files: RequiredFile[] } | null;
}

/** File names for display: the imports there are now, else the names remembered when the decision was made or loaded. */
async function fileNames(db: Db): Promise<Map<string, string>> {
  const out = new Map(Object.entries(await repo.decisionFileNames(db)));
  for (const b of await repo.listImportBatches(db)) out.set(b.sha256, b.filename);
  return out;
}

async function replay(db: Db): Promise<ReplayResult> {
  const waiting = (await repo.listDecisions(db)).filter((d) => d.status === "waiting");
  const outcomes: DecisionOutcome[] = [];
  let blocked: ReplayResult["blocked"] = null;
  let done = 0;
  for (const d of waiting) {
    // read each time: a replayed import.delete takes a file away again
    const imported = new Set((await repo.listImportBatches(db)).map((b) => b.sha256));
    const missing = d.requires.filter((sha) => !imported.has(sha));
    if (missing.length > 0) {
      const names = await fileNames(db);
      blocked = { seq: d.seq, what: describeDecision(d.kind, d.payload), files: missing.map((sha) => ({ sha256: sha, filename: names.get(sha) ?? sha.slice(0, 12) })) };
      break;
    }
    outcomes.push(await applyOne(db, d));
    done += 1;
  }
  return {
    applied: outcomes.filter((o) => o.status === "applied").length,
    failed: outcomes.filter((o) => o.status === "failed").length,
    waiting: waiting.length - done,
    outcomes,
    blocked,
  };
}

/** Apply one waiting decision and mark it: applied, or could not apply with the reason. The same row; nothing is appended. */
async function applyOne(db: Db, d: DecisionRow): Promise<DecisionOutcome> {
  const def = actionOf(d.kind);
  const what = describeDecision(d.kind, d.payload);
  let message: string | null = null;
  if (!def) message = `This app does not know the decision "${d.kind}"`;
  else {
    try {
      await def.apply(db, d.payload, contextAt(d.recordedAt, true));
    } catch (e) {
      message = e instanceof Error ? e.message : String(e);
    }
  }
  const status = message === null ? "applied" : "failed";
  await repo.markDecision(db, d.id, { status, message, appliedAt: status === "applied" ? nowIso() : null });
  return { seq: d.seq, kind: d.kind, what, status, message };
}

/**
 * Apply the waiting decisions whose files are all imported, in their original order (see `replay`). The caller holds the ledger
 * lock: the import page inside its commit, Load setup around it.
 */
export function replayWaiting(db: Db): Promise<ReplayResult> {
  return exclusive(db, () => replay(db));
}

/**
 * After an import commits: the decisions it lets through. The import page calls this once the import and everything that follows
 * it (links, reconstruction) is done, so a decision meets the ledger as it stood when the decision was made.
 */
export function afterImportCommitted(db: Db): Promise<ReplayResult> {
  return replayWaiting(db);
}

/** Loading a setup: stored as waiting, then replayed as far as the files already imported allow. The caller holds the ledger lock. */
export function loadDecisions(
  db: Db,
  decisions: readonly { seq: number; kind: string; payload: Payload; requires: string[]; recordedAt: IsoTimestamp }[],
  files: readonly RequiredFile[],
): Promise<ReplayResult> {
  return exclusive(db, async () => {
    const n = await repo.countDecisions(db);
    if (n > 0) throw new Error(`This database already has ${n} decision${n === 1 ? "" : "s"}. A setup loads only into a database with none, right after Start over.`);
    await repo.rememberDecisionFiles(db, Object.fromEntries(files.map((f) => [f.sha256, f.filename])));
    await repo.insertDecisions(db, decisions.map((d) => ({ ...d, status: "waiting" as const })));
    return replay(db);
  });
}

export interface SetupStatus {
  total: number;
  applied: number;
  waiting: number;
  /** The files the waiting decisions need, in the order they are first needed. */
  waitingFor: RequiredFile[];
  failed: { seq: number; what: string; message: string }[];
}

/** What Settings → Setup shows. */
export async function setupStatus(db: Db): Promise<SetupStatus> {
  const all = await repo.listDecisions(db);
  const imported = new Set((await repo.listImportBatches(db)).map((b) => b.sha256));
  const names = await fileNames(db);
  const waitingFor = new Map<string, RequiredFile>();
  for (const d of all) {
    if (d.status !== "waiting") continue;
    for (const sha of d.requires) if (!imported.has(sha) && !waitingFor.has(sha)) waitingFor.set(sha, { sha256: sha, filename: names.get(sha) ?? sha.slice(0, 12) });
  }
  return {
    total: all.length,
    applied: all.filter((d) => d.status === "applied").length,
    waiting: all.filter((d) => d.status === "waiting").length,
    waitingFor: [...waitingFor.values()],
    failed: all.filter((d) => d.status === "failed").map((d) => ({ seq: d.seq, what: describeDecision(d.kind, d.payload), message: d.message ?? "" })),
  };
}

/** Every required file's name, for the setup file. */
export async function requiredFileNames(db: Db, shas: Iterable<string>): Promise<RequiredFile[]> {
  const names = await fileNames(db);
  return [...new Set(shas)].sort().map((sha) => ({ sha256: sha, filename: names.get(sha) ?? sha.slice(0, 12) }));
}
