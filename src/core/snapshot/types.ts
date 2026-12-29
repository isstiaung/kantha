// A results snapshot: what the app computes from its data on a date, written to a file outside the database so a
// Start over can be checked against it. Pure types and (de)serialisation: no DB, no Tauri, no DOM.
//
// Every key is stable across a rebuild. Internal ids are fresh after Start over, so a snapshot never carries one: an account
// is `${institution} · ${name}`, an instrument its ISIN or `${kind}:${symbol ?? name}`. Money and quantities are exact
// Decimal strings (toFixed, full precision), so nothing is rounded away.

import type { IsoDate, IsoTimestamp } from "@/core/model/dates";
import { t, type StringKey } from "@/strings";

export const SNAPSHOT_KIND = "kantha.results-snapshot";
/**
 * What the figures of a file mean. A file of an earlier version is compared with results worked out as that version did
 * (`buildSnapshot`), so that a rule changed since does not show as a difference in the data.
 * 1: what FDs and RDs paid over what was put in, and what NPS units that left had gained, are in the realised gain.
 * 2: FDs' and RDs' is interest, in the income; NPS units' is a figure of its own.
 */
export const SNAPSHOT_VERSION = 2;

/** A figure: an exact Decimal string, a count, a flag, a date or a word; null when there is none. */
export type SnapshotValue = string | number | boolean | null;
/** One line of a section: field → figure. */
export type SnapshotRecord = Record<string, SnapshotValue>;
/** stable key → line. */
export type SnapshotSection = Record<string, SnapshotRecord>;

/** The sections in the order they are compared and shown. */
export const SECTION_IDS = [
  "accounts",
  "ledger",
  "handRows",
  "balances",
  "holdings",
  "realised",
  "income",
  "netWorth",
  "netWorthByClass",
  "reconcile",
  "transfers",
  "settle",
  "instruments",
  "manualValues",
  "fundEvents",
  "settings",
] as const;
export type SectionId = (typeof SECTION_IDS)[number];

const SECTION_LABEL_KEYS: Record<SectionId, StringKey> = {
  accounts: "settings.check.sections.accounts",
  ledger: "settings.check.sections.ledger",
  handRows: "settings.check.sections.handRows",
  balances: "settings.check.sections.balances",
  holdings: "settings.check.sections.holdings",
  realised: "settings.check.sections.realised",
  income: "settings.check.sections.income",
  netWorth: "settings.check.sections.netWorth",
  netWorthByClass: "settings.check.sections.netWorthByClass",
  reconcile: "settings.check.sections.reconcile",
  transfers: "settings.check.sections.transfers",
  settle: "settings.check.sections.settle",
  instruments: "settings.check.sections.instruments",
  manualValues: "settings.check.sections.manualValues",
  fundEvents: "settings.check.sections.fundEvents",
  settings: "settings.check.sections.settings",
};

/** A section's name as the pages show it: read from the catalog each time it is asked for (the language is set after modules load). */
export const SECTION_LABELS: Record<SectionId, string> = (() => {
  const out = {} as Record<SectionId, string>;
  for (const id of SECTION_IDS) Object.defineProperty(out, id, { enumerable: true, get: () => t(SECTION_LABEL_KEYS[id]) });
  return out;
})();

export interface ResultsSnapshot {
  kind: typeof SNAPSHOT_KIND;
  version: number;
  /** The date every figure is computed as of: rows dated after it are left out. */
  asOf: IsoDate;
  /** When the file was written. Not compared. */
  createdAt: IsoTimestamp;
  /** A section missing here was not computed by the build that wrote the file; it is not compared. */
  sections: Partial<Record<SectionId, SnapshotSection>>;
}

export type DifferenceChange = "added" | "removed" | "changed";

export interface SnapshotDifference {
  section: SectionId;
  key: string;
  /** Null when the whole line was added or removed; `before` / `after` then hold the line. */
  field: string | null;
  before: SnapshotValue | SnapshotRecord;
  after: SnapshotValue | SnapshotRecord;
  change: DifferenceChange;
}

/** Code-unit order: the same on every machine and locale. */
export function compareKeys(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The snapshot as a file: two-space JSON with every object's keys sorted, so two files compare line by line too. */
export function serializeSnapshot(s: ResultsSnapshot): string {
  return `${JSON.stringify(sortDeep(s), null, 2)}\n`;
}

function sortDeep(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(sortDeep);
  if (v !== null && typeof v === "object") {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(v as Record<string, unknown>).sort(compareKeys)) out[k] = sortDeep((v as Record<string, unknown>)[k]);
    return out;
  }
  return v;
}

/** Read a snapshot file. Throws a plain sentence when the file is not one. */
export function parseSnapshot(text: string): ResultsSnapshot {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw new Error(t("settings.check.errors.notExport"));
  }
  const o = raw as Partial<ResultsSnapshot> | null;
  if (!o || typeof o !== "object" || o.kind !== SNAPSHOT_KIND) throw new Error(t("settings.check.errors.notExport"));
  if (typeof o.version !== "number" || o.version > SNAPSHOT_VERSION) throw new Error(t("settings.check.errors.newer", { version: String(o.version) }));
  if (typeof o.asOf !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(o.asOf)) throw new Error(t("settings.check.errors.noDate"));
  if (!o.sections || typeof o.sections !== "object") throw new Error(t("settings.check.errors.noSections"));
  const sections: ResultsSnapshot["sections"] = {};
  for (const id of SECTION_IDS) {
    const sec = (o.sections as Record<string, unknown>)[id];
    if (sec === undefined) continue;
    if (!sec || typeof sec !== "object" || Array.isArray(sec)) throw new Error(t("settings.check.errors.damaged", { section: SECTION_LABELS[id] }));
    sections[id] = sec as SnapshotSection;
  }
  return { kind: SNAPSHOT_KIND, version: o.version, asOf: o.asOf, createdAt: typeof o.createdAt === "string" ? o.createdAt : "", sections };
}

/** How many lines a snapshot holds, over every section. */
export function lineCount(s: ResultsSnapshot): number {
  let n = 0;
  for (const id of SECTION_IDS) n += Object.keys(s.sections[id] ?? {}).length;
  return n;
}
