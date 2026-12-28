// The real readers through the real folder import, on the synthetic documents under fixtures/tax: each file goes to its own
// reader and to no statement reader, a document its reader could not read whole is held, the rest are kept, importing the
// folder again changes nothing, and after Delete all data the same folder gives the same documents.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import { planFolder, runFolderPlan, RunPasswords, type FolderEntry, type PlanLine } from "@/core/importers/folder";
import * as repo from "@/core/repo";
import { listTaxDocs, taxDocsInForce } from "./store";

const DIR = join(process.cwd(), "fixtures/tax");
const SUB: Record<string, string> = { ais: "tax/ais", tis: "tax/tis", intimation: "tax/intimation", itr: "tax/returns" };
/** The synthetic tax documents, laid out as the guides say to save them. */
const FILES = readdirSync(DIR)
  .filter((n) => /\.(pdf|json|xml)$/.test(n))
  .sort()
  .map((n) => ({ name: n, kind: n.split("_")[0]!, rel: `${SUB[n.split("_")[0]!]}/${n}`, bytes: new Uint8Array(readFileSync(join(DIR, n))) }));

const entries = (): FolderEntry[] => FILES.map((f) => ({ path: `/statements/${f.rel}`, relPath: f.rel }));
const read = async (p: string) => FILES.find((f) => `/statements/${f.rel}` === p)!.bytes;
const plan = (db: Db) => planFolder(db, entries(), { read, passwords: new RunPasswords(async () => null), fileDay: async () => "2026-12-01" });
const run = (db: Db, lines: readonly PlanLine[]) => runFolderPlan(db, lines, { read });
const kept = async (db: Db) => (await listTaxDocs(db)).map((d) => ({ kind: d.kind, fy: d.fy, asOf: d.asOf, form: d.form, filing: d.filing, regime: d.regime, source: d.source, filename: d.filename, entries: d.entries.map((e) => [e.topic, e.code, e.basis, e.level, e.amount.toFixed(), e.tax?.toFixed() ?? null, e.party ?? null, e.date ?? null]) }));

describe("the folder import with the real tax-document readers", () => {
  it("has fixtures of every kind", () => {
    expect([...new Set(FILES.map((f) => f.kind))].sort()).toEqual(["ais", "intimation", "itr", "tis"]);
  });

  it("gives every document to the reader of its kind, holds one not read whole, keeps the rest, and replays", async () => {
    const { db } = await testDb();
    const first = await plan(db);
    // one line a file, each read by the reader of its own kind, none by a statement reader, none into an account
    expect(first.lines).toHaveLength(FILES.length);
    for (const l of first.lines) {
      const f = FILES.find((x) => x.rel === l.file.relPath)!;
      expect([f.name, l.file.taxDoc?.kind, l.file.reader], f.name).toEqual([f.name, f.kind, null]);
      expect(l.target.kind, f.name).toBe("none");
      expect(l.status, `${f.name}: ${l.detail}`).toBe(/misread/.test(f.name) ? "by_hand" : "new");
    }
    // returns, then intimations, then the AIS, then the TIS
    const order = first.lines.map((l) => l.file.taxDoc!.kind);
    expect(order).toEqual([...order].sort((a, b) => ["itr", "intimation", "ais", "tis"].indexOf(a) - ["itr", "intimation", "ais", "tis"].indexOf(b)));

    const whole = FILES.filter((f) => !/misread/.test(f.name)).length;
    expect(await run(db, first.lines)).toMatchObject({ done: whole, failed: [] });
    const docs = await kept(db);
    expect(docs).toHaveLength(whole);
    expect(docs.every((d) => d.entries.length > 0 || /empty/.test(d.filename))).toBe(true);
    expect(await repo.allTransactions(db)).toHaveLength(0);
    expect(await repo.listAccounts(db)).toHaveLength(0);
    // one document stands for each kind and year, and a revised or updated return stands over its original
    const standing = taxDocsInForce(await listTaxDocs(db));
    expect(new Set(standing.map((g) => `${g.kind}|${g.fy}`)).size).toBe(standing.length);
    expect(standing.reduce((n, g) => n + 1 + g.earlier.length, 0)).toBe(whole);

    // the same folder again: nothing new, nothing rewritten
    const before = JSON.stringify(await db.query.taxDocuments.findMany());
    const second = await plan(db);
    expect(second.lines.filter((l) => l.status === "new")).toEqual([]);
    expect(second.lines.filter((l) => l.status === "imported")).toHaveLength(whole);
    expect(second.lines.filter((l) => l.status === "imported").map((l) => l.detail).filter((d) => /today/.test(d))).toEqual([]);
    expect(await run(db, second.lines)).toMatchObject({ done: 0, failed: [] });
    expect(JSON.stringify(await db.query.taxDocuments.findMany())).toBe(before);

    // Delete all data, then the folder once more: the same documents
    await repo.resetAllData(db);
    expect(await listTaxDocs(db)).toEqual([]);
    const third = await plan(db);
    expect(await run(db, third.lines)).toMatchObject({ done: whole, failed: [] });
    expect(await kept(db)).toEqual(docs);
  }, 120_000);
});
