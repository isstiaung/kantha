import { describe, it, expect } from "vitest";
import { hashRow, hashRows, legacyHashRow, legacyHashRows, narratedHashRow, partitionByHash, possibleCrossFileDuplicates } from "./hash";
import { applyMapping, suggestMapping } from "./generic/mapping";
import { parseFile } from "./generic/parseFile";
import { fixtureBytes } from "./generic/fixtures";
import { D } from "@/core/model/decimal";
import type { CanonicalRow } from "./types";

function hdfcRows(withBalance = true): CanonicalRow[] {
  const grid = parseFile(fixtureBytes("hdfc_like.csv"), "hdfc_like.csv");
  const m = suggestMapping(grid, { accountType: "bank", currency: "INR" });
  if (!withBalance) delete m.balance;
  return applyMapping(grid, m, { accountType: "bank" }).rows;
}

describe("hashRow / hashRows", () => {
  it("is a stable 64-hex SHA-256 across runs and sensitive to every identity field", async () => {
    const row: CanonicalRow = {
      tradeDate: "2024-04-01", type: "WITHDRAWAL", amount: D("1250"), fees: D(0), taxes: D(0),
      currency: "INR", narration: "UPI-GROCERY", balance: D("123456.78"), rowIndex: 0, raw: {},
    };
    const h = await hashRow("generic", "acct-1", row, 0);
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(await hashRow("generic", "acct-1", row, 0)).toBe(h);
    expect(await hashRow("generic", "acct-1", { ...row, raw: { x: "ignored" }, rowIndex: 99 }, 0)).toBe(h);
    expect(await hashRow("generic", "acct-2", row, 0)).not.toBe(h);
    expect(await hashRow("other", "acct-1", row, 0)).not.toBe(h);
    expect(await hashRow("generic", "acct-1", { ...row, amount: D("1250.01") }, 0)).not.toBe(h);
    expect(await hashRow("generic", "acct-1", { ...row, type: "DEPOSIT" }, 0)).not.toBe(h);
    expect(await hashRow("generic", "acct-1", { ...row, balance: D("123456.79") }, 0)).not.toBe(h);
    // a row that prints a running balance is pinned by it, not by its wording: a narration without one still counts
    expect(await hashRow("generic", "acct-1", { ...row, narration: "UPI- GROCERY" }, 0)).toBe(h);
    expect(await hashRow("generic", "acct-1", { ...row, narration: undefined }, 0)).toBe(h);
    const { balance: _b, ...unbalanced } = row;
    expect(await hashRow("generic", "acct-1", { ...unbalanced, narration: "UPI- GROCERY" }, 0)).not.toBe(await hashRow("generic", "acct-1", unbalanced, 0));
    expect(await hashRow("generic", "acct-1", row, 1)).not.toBe(h);
    // Decimal formatting is canonical: 1250 and 1250.00 hash the same
    expect(await hashRow("generic", "acct-1", { ...row, amount: D("1250.00") }, 0)).toBe(h);
  });

  it("gives the two identical UPI rows different hashes via occurrence when no balance distinguishes them", async () => {
    const rows = hdfcRows(false);
    expect(rows[2]?.balance).toBeUndefined();
    const hashes = await hashRows("generic", "acct-1", rows);
    expect(hashes).toHaveLength(12);
    expect(new Set(hashes).size).toBe(12);
    expect(hashes[2]).not.toBe(hashes[3]);
    expect(hashes[2]).toBe(await hashRow("generic", "acct-1", rows[2]!, 0));
    expect(hashes[3]).toBe(await hashRow("generic", "acct-1", rows[3]!, 1));
    // re-running on a fresh parse yields the same hashes
    expect(await hashRows("generic", "acct-1", hdfcRows(false))).toEqual(hashes);
  });
});

describe("partitionByHash", () => {
  it("marks a re-import fully duplicate and an extended statement partially fresh", async () => {
    const rows = hdfcRows();
    const hashes = await hashRows("generic", "acct-1", rows);
    const none = partitionByHash(rows, hashes, new Set());
    expect(none.fresh).toHaveLength(12);
    expect(none.duplicates).toHaveLength(0);

    const reimport = partitionByHash(rows, hashes, new Set(hashes));
    expect(reimport.fresh).toHaveLength(0);
    expect(reimport.duplicates).toHaveLength(12);
    expect(reimport.duplicates[0]).toEqual({ row: rows[0], hash: hashes[0] });

    const extended = partitionByHash(rows, hashes, new Set(hashes.slice(0, 10)));
    expect(extended.fresh.map((r) => r.row.rowIndex)).toEqual([10, 11]);
    expect(extended.duplicates).toHaveLength(10);
  });

  it("rejects mismatched lengths", () => {
    expect(() => partitionByHash(hdfcRows().slice(0, 2), ["a"], new Set())).toThrow(/2 rows but 1 hashes/);
  });
});

