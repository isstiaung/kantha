// The decisions journal: what src/core/decisions appends, replays and saves.

import { asc, count, eq, sql } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { decisions, type DecisionRow } from "@/core/db/schema";
import { getSetting, setSetting } from "./settings";
import { newId } from "./ids";

export type DecisionStatus = DecisionRow["status"];

export async function listDecisions(db: Db): Promise<DecisionRow[]> {
  return db.select().from(decisions).orderBy(asc(decisions.seq));
}

export async function countDecisions(db: Db): Promise<number> {
  const [{ n } = { n: 0 }] = await db.select({ n: count() }).from(decisions);
  return n;
}

/** Append one at the next seq; the number is taken inside the insert, so two appends never share one. */
export async function appendDecision(
  db: Db,
  d: { kind: string; payload: Record<string, unknown>; requires: string[]; recordedAt: string; status: DecisionStatus; message?: string | null; appliedAt?: string | null },
): Promise<DecisionRow> {
  const id = newId();
  await db.insert(decisions).values({
    id,
    seq: sql`(SELECT COALESCE(MAX(${decisions.seq}), 0) + 1 FROM ${decisions})`,
    kind: d.kind,
    payload: d.payload,
    requires: d.requires,
    recordedAt: d.recordedAt,
    status: d.status,
    message: d.message ?? null,
    appliedAt: d.appliedAt ?? null,
  });
  return (await db.query.decisions.findFirst({ where: eq(decisions.id, id) }))!;
}

/** A loaded journal, kept at its own seq numbers. */
export async function insertDecisions(
  db: Db,
  rows: readonly { seq: number; kind: string; payload: Record<string, unknown>; requires: string[]; recordedAt: string; status: DecisionStatus }[],
): Promise<void> {
  const CHUNK = 200;
  const inserts = [];
  for (let i = 0; i < rows.length; i += CHUNK) inserts.push(db.insert(decisions).values(rows.slice(i, i + CHUNK).map((r) => ({ ...r, id: newId(), message: null, appliedAt: null }))));
  const [first, ...rest] = inserts;
  // all or none: a journal loaded in part would read as the whole one
  if (first) await db.batch([first, ...rest]);
}

/** Takes back a decision that did not apply when it was made: nothing happened, so nothing is kept. */
export async function deleteDecision(db: Db, id: string): Promise<void> {
  await db.delete(decisions).where(eq(decisions.id, id));
}

export async function markDecision(db: Db, id: string, s: { status: DecisionStatus; message: string | null; appliedAt: string | null }): Promise<void> {
  await db.update(decisions).set(s).where(eq(decisions.id, id));
}

const FILE_NAMES = "decisions.files";

/** The name of every statement file a decision requires, by SHA-256, kept for display once the import itself is gone. */
export async function decisionFileNames(db: Db): Promise<Record<string, string>> {
  return (await getSetting<Record<string, string>>(db, FILE_NAMES)) ?? {};
}

export async function rememberDecisionFiles(db: Db, files: Readonly<Record<string, string>>): Promise<void> {
  const known = await decisionFileNames(db);
  const fresh = Object.entries(files).filter(([sha, name]) => known[sha] !== name);
  if (fresh.length > 0) await setSetting(db, FILE_NAMES, { ...known, ...Object.fromEntries(fresh) });
}
