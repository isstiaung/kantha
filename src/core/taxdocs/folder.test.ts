// Tax documents in the folder import: a file one of their readers claims gets one line with no account, after every account's
// statements; it is kept through `commitTaxDoc`, never twice, goes with its import, and comes back the same after Delete all
// data. A JSON or XML file no reader claims is no statement, as before; a PDF a tax reader claims never reaches a statement
// reader. The readers here are synthetic (a made-up text file); the real ones have their own tests.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import { perform } from "@/core/decisions";
import { setupStatus } from "@/core/decisions/journal";
import type { ParseInput } from "@/core/importers/bespoke/types";
import { isFolderFile, isStatementPath, isTaxDocPath, planFolder, runFolderPlan, RunPasswords, scanFile, taxDocLabel, type FolderEntry, type PlanLine } from "@/core/importers/folder";
import { PdfPasswordError } from "@/core/importers/pdf/extract";
import { READER_GUIDES } from "@/core/importers/readerGuides";
import type { StatementFileInput } from "@/core/importers/statementImport";
import { D } from "@/core/model/decimal";
import { holdKeptCopies, importedFiles, rebuildFromStatements, type RebuildIo, type RunStep } from "@/core/rebuild/fromStatements";
import * as repo from "@/core/repo";
import { guideById, PLAN_SOURCES, sourceOfGuide } from "@/core/settle/catalogue";
import { batchNamesSource } from "@/core/settle/items";
import { TAX_DOC_READERS } from "./registry";
import { listTaxDocs, taxDocsInForce } from "./store";
import { TAX_DOC_KINDS, TAX_TOPICS, type TaxDoc, type TaxDocEntry, type TaxDocKind, type TaxDocReader, type TaxFiling, type TaxTopic } from "./types";

// -- A made-up document and its readers ---------------------------------------------------------------------------------------
// "SAMPLE TAX DOCUMENT", then `key: value` lines: kind, fy, asOf, form, filing, password (the file is "locked" with it), entry
// (topic|code|label|amount), note (a reader's note), and `broken` (the reader fails on it).

const MARK = "SAMPLE TAX DOCUMENT";
const text = (input: ParseInput) => new TextDecoder().decode(input.bytes);
const field = (body: string, key: string): string | undefined => body.split("\n").find((l) => l.startsWith(`${key}: `))?.slice(key.length + 2);
const fields = (body: string, key: string): string[] => body.split("\n").filter((l) => l.startsWith(`${key}: `)).map((l) => l.slice(key.length + 2));

const calls: string[] = [];

function sampleReader(kind: TaxDocKind): TaxDocReader {
  const id = `sample_${kind}`;
  return {
    id,
    kind,
    label: `Sample ${kind}`,
    async detect(input) {
      calls.push(`${id}:detect:${input.filename}`);
      const body = text(input);
      if (!body.startsWith(MARK) || field(body, "kind") !== kind) return 0;
      const password = field(body, "password");
      if (password !== undefined && input.password !== password) throw new PdfPasswordError(input.password === undefined ? "needed" : "incorrect");
      return 0.9;
    },
    async read(input) {
      const body = text(input);
      if (body.includes("\nbroken")) throw new Error("page 2 of 3 is missing");
      const entries: TaxDocEntry[] = fields(body, "entry").map((e) => {
        const [topic, code, label, amount] = e.split("|");
        if (!(TAX_TOPICS as readonly string[]).includes(topic!)) throw new Error(`no topic ${topic}`);
        return { topic: topic as TaxTopic, code: code!, label: label!, amount: D(amount), basis: kind === "itr" ? "filed" : "reported", level: "total" };
      });
      const form = field(body, "form");
      const filing = field(body, "filing") as TaxFiling | undefined;
      const doc: TaxDoc = { kind, fy: Number(field(body, "fy")), asOf: field(body, "asOf") ?? null, ...(form ? { form } : {}), ...(filing ? { filing } : {}), entries, warnings: fields(body, "note") };
      return doc;
    },
  };
}

const READERS = TAX_DOC_KINDS.map(sampleReader);

const sample = (kind: TaxDocKind, fy: number, asOf: string | null, extra: string[] = [], entries = 2): Uint8Array =>
  new TextEncoder().encode(
    [MARK, `kind: ${kind}`, `fy: ${fy}`, ...(asOf ? [`asOf: ${asOf}`] : []), ...Array.from({ length: entries }, (_, i) => `entry: interest.savings|SFT-016(SB)|Interest from savings bank|${100 + i}.50`), ...extra].join("\n"),
  );

// a bank statement the folder import reads by its columns, into Canara · Savings
const HEAD = "Txn Date,Value Date,Cheque No.,Description,Branch Code,Debit,Credit,Balance";
const STATEMENT = new TextEncoder().encode([HEAD, `01-01-2026,01-01-2026,,SALARY SAMPLE EMPLOYER,1234,,"10,000.00","10,000.00"`, `15-01-2026,15-01-2026,,POS SAMPLE SHOP,1234,"2,000.00",,"8,000.00"`].join("\n") + "\n");

