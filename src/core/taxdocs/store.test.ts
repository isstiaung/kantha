// Tax documents as they are kept: a document read from a file is written with the import of that file, comes back as it was
// read, goes with its import and with Delete all data, and of several documents of one kind and year one stands.
// Synthetic documents only.
import { describe, expect, it } from "vitest";
import { taxDocuments } from "@/core/db/schema";
import { testDb } from "@/core/db/testing";
import { deleteImport } from "@/core/importers/commit";
import { today } from "@/core/model/dates";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { commitTaxDoc, isTaxDocBatch, listTaxDocs, refreshTaxDoc, taxDocsInForce, type DatedTaxDoc, type TaxDocFile } from "./store";
import type { TaxDoc } from "./types";

const file = (name: string, text: string, day?: string): TaxDocFile => ({ filename: name, bytes: new TextEncoder().encode(text), sha256: `sha-${text}`, ...(day ? { day } : {}) });

const AIS: TaxDoc = {
  kind: "ais",
  fy: 2025,
  asOf: "2026-12-28",
  entries: [
    { topic: "interest.savings", code: "SFT-016(SB)", label: "Interest from savings bank", amount: D("1234.50"), basis: "reported", level: "total" },
    { topic: "interest.savings", code: "SFT-016(SB)", label: "Interest from savings bank", party: "EXAMPLE BANK LIMITED", date: "2026-03-31", amount: D("1234.50"), tax: D("123.45"), basis: "reported", level: "item", detail: { quarter: "Q4" } },
    { topic: "dividend", code: "TDS-194", label: "Dividend", party: "EXAMPLE COMPANY LIMITED", amount: D("0.10"), basis: "reported", level: "item", inactive: true },
  ],
  warnings: [],
};

const RETURN: TaxDoc = {
  kind: "itr",
  fy: 2024,
  asOf: "2025-07-30",
  form: "ITR-3",
  filing: "original",
  regime: "new",
  entries: [{ topic: "income.total", code: "PartB-TI.TotalIncome", label: "TotalIncome", amount: D("1000000"), basis: "filed", level: "total" }],
  warnings: [],
};

const INTIMATION: TaxDoc = {
  kind: "intimation",
  fy: 2024,
  asOf: "2025-12-05",
  form: "143(1)",
  filing: "original",
  filedOn: "2025-07-30",
  regime: "new",
  entries: [
    { topic: "tax.refund", code: "22", label: "Refund", amount: D("0"), basis: "filed", level: "total" },
    { topic: "tax.refund", code: "22", label: "Refund", amount: D("0"), basis: "computed", level: "total" },
  ],
  warnings: [],
};

