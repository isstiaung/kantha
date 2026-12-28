import { describe, expect, it } from "vitest";
import { TAX_DOC_READERS, taxDocReaderFor } from "./registry";
import { TAX_DOC_KINDS, TAX_DOC_READER_IDS, type TaxDocReader } from "./types";

describe("the tax-document readers", () => {
  it("each has an id of its own that the contract lists, and every listed id has its reader", () => {
    const ids = TAX_DOC_READERS.map((r) => r.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect([...ids].sort()).toEqual([...TAX_DOC_READER_IDS].sort());
    for (const r of TAX_DOC_READERS) expect(TAX_DOC_KINDS).toContain(r.kind);
  });

  it("a reader that fails on a file it does not know does not stop the others", async () => {
    const reader = (id: string, detect: () => Promise<number>): TaxDocReader => ({ id, kind: "ais", label: id, detect, read: async () => ({ kind: "ais", fy: 2025, asOf: null, entries: [], warnings: [] }) });
    const input = { filename: "a.pdf", bytes: new Uint8Array() };
    const found = await taxDocReaderFor(input, [reader("breaks", async () => Promise.reject(new Error("not mine"))), reader("low", async () => 0.4), reader("mine", async () => 0.9)]);
    expect(found?.id).toBe("mine");
    expect(await taxDocReaderFor(input, [reader("low", async () => 0.4)])).toBeNull();
  });
});