/** A statements folder and the app's kept copies, in memory. */
class Files {
  folder = new Map<string, Uint8Array>();
  kept = new Map<string, Uint8Array>();
  constructor(files: Record<string, Uint8Array> = {}) {
    for (const [rel, bytes] of Object.entries(files)) this.folder.set(`/statements/${rel}`, bytes);
  }
  entries = (): FolderEntry[] => [...this.folder.keys()].map((p) => ({ path: p, relPath: p.replace(/^\/statements\//, "") }));
  read = async (p: string) => {
    const b = this.folder.get(p);
    if (!b) throw new Error(`no file ${p}`);
    return b;
  };
  archive = async (f: StatementFileInput) => {
    const path = `/app/imports/${f.sha256.slice(0, 12)}-${f.filename}`;
    this.kept.set(path, f.bytes);
    return path;
  };
}

function io(files: Files, answers: (string | null)[] = [], readers: readonly TaxDocReader[] = READERS) {
  const asked: string[] = [];
  const passwords = new RunPasswords(async (filename) => {
    asked.push(filename);
    return answers.shift() ?? null;
  });
  return { read: files.read, passwords, asked, taxDocReaders: readers, fileDay: async () => "2026-12-01" };
}

const plan = (db: Db, files: Files, answers: (string | null)[] = [], readers: readonly TaxDocReader[] = READERS) => planFolder(db, files.entries(), io(files, answers, readers));
const run = (db: Db, files: Files, lines: readonly PlanLine[]) => runFolderPlan(db, lines, { read: files.read, archive: files.archive });
const shown = (l: PlanLine) => [l.file.relPath, l.file.taxDoc ? taxDocLabel(l.file.taxDoc) : l.target.kind === "new" || l.target.kind === "existing" ? `${l.target.account.institution} · ${l.target.account.name}` : l.target.kind, l.status];

/** What is on record, without ids and times. */
async function onRecord(db: Db) {
  return (await listTaxDocs(db)).map((d) => ({ kind: d.kind, fy: d.fy, asOf: d.asOf, form: d.form, filing: d.filing, source: d.source, filename: d.filename, sha256: d.sha256, entries: d.entries.map((e) => [e.topic, e.code, e.label, e.amount.toFixed(), e.basis, e.level]) }));
}

const TAX_FOLDER = {
  "tax/ais/ais-FY2025-26.pdf": sample("ais", 2025, "2026-12-28"),
  "tax/returns/itr-AY2025-26.json": sample("itr", 2024, "2025-07-30", ["form: ITR-3"], 3),
  "tax/returns/itr-AY2019-20.xml": sample("itr", 2018, "2019-08-10", ["form: ITR-2", "filing: revised"], 1),
};

describe("which files may be a tax document", () => {
  it("a PDF, JSON or XML file; nothing hidden, nothing under dumps/; a JSON or XML file is still no statement", () => {
    expect(isTaxDocPath("tax/ais/ais-FY2025-26.pdf")).toBe(true);
    expect(isTaxDocPath("tax/returns/itr-AY2026-27.JSON")).toBe(true);
    expect(isTaxDocPath("tax/returns/itr-AY2019-20.xml")).toBe(true);
    expect(isTaxDocPath("dumps/tax/returns/itr.masked.json")).toBe(false);
    expect(isTaxDocPath("tax/.hidden.pdf")).toBe(false);
    expect(isTaxDocPath("tax/notes.md")).toBe(false);
    expect(isTaxDocPath("banks/statement.csv")).toBe(false);
    expect(isStatementPath("tax/returns/itr-AY2026-27.json")).toBe(false);
    expect(isStatementPath("tax/returns/itr-AY2019-20.xml")).toBe(false);
    expect(isFolderFile("tax/returns/itr-AY2019-20.xml")).toBe(true);
    expect(isFolderFile("banks/statement.csv")).toBe(true);
    expect(isFolderFile("setup-2026-11-06.json")).toBe(true);
    expect(isFolderFile("dumps/tax/ais.pages.json")).toBe(false);
    expect(isFolderFile("TO-FETCH.md")).toBe(false);
  });
});

describe("a tax document in a folder's plan", () => {
  it("one line with no account: its kind, financial year and day, new, with the figures it holds", async () => {
    const { db } = await testDb();
    const p = await plan(db, new Files(TAX_FOLDER));
    expect(p.lines.map(shown)).toEqual([
      ["tax/returns/itr-AY2019-20.xml", "ITR-2, revised · FY 2018-19 · filed 10 Aug 2019", "new"],
      ["tax/returns/itr-AY2025-26.json", "ITR-3 · FY 2024-25 · filed 30 Jul 2025", "new"],
      ["tax/ais/ais-FY2025-26.pdf", "AIS · FY 2025-26 · generated 28 Dec 2026", "new"],
    ]);
    const ais = p.lines[2]!;
    expect(ais.target).toEqual({ kind: "none", reason: "" });
    expect(ais.hint).toBeNull();
    expect(ais.detail).toBe("2 figures to keep");
    expect(p.lines[0]!.detail).toBe("1 figure to keep");
    expect(ais.file.reader).toBeNull();
    expect(ais.file.taxDoc).toMatchObject({ kind: "ais", read: { fy: 2025, asOf: "2026-12-28", entries: 2 } });
    expect(ais.file.taxDoc!.reader.id).toBe("sample_ais");
    expect(ais.file.fileDay).toBe("2026-12-01");
    expect(p.files.map((f) => f.relPath).sort()).toEqual(Object.keys(TAX_FOLDER).sort());
  });

  it("names each kind by what it is, with the day it gives for itself where it gives one", () => {
    const reader = READERS[0]!;
    const label = (kind: TaxDocKind, read: { fy: number; asOf: string | null; form?: string; filing?: TaxFiling }) => taxDocLabel({ reader, kind, read: { ...read, entries: 0 } });
    expect(label("ais", { fy: 2025, asOf: "2026-12-28" })).toBe("AIS · FY 2025-26 · generated 28 Dec 2026");
    expect(label("tis", { fy: 1999, asOf: "2000-06-01" })).toBe("TIS · FY 1999-00 · generated 1 Jun 2000");
    expect(label("tis", { fy: 2025, asOf: null })).toBe("TIS · FY 2025-26");
    expect(label("itr", { fy: 2024, asOf: "2025-07-30" })).toBe("Filed return · FY 2024-25 · filed 30 Jul 2025");
    expect(label("itr", { fy: 2024, asOf: "2025-07-30", form: "ITR-3", filing: "original" })).toBe("ITR-3 · FY 2024-25 · filed 30 Jul 2025");
    expect(label("itr", { fy: 2024, asOf: null, form: "ITR-3", filing: "belated" })).toBe("ITR-3, belated · FY 2024-25");
    expect(label("itr", { fy: 2024, asOf: "2026-03-01", filing: "updated" })).toBe("Filed return, updated · FY 2024-25 · filed 1 Mar 2026");
    expect(label("intimation", { fy: 2024, asOf: "2025-12-05", form: "143(1)", filing: "revised" })).toBe("Intimation under section 143(1) · FY 2024-25 · dated 5 Dec 2025");
    expect(label("intimation", { fy: 2024, asOf: null })).toBe("Intimation · FY 2024-25");
    // one its reader could not read is named by that reader
    expect(taxDocLabel({ reader, kind: "ais", read: null })).toBe("Sample ais");
  });

  it("comes after every account's statements and every file no reader read: returns, intimations, the AIS, the TIS; by financial year, then path", async () => {
    const { db } = await testDb();
    const files = new Files({
      "tax/tis/tis-FY2024-25.pdf": sample("tis", 2024, "2026-12-28"),
      "tax/ais/b-ais-FY2025-26.pdf": sample("ais", 2025, "2026-12-28"),
      "tax/ais/a-ais-FY2025-26.pdf": sample("ais", 2025, "2026-07-01"),
      "tax/ais/z-ais-FY2021-22.pdf": sample("ais", 2021, "2026-12-28"),
      "tax/intimation/intimation-AY2025-26.pdf": sample("intimation", 2024, "2025-12-05", ["form: 143(1)"]),
      "tax/returns/itr-AY2025-26.json": sample("itr", 2024, "2025-07-30", ["form: ITR-3"]),
      "tax/returns/itr-AY2019-20.xml": sample("itr", 2018, "2019-08-10", ["form: ITR-2"]),
      "zz/unknown.csv": new TextEncoder().encode("nothing,a reader,knows\n1,2,3\n"),
      "banks/canara-savings.csv": STATEMENT,
    });
    const p = await plan(db, files);
    expect(p.lines.map(shown)).toEqual([
      ["banks/canara-savings.csv", "Canara · Savings", "new"],
      ["zz/unknown.csv", "none", "unreadable"],
      ["tax/returns/itr-AY2019-20.xml", "ITR-2 · FY 2018-19 · filed 10 Aug 2019", "new"],
      ["tax/returns/itr-AY2025-26.json", "ITR-3 · FY 2024-25 · filed 30 Jul 2025", "new"],
      ["tax/intimation/intimation-AY2025-26.pdf", "Intimation under section 143(1) · FY 2024-25 · dated 5 Dec 2025", "new"],
      ["tax/ais/z-ais-FY2021-22.pdf", "AIS · FY 2021-22 · generated 28 Dec 2026", "new"],
      ["tax/ais/a-ais-FY2025-26.pdf", "AIS · FY 2025-26 · generated 1 Jul 2026", "new"],
      ["tax/ais/b-ais-FY2025-26.pdf", "AIS · FY 2025-26 · generated 28 Dec 2026", "new"],
      ["tax/tis/tis-FY2024-25.pdf", "TIS · FY 2024-25 · generated 28 Dec 2026", "new"],
    ]);
  });

  it("a JSON or XML file no reader claims is left out, as before; so is everything under dumps/", async () => {
    const { db } = await testDb();
    const files = new Files({
      "setup-2026-11-06.json": new TextEncoder().encode(`{"kind":"kantha.setup"}`),
      "tax/returns/notes.xml": new TextEncoder().encode("<notes/>"),
      "dumps/tax/returns/itr.masked.json": sample("itr", 2024, "2025-07-30"),
      "tax/returns/itr-AY2025-26.json": sample("itr", 2024, "2025-07-30"),
    });
    const withReaders = await plan(db, files);
    expect(withReaders.lines.map((l) => l.file.relPath)).toEqual(["tax/returns/itr-AY2025-26.json"]);
    expect(withReaders.files.map((f) => f.relPath)).toEqual(["tax/returns/itr-AY2025-26.json"]);
    // with no reader that claims them, nothing of them is planned at all
    const none = await plan(db, files, [], []);
    expect(none.lines).toEqual([]);
    expect(none.files).toEqual([]);
    const appsOwn = await planFolder(db, new Files({ "setup-2026-11-06.json": new TextEncoder().encode(`{"kind":"kantha.setup"}`), "tax/returns/notes.xml": new TextEncoder().encode("<notes/>") }).entries(), { read: files.read, passwords: new RunPasswords(async () => null) });
    expect(appsOwn.lines).toEqual([]);
  });

  it("a PDF a tax reader claims never reaches the statement readers; one none claims is read as a statement, as before", async () => {
    const fixture = new Uint8Array(readFileSync(join(process.cwd(), "fixtures", "dbs", "dbs_consolidated_like.pdf")));
    const files = new Files({ "banks/dbs/dbs-2026-01.pdf": fixture });
    // as before: the bank's statement reader reads it
    const { db } = await testDb();
    const asStatement = await plan(db, files);
    expect(asStatement.lines.length).toBeGreaterThan(0);
    for (const l of asStatement.lines) {
      expect(l.file.reader?.id).toBe("dbs_consolidated_pdf");
      expect(l.file.taxDoc).toBeUndefined();
    }
    // a tax reader that claims any PDF by what it starts with: the file is a tax document, and no statement's line is planned
    const greedy: TaxDocReader = {
      id: "sample_any_pdf",
      kind: "ais",
      label: "Sample any PDF",
      detect: async (input) => (new TextDecoder().decode(input.bytes.slice(0, 5)) === "%PDF-" ? 1 : 0),
      read: async () => ({ kind: "ais", fy: 2025, asOf: null, entries: [], warnings: [] }),
    };
    const asTax = await plan(db, files, [], [greedy]);
    expect(asTax.lines.map(shown)).toEqual([["banks/dbs/dbs-2026-01.pdf", "AIS · FY 2025-26", "new"]]);
    expect(asTax.lines[0]!.file.reader).toBeNull();
    expect(asTax.lines[0]!.file.hints).toEqual([]);
    const r = await run(db, files, asTax.lines);
    expect(r).toMatchObject({ done: 1, skipped: 0, failed: [], accountsCreated: [] });
    expect(await repo.listAccounts(db)).toEqual([]);
    expect((await repo.listTransactions(db, {}, { limit: 10, offset: 0 })).total).toBe(0);
  }, 30_000);

  it("a statement that is no PDF, JSON or XML is never offered to a tax reader; a reader that fails on a file says nothing and keeps no other reader from it", async () => {
    const { db } = await testDb();
    calls.length = 0;
    const failing: TaxDocReader = { id: "sample_failing", kind: "tis", label: "Sample failing", detect: async () => { throw new Error("not a file I know"); }, read: async () => { throw new Error("never read"); } };
    const files = new Files({ "banks/canara-savings.csv": STATEMENT, "tax/ais/ais-FY2025-26.pdf": sample("ais", 2025, "2026-12-28") });
    const p = await plan(db, files, [], [failing, ...READERS]);
    expect(p.lines.map(shown)).toEqual([
      ["banks/canara-savings.csv", "Canara · Savings", "new"],
      ["tax/ais/ais-FY2025-26.pdf", "AIS · FY 2025-26 · generated 28 Dec 2026", "new"],
    ]);
    expect(calls.some((c) => c.endsWith("canara-savings.csv"))).toBe(false);
    expect(calls.some((c) => c === "sample_ais:detect:ais-FY2025-26.pdf")).toBe(true);
  });

  it("a file its reader recognises but cannot read is listed as not read, and is not imported", async () => {
    const { db } = await testDb();
    const files = new Files({ "tax/ais/ais-FY2025-26.pdf": sample("ais", 2025, "2026-12-28", ["broken"]) });
    const p = await plan(db, files);
    expect(p.lines.map((l) => [l.status, l.detail, taxDocLabel(l.file.taxDoc!)])).toEqual([["unreadable", "Sample ais recognises this file but could not read it: page 2 of 3 is missing", "Sample ais"]]);
    expect(await run(db, files, p.lines)).toMatchObject({ done: 0, skipped: 0, failed: [] });
    expect(await listTaxDocs(db)).toEqual([]);
  });

  it("held when its reader says part of it was not read: the notes are listed and it is never imported; another note is shown on a new line", async () => {
    const { db } = await testDb();
    const files = new Files({
      "tax/ais/ais-FY2025-26.pdf": sample("ais", 2025, "2026-12-28", ["note: page 3: a line was not recognised", "note: 2025-04-01: the total is 300.00 but the lines read give 201.00, so a line was not read", "note: 2 inactive lines are kept for the record"]),
      "tax/tis/tis-FY2025-26.pdf": sample("tis", 2025, "2026-12-28", ["note: 2 categories print no source"]),
    });
    const p = await plan(db, files);
    expect(p.lines.map((l) => [l.file.filename, l.status])).toEqual([
      ["ais-FY2025-26.pdf", "by_hand"],
      ["tis-FY2025-26.pdf", "new"],
    ]);
    const [held, fine] = p.lines;
    expect(held!.detail).toBe("not imported: its reader left 2 notes that part of it was not read, and a tax document is kept whole or not at all: page 3: a line was not recognised; 1 Apr 2025: the total is 300.00 but the lines read give 201.00, so a line was not read");
    expect(held!.warnings).toBeUndefined();
    expect(fine!.warnings).toEqual(["the reader's note: 2 categories print no source"]);
    const r = await run(db, files, p.lines);
    expect(r).toMatchObject({ done: 1, skipped: 0, failed: [] });
    expect((await onRecord(db)).map((d) => d.filename)).toEqual(["tis-FY2025-26.pdf"]);
    // a plan made before the reader held it does not get it in either: the file is read again as it goes in
    const stale = { ...held!, status: "new" as const };
    const again = await run(db, files, [stale]);
    expect(again.done).toBe(0);
    expect(again.failed.map((f) => [f.filename, f.message])).toEqual([["ais-FY2025-26.pdf", "Could not import: its reader could not read all of it, and a tax document is kept whole or not at all. Nothing was changed."]]);
    expect((await onRecord(db)).map((d) => d.filename)).toEqual(["tis-FY2025-26.pdf"]);
  });

  it("a protected one asks for its password as a statement does: none given, it needs a password; given once, it opens every file it fits", async () => {
    const { db } = await testDb();
    const files = new Files({
      "tax/ais/ais-FY2024-25.pdf": sample("ais", 2024, "2026-12-28", ["password: abcde1234f01011990"]),
      "tax/ais/ais-FY2025-26.pdf": sample("ais", 2025, "2026-12-28", ["password: abcde1234f01011990"]),
      "tax/returns/itr-AY2025-26.json": sample("itr", 2024, "2025-07-30"),
    });
    const refused = io(files, [null, null]);
    const without = await planFolder(db, files.entries(), refused);
    expect(refused.asked).toEqual(["ais-FY2024-25.pdf", "ais-FY2025-26.pdf"]);
    expect(without.lines.map((l) => [l.file.filename, l.status, l.detail])).toEqual([
      ["ais-FY2024-25.pdf", "unreadable", "Needs a password: none was given"],
      ["ais-FY2025-26.pdf", "unreadable", "Needs a password: none was given"],
      ["itr-AY2025-26.json", "new", "2 figures to keep"],
    ]);
    // a wrong one is asked for again; the right one opens both, asked once
    const given = io(files, ["wrong", "abcde1234f01011990"]);
    const p = await planFolder(db, files.entries(), given);
    expect(given.asked).toEqual(["ais-FY2024-25.pdf", "ais-FY2024-25.pdf"]);
    expect(p.lines.map((l) => [l.file.filename, l.status])).toEqual([
      ["itr-AY2025-26.json", "new"],
      ["ais-FY2024-25.pdf", "new"],
      ["ais-FY2025-26.pdf", "new"],
    ]);
    // the password stays in memory with the plan's file: the run reads the file again with it, and keeps nothing of it
    const r = await run(db, files, p.lines);
    expect(r).toMatchObject({ done: 3, failed: [] });
    expect(JSON.stringify(await repo.listImportBatches(db))).not.toContain("abcde1234f");
  });
});

describe("importing the plan's tax documents", () => {
  it("keeps each through its import: the reader as source, no account, the file's own day; the run counts them as files and says what was kept", async () => {
    const { db } = await testDb();
    const files = new Files({ ...TAX_FOLDER, "banks/canara-savings.csv": STATEMENT });
    const p = await plan(db, files);
    const said: string[] = [];
    const r = await runFolderPlan(db, p.lines, { read: files.read, archive: files.archive, onLine: (_id, state, textOf) => void (state !== "running" && said.push(`${state}: ${textOf}`)) });
    expect(r).toMatchObject({ done: 4, skipped: 0, failed: [], accountsCreated: ["Canara · Savings"] });
    expect(said.slice(1)).toEqual([
      "done: Kept ITR-2, revised · FY 2018-19 · filed 10 Aug 2019: 1 figure.",
      "done: Kept ITR-3 · FY 2024-25 · filed 30 Jul 2025: 3 figures.",
      "done: Kept AIS · FY 2025-26 · generated 28 Dec 2026: 2 figures.",
    ]);
    const batches = (await repo.listImportBatches(db)).filter((b) => b.accountId === null);
    expect(batches.map((b) => [b.source, b.filename, b.rowCount, b.params, b.storedPath !== null]).sort()).toEqual(
      [
        ["sample_ais", "ais-FY2025-26.pdf", 2, { kind: "ais", fy: 2025, asOf: "2026-12-28", fileDay: "2026-12-01" }, true],
        ["sample_itr", "itr-AY2019-20.xml", 1, { kind: "itr", fy: 2018, asOf: "2019-08-10", fileDay: "2026-12-01" }, true],
        ["sample_itr", "itr-AY2025-26.json", 3, { kind: "itr", fy: 2024, asOf: "2025-07-30", fileDay: "2026-12-01" }, true],
      ].sort(),
    );
    // the copy kept is the file itself
    for (const b of batches) expect(files.kept.get(b.storedPath!)).toBe(files.folder.get([...files.folder.keys()].find((k) => k.endsWith(b.filename))!));
    expect(await onRecord(db)).toEqual([
      { kind: "itr", fy: 2018, asOf: "2019-08-10", form: "ITR-2", filing: "revised", source: "sample_itr", filename: "itr-AY2019-20.xml", sha256: batches.find((b) => b.filename === "itr-AY2019-20.xml")!.sha256, entries: [["interest.savings", "SFT-016(SB)", "Interest from savings bank", "100.5", "filed", "total"]] },
      expect.objectContaining({ kind: "itr", fy: 2024, form: "ITR-3", filename: "itr-AY2025-26.json" }),
      expect.objectContaining({ kind: "ais", fy: 2025, filename: "ais-FY2025-26.pdf" }),
    ]);
    // a tax document books nothing: the ledger holds the statement's rows and no more
    const rows = await repo.allTransactions(db);
    expect(new Set(rows.map((t) => t.accountId)).size).toBe(1);
    expect(rows.filter((t) => t.sourceRowHash !== null)).toHaveLength(2);
  });

  it("importing the same folder a second time changes nothing: every line is already imported, and a stale plan run again skips", async () => {
    const { db } = await testDb();
    const files = new Files({ ...TAX_FOLDER, "banks/canara-savings.csv": STATEMENT });
    const first = await plan(db, files);
    expect(await run(db, files, first.lines)).toMatchObject({ done: 4, skipped: 0, failed: [] });
    const before = { docs: await onRecord(db), batches: (await repo.listImportBatches(db)).map((b) => b.id).sort(), rows: (await repo.allTransactions(db)).length };
    const second = await plan(db, files);
    expect(second.lines.filter((l) => l.file.taxDoc).map((l) => [l.file.filename, l.status, l.detail])).toEqual([
      ["itr-AY2019-20.xml", "imported", "already imported as itr-AY2019-20.xml"],
      ["itr-AY2025-26.json", "imported", "already imported as itr-AY2025-26.json"],
      ["ais-FY2025-26.pdf", "imported", "already imported as ais-FY2025-26.pdf"],
    ]);
    expect(second.lines.filter((l) => l.status === "new")).toEqual([]);
    expect(await run(db, files, second.lines)).toMatchObject({ done: 0, skipped: 0, failed: [] });
    // the plan made before the first run, run again (the screen's plan clicked twice)
    const stale = await run(db, files, first.lines.filter((l) => l.file.taxDoc));
    expect(stale).toMatchObject({ done: 0, skipped: 3, failed: [] });
    expect({ docs: await onRecord(db), batches: (await repo.listImportBatches(db)).map((b) => b.id).sort(), rows: (await repo.allTransactions(db)).length }).toEqual(before);
    // a copy of a file under another name is the same file
    files.folder.set("/statements/tax/ais/copy of ais.pdf", TAX_FOLDER["tax/ais/ais-FY2025-26.pdf"]);
    const third = await plan(db, files);
    expect(third.lines.filter((l) => l.file.taxDoc && l.status === "new")).toEqual([]);
    expect(third.files.filter((f) => f.taxDoc)).toHaveLength(3);
  });

  it("a file already imported is kept as its reader reads it today: a reader that has learned more brings the document up to it, the import staying; one that now leaves part unread changes nothing", async () => {
    const { db } = await testDb();
    const files = new Files({ "tax/ais/ais-FY2025-26.pdf": sample("ais", 2025, "2026-12-28") });
    expect(await run(db, files, (await plan(db, files)).lines)).toMatchObject({ done: 1, failed: [] });
    const batch = (await repo.listImportBatches(db))[0]!;
    expect((await listTaxDocs(db))[0]!.entries).toHaveLength(2);
    // the same file, read by a reader that keeps one figure more of it
    const base = sampleReader("ais");
    const learned: TaxDocReader = { ...base, read: async (input) => { const doc = await base.read(input); return { ...doc, entries: [...doc.entries, { topic: "dividend", code: "TDS-194", label: "Dividend", amount: D("7"), basis: "reported", level: "total" }] }; } };
    const again = await plan(db, files, [], [learned]);
    expect(again.lines.map((l) => [l.status, l.detail])).toEqual([["imported", "already imported as ais-FY2025-26.pdf; kept now as the app reads it today"]]);
    const docs = await listTaxDocs(db);
    expect(docs).toHaveLength(1);
    expect(docs[0]!.batchId).toBe(batch.id);
    expect(docs[0]!.entries.map((e) => e.amount.toFixed())).toEqual(["100.5", "101.5", "7"]);
    expect((await repo.listImportBatches(db)).map((b) => [b.id, b.rowCount, b.importedAt])).toEqual([[batch.id, 3, batch.importedAt]]);
    // read the same way again: said as already imported, nothing written
    expect((await plan(db, files, [], [learned])).lines.map((l) => l.detail)).toEqual(["already imported as ais-FY2025-26.pdf"]);
    // a reader that now leaves part of it unread does not touch what is kept
    const unsure: TaxDocReader = { ...base, read: async (input) => ({ ...(await base.read(input)), entries: [], warnings: ["page 3: a line was not recognised"] }) };
    expect((await plan(db, files, [], [unsure])).lines.map((l) => l.status)).toEqual(["imported"]);
    expect((await listTaxDocs(db))[0]!.entries).toHaveLength(3);
  });

  it("a file changed since the plan read it is not imported", async () => {
    const { db } = await testDb();
    const files = new Files({ "tax/ais/ais-FY2025-26.pdf": sample("ais", 2025, "2026-07-01") });
    const p = await plan(db, files);
    files.folder.set("/statements/tax/ais/ais-FY2025-26.pdf", sample("ais", 2025, "2026-12-28"));
    const r = await run(db, files, p.lines);
    expect(r.done).toBe(0);
    expect(r.failed.map((f) => f.message)).toEqual(["Could not import: the file changed since the folder was read. Read the folder again."]);
    expect(await listTaxDocs(db)).toEqual([]);
  });

  it("two downloads of one year are both kept, and the one generated last stands whichever the folder lists first", async () => {
    for (const names of [["a", "b"], ["b", "a"]]) {
      const { db } = await testDb();
      const files = new Files({ [`tax/ais/${names[0]}.pdf`]: sample("ais", 2025, "2026-07-01"), [`tax/ais/${names[1]}.pdf`]: sample("ais", 2025, "2026-12-28") });
      const p = await plan(db, files);
      expect(await run(db, files, p.lines)).toMatchObject({ done: 2, failed: [] });
      const standing = taxDocsInForce(await listTaxDocs(db));
      expect(standing.map((g) => [g.kind, g.fy, g.inForce.asOf, g.earlier.map((d) => d.asOf)])).toEqual([["ais", 2025, "2026-12-28", ["2026-07-01"]]]);
    }
  });
});

describe("deleting an import, Delete all data and a rebuild", () => {
  it("deleting a tax document's import (Settings, Import history) removes the document and nothing else; the file can then be imported again", async () => {
    const { db } = await testDb();
    const files = new Files({ ...TAX_FOLDER, "banks/canara-savings.csv": STATEMENT });
    await run(db, files, (await plan(db, files)).lines);
    const rows = (await repo.allTransactions(db)).length;
    const ais = (await repo.listImportBatches(db)).find((b) => b.source === "sample_ais")!;
    await perform(db, "import.delete", { batchId: ais.id });
    expect((await onRecord(db)).map((d) => d.filename)).toEqual(["itr-AY2019-20.xml", "itr-AY2025-26.json"]);
    expect((await repo.listImportBatches(db)).some((b) => b.id === ais.id)).toBe(false);
    expect((await repo.allTransactions(db)).length).toBe(rows);
    // the plan offers it again, and importing it brings the same document back
    const again = await plan(db, files);
    expect(again.lines.filter((l) => l.status === "new").map((l) => l.file.filename)).toEqual(["ais-FY2025-26.pdf"]);
    expect(await run(db, files, again.lines)).toMatchObject({ done: 1, failed: [] });
    expect((await onRecord(db)).map((d) => d.filename)).toEqual(["itr-AY2019-20.xml", "itr-AY2025-26.json", "ais-FY2025-26.pdf"]);
  });

  it("Delete all data clears them, and importing the folder again gives the same documents", async () => {
    const { db } = await testDb();
    const files = new Files({ ...TAX_FOLDER, "banks/canara-savings.csv": STATEMENT });
    await run(db, files, (await plan(db, files)).lines);
    const before = await onRecord(db);
    expect(before).toHaveLength(3);
    await repo.resetAllData(db);
    expect(await listTaxDocs(db)).toEqual([]);
    expect(await repo.listImportBatches(db)).toEqual([]);
    const p = await plan(db, files);
    expect(p.lines.every((l) => l.status === "new")).toBe(true);
    expect(await run(db, files, p.lines)).toMatchObject({ done: 4, failed: [] });
    expect(await onRecord(db)).toEqual(before);
  });

  it("Rebuild from statements brings them back from the folder, asks for no kept copy of a file the folder holds, and replays a deleted import", async () => {
    const { db } = await testDb();
    const files = new Files({ ...TAX_FOLDER, "banks/canara-savings.csv": STATEMENT });
    // imported with no copies kept: the folder's own files are all there is
    const first = await runFolderPlan(db, (await plan(db, files)).lines, { read: files.read });
    expect(first).toMatchObject({ done: 4, failed: [] });
    expect(await holdKeptCopies(await importedFiles(db), files.entries(), { read: files.read, readKept: null })).toEqual({ held: [], missing: [] });
    // the owner deletes one return's import; the file stays in the folder
    const old = (await repo.listImportBatches(db)).find((b) => b.filename === "itr-AY2019-20.xml")!;
    await perform(db, "import.delete", { batchId: old.id });
    const before = await onRecord(db);
    expect(before.map((d) => d.filename)).toEqual(["itr-AY2025-26.json", "ais-FY2025-26.pdf"]);

    const step: RunStep = async (_id, fn) => (await fn(() => undefined)).value;
    const rebuildIo: RebuildIo = {
      folderEntries: async () => files.entries(),
      read: files.read,
      readKept: null,
      fileDay: async () => "2026-12-01",
      passwords: new RunPasswords(async () => null),
      taxDocReaders: READERS,
      saveSetup: async () => "/statements/setup.json",
      backup: async () => "/statements/backup.zip",
      results: { path: "/statements/results.json", asOf: "2026-06-30" },
      wipe: async () => repo.resetAllData(db),
    };
    const r = await rebuildFromStatements(db, rebuildIo, step);
    expect(r.missing).toEqual([]);
    expect(r.run.failed).toEqual([]);
    expect(r.waiting.waiting).toBe(0);
    // every file came back, and the replayed decision took the deleted one away again
    expect(await onRecord(db)).toEqual(before);
    expect((await setupStatus(db)).waiting).toBe(0);
    expect((await repo.allTransactions(db)).filter((t) => t.sourceRowHash !== null)).toHaveLength(2);
  });
});

describe("how to get each file", () => {
  it("every reader of a tax document has a guide: saved under tax/, with no account, steps and a period to ask for", () => {
    const ids = ["ais_pdf", "tis_pdf", "itr_json", "itr_xml", "intimation_pdf", ...TAX_DOC_READERS.map((r) => r.id)];
    for (const id of ids) {
      const guideId = READER_GUIDES[id];
      expect(guideId, id).toBeDefined();
      const g = guideById(guideId!);
      expect(g.saveAs, id).toMatch(/^tax\/(ais|tis|returns|intimation)\//);
      expect(g.account, id).toBeUndefined();
      expect(g.cadence, id).toBeUndefined();
      expect(g.steps, id).toContain("incometax.gov.in → log in → ");
      expect(g.range.length, id).toBeGreaterThan(0);
      expect(sourceOfGuide(guideId!), id).toBeNull();
    }
    expect([...new Set(ids.map((id) => READER_GUIDES[id]!))].map(guideById).map((g) => [g.id, g.title, g.format, g.saveAs])).toEqual([
      ["tax-ais", "Annual Information Statement (AIS)", "PDF (password)", "tax/ais/ais-FY2025-26.pdf"],
      ["tax-tis", "Taxpayer Information Summary (TIS)", "PDF (password)", "tax/tis/tis-FY2025-26.pdf"],
      ["tax-return", "Filed return (JSON or XML)", "JSON (older years: XML)", "tax/returns/itr-AY2026-27.json"],
      ["tax-intimation", "Intimation under section 143(1)", "PDF (password)", "tax/intimation/intimation-AY2026-27.pdf"],
    ]);
    // the PDFs say how they open; none of the guides asks for anything to be typed into the app but that
    for (const id of ["tax-ais", "tax-tis", "tax-intimation"]) expect(guideById(id).notes?.join(" "), id).toContain("PAN in lower case followed by your date of birth as DDMMYYYY");
  });

  it("a tax document's import names no institution of the import plan", () => {
    const ids = ["ais_pdf", "tis_pdf", "itr_json", "itr_xml", "intimation_pdf", ...TAX_DOC_READERS.map((r) => r.id)];
    for (const id of ids) for (const s of PLAN_SOURCES) expect(batchNamesSource({ source: id, filename: "document.pdf", accountId: null }, s, () => null), `${id} / ${s.id}`).toBe(false);
  });

  it("the scan of one file reads a tax document the same way (the Import page's own pick is sent to the plan)", async () => {
    const files = new Files({ "ais.pdf": sample("ais", 2025, "2026-12-28") });
    const [entry] = files.entries();
    const read = await scanFile(entry!, io(files), []);
    expect(read.scanned.taxDoc).toMatchObject({ kind: "ais", read: { fy: 2025 } });
    expect(read.scanned.problem).toBeNull();
  });
});