describe("keeping a tax document", () => {
  it("writes the import (the reader as its source, no account, its file's name and fingerprint, one row counted per entry) and the document", async () => {
    const { db } = await testDb();
    const r = await commitTaxDoc(db, file("ais-FY2025-26.pdf", "ais one", "2026-12-28"), AIS, "sample_ais");
    expect(r.already).toBeNull();
    expect(r.entries).toBe(3);
    const batches = await repo.listImportBatches(db);
    expect(batches).toHaveLength(1);
    expect(batches[0]).toMatchObject({ source: "sample_ais", accountId: null, filename: "ais-FY2025-26.pdf", sha256: "sha-ais one", storedPath: null, rowCount: 3, params: { kind: "ais", fy: 2025, asOf: "2026-12-28", fileDay: "2026-12-28" } });
    expect(r.batch?.id).toBe(batches[0]!.id);
    expect(isTaxDocBatch(batches[0]!)).toBe(true);
    // every amount is kept as an exact decimal string
    const [row] = await db.select().from(taxDocuments);
    expect(row!.importBatchId).toBe(batches[0]!.id);
    expect(row!.entries.map((e) => [e.amount, e.tax])).toEqual([["1234.5", undefined], ["1234.5", "123.45"], ["0.1", undefined]]);
  });

  it("gives the documents back as they were read, amounts as Decimal, each with its import and file", async () => {
    const { db } = await testDb();
    await commitTaxDoc(db, file("ais.pdf", "ais"), AIS, "sample_ais");
    await commitTaxDoc(db, file("itr.json", "itr"), RETURN, "sample_itr");
    await commitTaxDoc(db, file("intimation.pdf", "intimation"), INTIMATION, "sample_intimation");
    const docs = await listTaxDocs(db);
    // by year, then kind
    expect(docs.map((d) => [d.fy, d.kind, d.filename, d.source])).toEqual([
      [2024, "itr", "itr.json", "sample_itr"],
      [2024, "intimation", "intimation.pdf", "sample_intimation"],
      [2025, "ais", "ais.pdf", "sample_ais"],
    ]);
    const strip = ({ id: _id, batchId: _b, source: _s, filename: _f, sha256: _h, importedAt: _at, ...doc }: (typeof docs)[number]) => doc;
    const plain = (d: TaxDoc) => JSON.parse(JSON.stringify(d)) as unknown;
    expect(plain(strip(docs[2]!))).toEqual(plain(AIS));
    expect(plain(strip(docs[0]!))).toEqual(plain(RETURN));
    expect(plain(strip(docs[1]!))).toEqual(plain(INTIMATION));
    const item = docs[2]!.entries[1]!;
    expect(item.amount.plus(item.tax!).toFixed()).toBe("1357.95");
    expect(docs[2]!.entries[2]!.inactive).toBe(true);
    const batches = new Map((await repo.listImportBatches(db)).map((b) => [b.id, b]));
    for (const d of docs) expect(batches.get(d.batchId)).toMatchObject({ filename: d.filename, sha256: d.sha256 });
  });

  it("does not import the same file twice by the same reader; the same bytes read by another reader are another import", async () => {
    const { db } = await testDb();
    const first = await commitTaxDoc(db, file("ais.pdf", "same"), AIS, "sample_ais");
    const again = await commitTaxDoc(db, file("ais copy.pdf", "same"), AIS, "sample_ais");
    expect(again.batch).toBeNull();
    expect(again.already?.id).toBe(first.batch!.id);
    expect(await listTaxDocs(db)).toHaveLength(1);
    expect(await repo.listImportBatches(db)).toHaveLength(1);
    const other = await commitTaxDoc(db, file("ais.pdf", "same"), { ...AIS, kind: "tis" }, "sample_tis");
    expect(other.batch).not.toBeNull();
    expect(await listTaxDocs(db)).toHaveLength(2);
  });

  it("records the file's own day, never one after the day of the import, and keeps a copy where the caller keeps copies", async () => {
    const { db } = await testDb();
    const kept: string[] = [];
    const r = await commitTaxDoc(db, file("ais.pdf", "ais", "2999-01-01"), AIS, "sample_ais", {
      archive: async (f) => {
        kept.push(f.filename);
        return `/app/imports/${f.filename}`;
      },
    });
    expect(r.batch!.params.fileDay).toBe(today());
    expect(r.batch!.storedPath).toBe("/app/imports/ais.pdf");
    expect(kept).toEqual(["ais.pdf"]);
    // a file already in is not copied again
    await commitTaxDoc(db, file("ais.pdf", "ais"), AIS, "sample_ais", { archive: async () => { throw new Error("not asked"); } });
    // no day given: none recorded
    const undated = await commitTaxDoc(db, file("itr.json", "itr"), RETURN, "sample_itr");
    expect("fileDay" in undated.batch!.params).toBe(false);
  });

  it("goes with its import, and with Delete all data", async () => {
    const { db } = await testDb();
    const ais = await commitTaxDoc(db, file("ais.pdf", "ais"), AIS, "sample_ais");
    await commitTaxDoc(db, file("itr.json", "itr"), RETURN, "sample_itr");
    await deleteImport(db, ais.batch!.id);
    expect((await listTaxDocs(db)).map((d) => d.kind)).toEqual(["itr"]);
    expect((await repo.listImportBatches(db)).map((b) => b.source)).toEqual(["sample_itr"]);
    // deleted, the file can be imported again
    expect((await commitTaxDoc(db, file("ais.pdf", "ais"), AIS, "sample_ais")).batch).not.toBeNull();
    await repo.resetAllData(db);
    expect(await listTaxDocs(db)).toEqual([]);
    expect(await db.select().from(taxDocuments)).toEqual([]);
    expect(await repo.listImportBatches(db)).toEqual([]);
  });

  it("a document already kept is brought up to what its reader makes of the file today, in place; the same reading writes nothing", async () => {
    const { db } = await testDb();
    const kept = await commitTaxDoc(db, file("ais-FY2025-26.pdf", "ais one", "2026-12-28"), AIS, "sample_ais");
    const batchId = kept.batch!.id;
    const before = (await db.select().from(taxDocuments))[0]!;
    // the same reading: nothing to do
    expect(await refreshTaxDoc(db, batchId, { ...AIS, entries: AIS.entries.map((e) => ({ ...e })) })).toBe(false);
    expect((await db.select().from(taxDocuments))[0]).toEqual(before);
    // the reader now reads one figure more and one figure otherwise
    const today: TaxDoc = {
      ...AIS,
      asOf: "2026-12-29",
      entries: [...AIS.entries.slice(0, 2), { ...AIS.entries[2]!, amount: D("0.20") }, { topic: "dividend", code: "TDS-194", label: "Dividend", amount: D("50"), basis: "reported", level: "total" }],
    };
    expect(await refreshTaxDoc(db, batchId, today)).toBe(true);
    const docs = await listTaxDocs(db);
    expect(docs).toHaveLength(1);
    expect(docs[0]!.id).toBe(before.id);
    expect(docs[0]!.asOf).toBe("2026-12-29");
    expect(docs[0]!.entries.map((e) => e.amount.toFixed())).toEqual(["1234.5", "1234.5", "0.2", "50"]);
    const batch = (await repo.listImportBatches(db)).find((b) => b.id === batchId)!;
    expect(batch.rowCount).toBe(4);
    expect(batch.importedAt).toBe(kept.batch!.importedAt);
    expect(batch.params).toMatchObject({ kind: "ais", fy: 2025, asOf: "2026-12-29", fileDay: "2026-12-28" });
    // a second time: nothing changes
    expect(await refreshTaxDoc(db, batchId, today)).toBe(false);
    // an import that holds no document is left alone
    expect(await refreshTaxDoc(db, "no-such-import", today)).toBe(false);
  });

  it("an account's import is not a tax document's", () => {
    expect(isTaxDocBatch({ accountId: "a1", params: { kind: "ais", fy: 2025 } })).toBe(false);
    expect(isTaxDocBatch({ accountId: null, params: { parser: "sample" } })).toBe(false);
    expect(isTaxDocBatch({ accountId: null, params: { kind: "holding", fy: 2025 } })).toBe(false);
  });
});

