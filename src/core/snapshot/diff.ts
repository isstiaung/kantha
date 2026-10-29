// Compare two results snapshots: every line added, removed or changed, section by section, in a stable order.
// Pure TS: no DB, no Tauri, no DOM.

import { Decimal } from "@/core/model/decimal";
import { SECTION_IDS, compareKeys, type ResultsSnapshot, type SectionId, type SnapshotDifference, type SnapshotRecord, type SnapshotValue } from "./types";

const DECIMAL_RE = /^-?\d+(\.\d+)?$/;

/** Two figures agree when they are the same, or the same number written differently ("1.50" and "1.5"). Nothing is rounded. */
export function sameValue(a: SnapshotValue | undefined, b: SnapshotValue | undefined): boolean {
  if (a === b) return true;
  if (typeof a === "string" && typeof b === "string" && DECIMAL_RE.test(a) && DECIMAL_RE.test(b)) return new Decimal(a).eq(b);
  return false;
}

/**
 * Every difference between `before` (the saved snapshot) and `after` (rebuilt from the current data), ordered by section
 * (SECTION_IDS), then key, then field. A section either snapshot lacks was not computed by the build that wrote it, so it is
 * not compared (see `sectionsNotCompared`).
 */
export function diffSnapshots(before: ResultsSnapshot, after: ResultsSnapshot): SnapshotDifference[] {
  const out: SnapshotDifference[] = [];
  for (const section of SECTION_IDS) {
    const b = before.sections[section];
    const a = after.sections[section];
    if (b === undefined || a === undefined) continue;
    const keys = [...new Set([...Object.keys(b), ...Object.keys(a)])].sort(compareKeys);
    for (const key of keys) {
      const lb = b[key];
      const la = a[key];
      if (lb === undefined && la !== undefined) out.push({ section, key, field: null, before: null, after: la, change: "added" });
      else if (lb !== undefined && la === undefined) out.push({ section, key, field: null, before: lb, after: null, change: "removed" });
      else if (lb !== undefined && la !== undefined) out.push(...diffLine(section, key, lb, la));
    }
  }
  return out;
}

function diffLine(section: SectionId, key: string, b: SnapshotRecord, a: SnapshotRecord): SnapshotDifference[] {
  const out: SnapshotDifference[] = [];
  for (const field of [...new Set([...Object.keys(b), ...Object.keys(a)])].sort(compareKeys)) {
    const vb = b[field];
    const va = a[field];
    if (sameValue(vb, va)) continue;
    const change = vb === undefined ? "added" : va === undefined ? "removed" : "changed";
    out.push({ section, key, field, before: vb ?? null, after: va ?? null, change });
  }
  return out;
}

/** Sections one snapshot has and the other does not (written by a build that did not compute them). */
export function sectionsNotCompared(before: ResultsSnapshot, after: ResultsSnapshot): SectionId[] {
  return SECTION_IDS.filter((id) => (before.sections[id] === undefined) !== (after.sections[id] === undefined));
}

/** The differences grouped by section, in section order, each with its count. */
export function groupDifferences(diffs: readonly SnapshotDifference[]): { section: SectionId; differences: SnapshotDifference[] }[] {
  const by = new Map<SectionId, SnapshotDifference[]>();
  for (const d of diffs) {
    const list = by.get(d.section);
    if (list) list.push(d);
    else by.set(d.section, [d]);
  }
  return SECTION_IDS.filter((id) => by.has(id)).map((section) => ({ section, differences: by.get(section)! }));
}
