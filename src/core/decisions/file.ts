// The setup file: the journal, saved by Settings → Setup and loaded after Start over. Each decision keeps its seq, kind,
// payload, the statement files it requires and when it was made; `files` names every required file for display.

import type { Db } from "@/core/db/drizzle";
import { isIsoDate, nowIso, type IsoTimestamp } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { t } from "@/strings";
import { AddOnMissing, unknownKindsNamed } from "@/core/model/known";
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

/** `said` words the fault: it is given the fields that are not a setup file's, as the file writes them. */
function onlyKeys(o: Record<string, unknown>, allowed: readonly string[], said: (fields: string) => string): void {
  const extra = Object.keys(o).filter((k) => !allowed.includes(k));
  if (extra.length > 0) throw new Error(said(extra.join(", ")));
}

/** A setup file's text, checked field by field; any fault is an error that says where. */
export function parseSetup(text: string): SetupFile {
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch (e) {
    throw new Error(t("core.setup.notJson", { reason: e instanceof Error ? e.message : String(e) }));
  }
  if (!isObject(v) || v.kind !== SETUP_KIND) throw new Error(t("core.setup.notSetup"));
  if (v.version !== SETUP_VERSION) throw new Error(t("core.setup.version", { version: String(v.version), reads: SETUP_VERSION }));
  onlyKeys(v, ["kind", "version", "savedAt", "decisions", "files"], (fields) => t("core.setup.extraFields.top", { fields }));
  if (!isTimestamp(v.savedAt)) throw new Error(t("core.setup.noSavedTime"));
  if (!Array.isArray(v.files)) throw new Error(t("core.setup.noFiles"));
  const files: RequiredFile[] = [];
  const named = new Set<string>();
  v.files.forEach((f, i) => {
    const number = i + 1;
    if (!isObject(f)) throw new Error(t("core.setup.file.notEntry", { number }));
    onlyKeys(f, ["sha256", "filename", "source", "account", "period"], (fields) => t("core.setup.extraFields.file", { number, fields }));
    if (typeof f.sha256 !== "string" || !SHA256.test(f.sha256)) throw new Error(t("core.setup.file.noFingerprint", { number }));
    if (typeof f.filename !== "string" || f.filename.trim() === "") throw new Error(t("core.setup.file.noName", { number }));
    if (named.has(f.sha256)) throw new Error(t("core.setup.file.repeated", { number }));
    named.add(f.sha256);
    const file: RequiredFile = { sha256: f.sha256, filename: f.filename };
    // what it was imported as (optional: a file saved before these were kept has only its name)
    if (f.source !== undefined) {
      if (typeof f.source !== "string" || f.source.trim() === "") throw new Error(t("core.setup.file.badReader", { number }));
      file.source = f.source;
    }
    if (f.account !== undefined) {
      const a = f.account;
      if (!isObject(a) || !["institution", "name", "type", "currency"].every((k) => typeof a[k] === "string") || (a.last4 !== undefined && typeof a.last4 !== "string") || (a.n !== undefined && (typeof a.n !== "number" || !Number.isInteger(a.n) || a.n < 0))) throw new Error(t("core.setup.file.badAccount", { number }));
      onlyKeys(a, ["institution", "name", "type", "currency", "last4", "n"], (fields) => t("core.setup.extraFields.fileAccount", { number, fields }));
      file.account = a as unknown as AccountRef;
    }
    if (f.period !== undefined) {
      const p = f.period;
      if (!isObject(p) || typeof p.from !== "string" || typeof p.to !== "string" || !isIsoDate(p.from) || !isIsoDate(p.to) || p.from > p.to) throw new Error(t("core.setup.file.badPeriod", { number }));
      file.period = { from: p.from, to: p.to };
    }
    files.push(file);
  });
  if (!Array.isArray(v.decisions)) throw new Error(t("core.setup.noDecisions"));
  // refused whole: loaded in part it would lose what this copy cannot hold. Before the decisions are read: one of an add-on's own is not known here either
  const unknown = unknownKindsNamed([files, v.decisions]);
  if (unknown.length > 0) throw new AddOnMissing(unknown);
  const decisions: SetupDecision[] = [];
  let lastSeq = 0;
  v.decisions.forEach((d, i) => {
    // a decision is named by its place in the file until its own number is read, then by that
    if (!isObject(d)) throw new Error(t("core.setup.decision.notDecision", { number: i + 1 }));
    if (typeof d.seq !== "number" || !Number.isInteger(d.seq) || d.seq < 1) throw new Error(t("core.setup.decision.noNumber", { number: i + 1 }));
    const number = d.seq;
    if (d.seq <= lastSeq) throw new Error(t("core.setup.decision.outOfOrder", { number, previous: lastSeq }));
    lastSeq = d.seq;
    onlyKeys(d, ["seq", "kind", "payload", "requires", "recordedAt"], (fields) => t("core.setup.extraFields.decision", { number, fields }));
    if (typeof d.kind !== "string" || !isActionKind(d.kind)) throw new Error(t("core.setup.decision.unknownKind", { number, kind: String(d.kind) }));
    if (!isObject(d.payload)) throw new Error(t("core.setup.decision.noContent", { number }));
    if (!Array.isArray(d.requires) || !d.requires.every((s): s is string => typeof s === "string" && SHA256.test(s))) throw new Error(t("core.setup.decision.badRequires", { number }));
    const unnamed = d.requires.filter((s) => !named.has(s));
    if (unnamed.length > 0) throw new Error(t("core.setup.decision.unnamedFile", { number, file: unnamed[0]!.slice(0, 12) }));
    if (!isTimestamp(d.recordedAt)) throw new Error(t("core.setup.decision.noTime", { number }));
    decisions.push({ seq: d.seq, kind: d.kind, payload: d.payload as Payload, requires: [...d.requires], recordedAt: d.recordedAt });
  });
  return { kind: SETUP_KIND, version: SETUP_VERSION, savedAt: v.savedAt, decisions, files };
}

/**
 * Load a setup into a database with no decisions yet (right after Start over): every decision is stored as waiting, then those
 * whose files are already imported apply, in order, up to the first that waits. The rest follow as their files are imported.
 * `rebuild`: see `loadDecisions`.
 */
export function loadSetup(db: Db, setup: SetupFile, rebuild?: { note: { key: string; value: unknown } | null }): Promise<ReplayResult> {
  return loadDecisions(db, setup.decisions, setup.files, rebuild);
}
