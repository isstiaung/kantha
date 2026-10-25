import { and, asc, eq } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { targets, type Target } from "@/core/db/schema";
import type { Dec } from "@/core/model/decimal";
import type { TargetDimension } from "@/core/model/enums";

export async function listTargets(db: Db, dimension?: TargetDimension): Promise<Target[]> {
  const q = db.select().from(targets);
  const rows = dimension ? await q.where(eq(targets.dimension, dimension)).orderBy(asc(targets.key)) : await q.orderBy(asc(targets.dimension), asc(targets.key));
  return rows;
}

export async function upsertTarget(db: Db, t: { dimension: TargetDimension; key: string; targetPct: Dec }): Promise<void> {
  await db
    .insert(targets)
    .values(t)
    .onConflictDoUpdate({ target: [targets.dimension, targets.key], set: { targetPct: t.targetPct } });
}

export async function deleteTarget(db: Db, dimension: TargetDimension, key: string): Promise<void> {
  await db.delete(targets).where(and(eq(targets.dimension, dimension), eq(targets.key, key)));
}

/** Replace every target of one dimension with `rows` (keys absent from `rows` are removed). */
export async function replaceTargets(db: Db, dimension: TargetDimension, rows: { key: string; targetPct: Dec }[]): Promise<void> {
  await db.delete(targets).where(eq(targets.dimension, dimension));
  if (rows.length > 0) await db.insert(targets).values(rows.map((r) => ({ dimension, key: r.key, targetPct: r.targetPct })));
}
