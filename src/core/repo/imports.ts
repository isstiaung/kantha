import { desc, eq } from "drizzle-orm";
import type { Db } from "@/core/db/drizzle";
import { importBatches, importPresets, type ImportBatch, type ImportPreset } from "@/core/db/schema";
import { nowIso } from "@/core/model/dates";
import { newId } from "./ids";

export async function listImportBatches(db: Db): Promise<ImportBatch[]> {
  return db.select().from(importBatches).orderBy(desc(importBatches.importedAt));
}

export async function createImportBatch(
  db: Db,
  b: {
    /** Given when the caller must know it before the row is written (an import marks itself first). */
    id?: string;
    source: string;
    accountId: string | null;
    filename: string;
    sha256: string;
    storedPath: string | null;
    rowCount: number;
    params: Record<string, unknown>;
  },
): Promise<ImportBatch> {
  const id = b.id ?? newId();
  await db.insert(importBatches).values({ ...b, id, importedAt: nowIso() });
  return (await db.query.importBatches.findFirst({ where: eq(importBatches.id, id) }))!;
}

export async function deleteImportBatch(db: Db, id: string): Promise<void> {
  await db.delete(importBatches).where(eq(importBatches.id, id));
}

/** Presets tied to an account that is going away keep working for any account. */
export async function detachImportPresetsFromAccount(db: Db, accountId: string): Promise<void> {
  await db.update(importPresets).set({ accountId: null }).where(eq(importPresets.accountId, accountId));
}

export async function listImportPresets(db: Db): Promise<ImportPreset[]> {
  return db.select().from(importPresets).orderBy(importPresets.name);
}

export async function saveImportPreset(
  db: Db,
  p: { id?: string; name: string; accountId: string | null; mapping: Record<string, unknown> },
): Promise<ImportPreset> {
  const now = nowIso();
  if (p.id) {
    await db
      .update(importPresets)
      .set({ name: p.name, accountId: p.accountId, mapping: p.mapping, updatedAt: now })
      .where(eq(importPresets.id, p.id));
    return (await db.query.importPresets.findFirst({ where: eq(importPresets.id, p.id) }))!;
  }
  const id = newId();
  await db.insert(importPresets).values({ id, name: p.name, accountId: p.accountId, mapping: p.mapping, createdAt: now, updatedAt: now });
  return (await db.query.importPresets.findFirst({ where: eq(importPresets.id, id) }))!;
}

export async function deleteImportPreset(db: Db, id: string): Promise<void> {
  await db.delete(importPresets).where(eq(importPresets.id, id));
}
