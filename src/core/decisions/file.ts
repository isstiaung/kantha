// The setup file: the journal, saved by Settings → Setup and loaded after Start over. Each decision keeps its seq, kind,
// payload, the statement files it requires and when it was made; `files` names every required file for display.

import type { Db } from "@/core/db/drizzle";
import { isIsoDate, nowIso, type IsoTimestamp } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { isActionKind } from "./actions";
import { loadDecisions, noteImportsAgainNow, requiredFileNames, type ReplayResult, type RequiredFile } from "./journal";
import type { AccountRef } from "./refs";
import type { Payload } from "./registry";

export const SETUP_KIND = "kantha-setup";
export const SETUP_VERSION = 1;

export interface SetupDecision {
  seq: number;
  kind: string;
  payload: Payload;
  requires: string[];
  recordedAt: IsoTimestamp;
}

export interface SetupFile {
  kind: typeof SETUP_KIND;
  version: typeof SETUP_VERSION;
  savedAt: IsoTimestamp;
  decisions: SetupDecision[];
  files: RequiredFile[];
}

/** The journal as a setup file. */
export async function buildSetup(db: Db): Promise<SetupFile> {
  // a file imported again since its import was deleted is in the journal before it is saved
  await noteImportsAgainNow(db);
  const decisions = (await repo.listDecisions(db)).map((d) => ({ seq: d.seq, kind: d.kind, payload: d.payload as Payload, requires: d.requires, recordedAt: d.recordedAt }));
  return { kind: SETUP_KIND, version: SETUP_VERSION, savedAt: nowIso(), decisions, files: await requiredFileNames(db, decisions.flatMap((d) => d.requires)) };
}

export async function serialiseSetup(db: Db): Promise<string> {
  return `${JSON.stringify(await buildSetup(db), null, 2)}\n`;
}

const SHA256 = /^[0-9a-f]{64}$/;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isTimestamp = (v: unknown): v is string => typeof v === "string" && isIsoDate(v.slice(0, 10)) && !Number.isNaN(Date.parse(v));

function onlyKeys(o: Record<string, unknown>, allowed: readonly string[], where: string): void {
  const extra = Object.keys(o).filter((k) => !allowed.includes(k));
  if (extra.length > 0) throw new Error(`${where} has fields a setup file does not have: ${extra.join(", ")}`);
}

/** A setup file's text, checked field by field; any fault is an error that says where. */
export function parseSetup(text: string): SetupFile {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (e) {
    throw new Error(`Not a setup file: it is not JSON (${e instanceof Error ? e.message : String(e)})`);
  }
  if (!isObject(v) || v.kind !== SETUP_KIND) throw new Error("Not a setup file: it does not say it is a kantha setup");
  if (v.version !== SETUP_VERSION) throw new Error(`This setup file is version ${String(v.version)}; this app reads version ${SETUP_VERSION}`);
  onlyKeys(v, ["kind", "version", "savedAt", "decisions", "files"], "The setup file");
  if (!isTimestamp(v.savedAt)) throw new Error("The setup file has no valid savedAt time");
  if (!Array.isArray(v.files)) throw new Error("The setup file has no list of files");
  const files: RequiredFile[] = [];
  const named = new Set<string>();
  v.files.forEach((f, i) => {
    const where = `File ${i + 1}`;
    if (!isObject(f)) throw new Error(`${where} is not a file entry`);
    onlyKeys(f, ["sha256", "filename", "source", "account", "period"], where);
    if (typeof f.sha256 !== "string" || !SHA256.test(f.sha256)) throw new Error(`${where} has no valid SHA-256`);
    if (typeof f.filename !== "string" || f.filename.trim() === "") throw new Error(`${where} has no file name`);
    if (named.has(f.sha256)) throw new Error(`${where} names a file listed before it`);
    named.add(f.sha256);
    const file: RequiredFile = { sha256: f.sha256, filename: f.filename };
    // what it was imported as (optional: a file saved before these were kept has only its name)
    if (f.source !== undefined) {
      if (typeof f.source !== "string" || f.source.trim() === "") throw new Error(`${where} has an invalid source`);
      file.source = f.source;
    }
    if (f.account !== undefined) {
      const a = f.account;
      if (!isObject(a) || !["institution", "name", "type", "currency"].every((k) => typeof a[k] === "string") || (a.last4 !== undefined && typeof a.last4 !== "string") || (a.n !== undefined && (typeof a.n !== "number" || !Number.isInteger(a.n) || a.n < 0))) throw new Error(`${where} has an invalid account`);
      onlyKeys(a, ["institution", "name", "type", "currency", "last4", "n"], `${where}'s account`);
      file.account = a as unknown as AccountRef;
    }
    if (f.period !== undefined) {
      const p = f.period;
      if (!isObject(p) || typeof p.from !== "string" || typeof p.to !== "string" || !isIsoDate(p.from) || !isIsoDate(p.to) || p.from > p.to) throw new Error(`${where} has an invalid period`);
      file.period = { from: p.from, to: p.to };
    }
    files.push(file);
  });
  if (!Array.isArray(v.decisions)) throw new Error("The setup file has no list of decisions");
  const decisions: SetupDecision[] = [];
  let lastSeq = 0;
  v.decisions.forEach((d, i) => {
    let where = `Decision ${i + 1}`;
    if (!isObject(d)) throw new Error(`${where} is not a decision`);
    if (typeof d.seq !== "number" || !Number.isInteger(d.seq) || d.seq < 1) throw new Error(`${where} has no valid seq number`);
    where = `Decision ${d.seq}`;
    if (d.seq <= lastSeq) throw new Error(`${where} comes after decision ${lastSeq}: decisions must be in increasing order`);
    lastSeq = d.seq;
    onlyKeys(d, ["seq", "kind", "payload", "requires", "recordedAt"], where);
    if (typeof d.kind !== "string" || !isActionKind(d.kind)) throw new Error(`${where} is of a kind this app does not know: ${String(d.kind)}`);
    if (!isObject(d.payload)) throw new Error(`${where} has no payload`);
    if (!Array.isArray(d.requires) || !d.requires.every((s): s is string => typeof s === "string" && SHA256.test(s))) throw new Error(`${where} has an invalid list of required files`);
    const unnamed = d.requires.filter((s) => !named.has(s));
    if (unnamed.length > 0) throw new Error(`${where} requires a file the setup file does not name (${unnamed[0]!.slice(0, 12)}…)`);
    if (!isTimestamp(d.recordedAt)) throw new Error(`${where} has no valid recordedAt time`);
    decisions.push({ seq: d.seq, kind: d.kind, payload: d.payload as Payload, requires: [...d.requires], recordedAt: d.recordedAt });
  });
  return { kind: SETUP_KIND, version: SETUP_VERSION, savedAt: v.savedAt, decisions, files };
}

/**
 * Load a setup into a database with no decisions yet (right after Start over): every decision is stored as waiting, then those
 * whose files are already imported apply, in order, up to the first that waits. The rest follow as their files are imported.
 */
export function loadSetup(db: Db, setup: SetupFile): Promise<ReplayResult> {
  return loadDecisions(db, setup.decisions, setup.files);
}