describe("possibleCrossFileDuplicates", () => {
  it("names balance-less rows that dedupe against another file, not a re-import of the same file", async () => {
    const warn = possibleCrossFileDuplicates;
    const h = hashRows;
    const spend = { tradeDate: "2024-06-01", type: "CARD_SPEND" as const, amount: D(999), fees: D(0), taxes: D(0), currency: "INR", narration: "SAMPLE MERCHANT", rowIndex: 0, raw: {} };
    const a = { filename: "jun-a.csv", rows: [spend], hashes: await h("generic", "card", [spend]) };
    const b = { filename: "jun-b.csv", rows: [spend], hashes: await h("generic", "card", [spend]) };
    expect(warn([a, b])).toHaveLength(1);
    expect(warn([a, b])[0]).toMatch(/Check this row.*jun-b\.csv.*jun-a\.csv/);
    expect(warn([a], new Map([[a.hashes[0]!, "jun-a.csv"]]))).toEqual([]);
    const withBalance = { ...spend, balance: D(-999) };
    expect(warn([{ ...a, rows: [withBalance] }, { ...b, rows: [withBalance] }])).toEqual([]);
  });
});

describe("legacy hashes at import time", () => {
  it("a stored row the rehash could not reproduce still dedupes through its legacy hash, under either cash-statement source", async () => {
    const row: CanonicalRow = { tradeDate: "2024-04-01", type: "DEPOSIT", amount: D(50000), fees: D(0), taxes: D(0), currency: "INR", narration: "NEFT SALARY", balance: D(60000), rowIndex: 0, raw: {} };
    const stored = new Set([await legacyHashRow("axis_relationship", "acct", row, 0)]);
    const { fresh } = partitionByHash([row], await hashRows("generic", "acct", [row]), stored, await legacyHashRows("generic", "acct", [row]));
    expect(fresh).toHaveLength(0);
  });

  it("a row stored under the older hash (its narration in it) is found again when its own file comes back", async () => {
    const row: CanonicalRow = { tradeDate: "2024-04-01", type: "DEPOSIT", amount: D(50000), fees: D(0), taxes: D(0), currency: "INR", narration: "NEFT SALARY", balance: D(60000), rowIndex: 0, raw: {} };
    const stored = new Set([await narratedHashRow("axis_relationship", "acct", row, 0)]);
    expect(stored.has(await hashRow("axis_relationship", "acct", row, 0))).toBe(false);
    const { fresh } = partitionByHash([row], await hashRows("generic", "acct", [row]), stored, await legacyHashRows("generic", "acct", [row]));
    expect(fresh).toHaveLength(0);
  });
});

describe("one row printed in two overlapping statements", () => {
  const first: CanonicalRow = { tradeDate: "2024-01-05", type: "WITHDRAWAL", amount: D(100), fees: D(0), taxes: D(0), currency: "INR", narration: "UPI-SAMPLE STORES-STORE@BANK-REF000111", balance: D(900), rowIndex: 1, raw: {} };
  const second: CanonicalRow = { ...first, narration: "UPI-SAMPLE STORES-STORE@BANK-REF 000111", rowIndex: 0 };

  it("is one row when the running balance is the same, whatever the narration's spacing", async () => {
    const [h] = await hashRows("generic", "acct", [first]);
    const { fresh } = partitionByHash([second], await hashRows("generic", "acct", [second]), new Set([h!]), await legacyHashRows("generic", "acct", [second]));
    expect(fresh).toEqual([]);
  });

  it("is two rows when the balance differs, and two equal rows of one file stay two", async () => {
    const { fresh } = partitionByHash([{ ...second, balance: D(800) }], await hashRows("generic", "acct", [{ ...second, balance: D(800) }]), new Set(await hashRows("generic", "acct", [first])));
    expect(fresh).toHaveLength(1);
    // a reversal and the debit again on one day: two debits of 100 leaving 900
    const day = [first, { ...first, type: "DEPOSIT" as const, balance: D(1000), narration: "REVERSAL" }, { ...first, narration: "UPI AGAIN" }];
    expect(new Set(await hashRows("generic", "acct", day)).size).toBe(3);
  });
});