describe("which document stands for a kind and a year", () => {
  type Doc = DatedTaxDoc & { name: string };
  const doc = (name: string, kind: Doc["kind"], fy: number, asOf: string | null, importedAt: string): Doc => ({ name, kind, fy, asOf, importedAt, id: name });
  const names = (docs: readonly Doc[]) => taxDocsInForce(docs).map((g) => [g.fy, g.kind, g.inForce.name, g.earlier.map((d) => d.name)]);

  /** Every order of a short list. */
  function orders<T>(items: readonly T[]): T[][] {
    if (items.length <= 1) return [[...items]];
    return items.flatMap((x, i) => orders([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [x, ...rest]));
  }

  it("the AIS and the TIS: the one generated last; an older download stays on record and does not count", () => {
    const docs = [doc("ais-dec", "ais", 2025, "2026-12-28", "2026-12-28T10:00:00.000Z"), doc("ais-jul", "ais", 2025, "2026-07-01", "2026-12-29T10:00:00.000Z"), doc("tis-jul", "tis", 2025, "2026-07-01", "2026-12-28T10:00:00.000Z")];
    expect(names(docs)).toEqual([
      [2025, "ais", "ais-dec", ["ais-jul"]],
      [2025, "tis", "tis-jul", []],
    ]);
  });

  it("a revised return replaces the original, which is still listed; the latest intimation holds", () => {
    const docs = [
      doc("original", "itr", 2024, "2025-07-30", "2026-01-01T00:00:00.000Z"),
      doc("revised", "itr", 2024, "2025-12-20", "2026-01-01T00:00:01.000Z"),
      doc("revised again", "itr", 2024, "2026-01-15", "2026-01-01T00:00:02.000Z"),
      doc("first intimation", "intimation", 2024, "2025-09-01", "2026-01-01T00:00:03.000Z"),
      doc("second intimation", "intimation", 2024, "2026-02-01", "2026-01-01T00:00:04.000Z"),
    ];
    expect(names(docs)).toEqual([
      [2024, "itr", "revised again", ["revised", "original"]],
      [2024, "intimation", "second intimation", ["first intimation"]],
    ]);
  });

  it("never depends on the order of import or of the list, where the documents give different days", () => {
    const a = (at: string[]) => [doc("jul", "ais", 2025, "2026-07-01", at[0]!), doc("sep", "ais", 2025, "2026-09-01", at[1]!), doc("dec", "ais", 2025, "2026-12-28", at[2]!), doc("other year", "ais", 2024, "2026-12-28", at[3]!)];
    const times = ["2026-12-28T10:00:00.000Z", "2026-12-28T10:00:01.000Z", "2026-12-28T10:00:02.000Z", "2026-12-28T10:00:03.000Z"];
    const expected = [
      [2024, "ais", "other year", []],
      [2025, "ais", "dec", ["sep", "jul"]],
    ];
    for (const importOrder of orders(times)) for (const listOrder of orders(a(importOrder))) expect(names(listOrder)).toEqual(expected);
  });

  it("two with the same day, or with none: the later import stands, whatever the order of the list; one with no day is the earliest", () => {
    const same = [doc("first", "ais", 2025, "2026-12-28", "2026-12-28T10:00:00.000Z"), doc("second", "ais", 2025, "2026-12-28", "2026-12-28T11:00:00.000Z")];
    for (const list of orders(same)) expect(names(list)).toEqual([[2025, "ais", "second", ["first"]]]);
    const undated = [doc("undated later", "itr", 2024, null, "2026-12-29T00:00:00.000Z"), doc("undated", "itr", 2024, null, "2026-12-28T00:00:00.000Z"), doc("dated", "itr", 2024, "2025-07-30", "2026-12-27T00:00:00.000Z")];
    for (const list of orders(undated)) expect(names(list)).toEqual([[2024, "itr", "dated", ["undated later", "undated"]]]);
    // imported in the same instant: still one order, whatever the list's
    const instant = [doc("a", "tis", 2025, null, "2026-12-28T10:00:00.000Z"), doc("b", "tis", 2025, null, "2026-12-28T10:00:00.000Z")];
    for (const list of orders(instant)) expect(names(list)).toEqual([[2025, "tis", "b", ["a"]]]);
  });

  it("reads the documents on record: the later download of a year stands, whichever was imported first", async () => {
    for (const order of [["jul", "dec"], ["dec", "jul"]]) {
      const { db } = await testDb();
      for (const which of order) await commitTaxDoc(db, file(`ais-${which}.pdf`, which), { ...AIS, asOf: which === "jul" ? "2026-07-01" : "2026-12-28" }, "sample_ais");
      const standing = taxDocsInForce(await listTaxDocs(db));
      expect(standing.map((g) => [g.fy, g.kind, g.inForce.filename, g.earlier.map((d) => d.filename)])).toEqual([[2025, "ais", "ais-dec.pdf", ["ais-jul.pdf"]]]);
    }
  });

  it("no documents: nothing stands", () => {
    expect(taxDocsInForce([])).toEqual([]);
  });
});
