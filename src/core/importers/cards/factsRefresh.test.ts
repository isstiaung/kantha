// A card statement imported before its reader read the card's rewards gains them in place when its folder is read again, and
// from the copy the import kept: the import's record changes, never its rows; deleting the import takes them with it and
// importing the file again brings them back. Synthetic statements.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { importBatches } from "@/core/db/schema";
import { testDb } from "@/core/db/testing";
import * as repo from "@/core/repo";
import { deleteImport } from "../commit";
import { planFolder, runFolderPlan, RunPasswords } from "../folder";
import { refreshFromStoredCopies } from "../recorded";
import { cardFactsOfParams } from "./facts";

const FIXTURES = join(process.cwd(), "fixtures");
const read = async (p: string) => new Uint8Array(readFileSync(p));
const entries = (files: string[]) => files.map((f) => ({ path: join(FIXTURES, f), relPath: f }));
const io = () => ({ read, passwords: new RunPasswords(async () => null) });
// one statement of each issuer whose statements print rewards, and one whose statements print none
const FILES = ["cards/hdfc_newer_like.pdf", "cards/icici_card_like.pdf", "cards/sbi_card_like.pdf", "cards/axis_privilege_like.pdf", "cards/amex_credit_like.pdf"];
const rowsOf = async (db: Parameters<typeof repo.allTransactions>[0]) => (await repo.allTransactions(db)).map((r) => `${r.accountId} ${r.tradeDate} ${r.type} ${r.amount.toFixed()} ${r.sourceRowHash} ${r.importBatchId} ${JSON.stringify(r.raw)}`).sort();
const byFile = (batches: Awaited<ReturnType<typeof repo.listImportBatches>>) => Object.fromEntries(batches.map((b) => [b.filename, b.params.card]));

async function imported() {
  const t = await testDb();
  const plan = await planFolder(t.db, entries(FILES), io());
  expect(await runFolderPlan(t.db, plan.lines, { read })).toMatchObject({ done: FILES.length, failed: [] });
  return t;
}

describe("what a card statement prints of the card, kept with its import", () => {
  it("every issuer's statement records its day and the card's name; those that print rewards record them", async () => {
    const { db, close } = await imported();
    const batches = await repo.listImportBatches(db);
    expect(batches).toHaveLength(FILES.length);
    const facts = Object.fromEntries(batches.map((b) => [b.filename, cardFactsOfParams(b.params)]));
    for (const f of Object.values(facts)) expect(f?.date).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    for (const name of ["hdfc_newer_like.pdf", "icici_card_like.pdf", "sbi_card_like.pdf", "axis_privilege_like.pdf"]) expect(facts[name]!.rewards?.length, name).toBeGreaterThan(0);
    expect(facts["amex_credit_like.pdf"]!.rewards).toBeUndefined();
    for (const name of ["hdfc_newer_like.pdf", "icici_card_like.pdf", "axis_privilege_like.pdf", "amex_credit_like.pdf"]) expect(facts[name]!.product, name).toBeTruthy();
    close();
  }, 120_000);

  it("an import made before the reader read them gains them when its folder is read again, its rows untouched", async () => {
    const { db, close } = await imported();
    const full = byFile(await repo.listImportBatches(db));
    const rows = await rowsOf(db);
    const checkpoints = (await repo.allCheckpoints(db)).length;
    for (const b of await repo.listImportBatches(db)) {
      const { card: _card, ...rest } = b.params;
      await db.update(importBatches).set({ params: rest }).where(eq(importBatches.id, b.id));
    }
    expect(Object.values(byFile(await repo.listImportBatches(db))).every((c) => c === undefined)).toBe(true);
    const plan = await planFolder(db, entries(FILES), io());
    expect(plan.lines.map((l) => l.status)).toEqual(FILES.map(() => "imported"));
    for (const l of plan.lines) expect(l.detail).toMatch(/the card and rewards details it prints have now been read and saved/);
    expect(byFile(await repo.listImportBatches(db))).toEqual(full);
    expect(await rowsOf(db)).toEqual(rows);
    expect((await repo.allCheckpoints(db)).length).toBe(checkpoints);
    const again = await planFolder(db, entries(FILES), io());
    expect(again.lines.map((l) => l.detail).join(" ")).not.toMatch(/now recorded|now been read and saved/);
    close();
  }, 120_000);

  it("and from the copy each import kept, the next time the app opens", async () => {
    const t = await testDb();
    const plan = await planFolder(t.db, entries(FILES), io());
    // the copy an import keeps: here, the fixture itself
    await runFolderPlan(t.db, plan.lines, { read, archive: async (f) => join(FIXTURES, "cards", f.filename) });
    const batches = await repo.listImportBatches(t.db);
    expect(batches.every((b) => b.storedPath)).toBe(true);
    const full = byFile(batches);
    for (const b of batches) {
      const { card: _card, ...rest } = b.params;
      await t.db.update(importBatches).set({ params: rest }).where(eq(importBatches.id, b.id));
    }
    const rows = await rowsOf(t.db);
    expect(await refreshFromStoredCopies(t.db, read)).toBe(FILES.length);
    expect(byFile(await repo.listImportBatches(t.db))).toEqual(full);
    expect(await rowsOf(t.db)).toEqual(rows);
    expect(await refreshFromStoredCopies(t.db, read)).toBe(0);
    t.close();
  }, 120_000);

  it("go when the import is deleted and come back when the file is imported again", async () => {
    const { db, close } = await imported();
    const before = byFile(await repo.listImportBatches(db));
    for (const b of await repo.listImportBatches(db)) await deleteImport(db, b.id);
    expect(await repo.listImportBatches(db)).toHaveLength(0);
    const plan = await planFolder(db, entries(FILES), io());
    expect(await runFolderPlan(db, plan.lines, { read })).toMatchObject({ done: FILES.length, failed: [] });
    expect(byFile(await repo.listImportBatches(db))).toEqual(before);
    close();
  }, 120_000);
});
