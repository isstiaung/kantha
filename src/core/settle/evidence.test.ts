// What counts as a hole, when an account is behind, and what a file covers. Synthetic accounts and rows.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import type { Account } from "@/core/db/schema";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { printedSpan } from "@/core/importers/fileCovers";
import { openItems, periodWithoutFile } from "./items";
import { sourcesOverview } from "./sources";

const at = (day: string) => vi.setSystemTime(new Date(`${day}T12:00:00`));
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
});
afterAll(() => {
  vi.useRealTimers();
});

function cash(db: Db, a: Account, date: string, type: "DEPOSIT" | "WITHDRAWAL", amount: string, importBatchId: string) {
  return repo.createTransaction(db, { accountId: a.id, instrumentId: null, type, tradeDate: date, quantity: null, price: null, amount: D(amount), fees: ZERO, taxes: ZERO, currency: "INR", narration: "x", importBatchId });
}

describe("a whole period of the document's cadence with no file", () => {
  it("calendar months, quarters and years start on their first day; a card's billing month runs a month from any day", () => {
    const month = { every: "month", availableAfterDays: 5 } as const;
    const quarter = { every: "quarter", availableAfterDays: 5 } as const;
    const year = { every: "year", availableAfterDays: 5 } as const;
    expect(periodWithoutFile(month, "2026-02-01", "2026-02-28", [])).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(periodWithoutFile(month, "2026-02-02", "2026-03-30", [])).toBeNull();
    expect(periodWithoutFile(quarter, "2026-02-11", "2026-05-19", [])).toBeNull();
    expect(periodWithoutFile(quarter, "2026-03-31", "2026-06-30", [])).toEqual({ from: "2026-04-01", to: "2026-06-30" });
    expect(periodWithoutFile(year, "2025-04-01", "2026-03-31", [])).toEqual({ from: "2025-04-01", to: "2026-03-31" });
    expect(periodWithoutFile(year, "2025-04-02", "2026-04-30", [])).toBeNull();
    // a month a file holds a day of is not missing; the next one is
    expect(periodWithoutFile(month, "2026-01-01", "2026-03-31", [{ from: "2026-01-20", to: "2026-02-03" }])).toEqual({ from: "2026-03-01", to: "2026-03-31" });
    const card = { every: "month", availableAfterDays: 3, anchor: "statement" } as const;
    expect(periodWithoutFile(card, "2026-01-15", "2026-02-15", [])).toEqual({ from: "2026-01-15", to: "2026-02-14" });
    expect(periodWithoutFile(card, "2026-01-15", "2026-02-10", [])).toBeNull();
  });
});

describe("holes between files that print no balance", () => {
  it("a platform's quarterly files with a whole quarter between them and no file for it: that quarter is a hole", async () => {
    const { db, close } = await testDb();
    at("2026-10-05");
    const x = await repo.createAccount(db, { name: "Bonds", institution: "Stable Money", type: "bond_platform", currency: "INR", country: "IN" });
    const q1 = await repo.createImportBatch(db, { source: "generic_csv", accountId: x.id, filename: "2026-Q1.csv", sha256: "q1", storedPath: null, rowCount: 2, params: {} });
    const q3 = await repo.createImportBatch(db, { source: "generic_csv", accountId: x.id, filename: "2026-Q3.csv", sha256: "q3", storedPath: null, rowCount: 2, params: {} });
    await cash(db, x, "2026-01-05", "DEPOSIT", "10000", q1.id);
    await cash(db, x, "2026-03-20", "WITHDRAWAL", "2000", q1.id);
    await cash(db, x, "2026-07-10", "DEPOSIT", "5000", q3.id);
    await cash(db, x, "2026-09-25", "WITHDRAWAL", "1000", q3.id);
    // Q1's rows end 20 Mar (covered to 30 Mar), Q3's start 10 Jul (from 30 Jun): April to June has no file
    const holes = (await openItems(db, "2026-10-05")).filter((i) => i.id.startsWith("gap:hole:"));
    expect(holes.map((i) => [i.settlers[0]!.from, i.settlers[0]!.to])).toEqual([["2026-03-31", "2026-06-29"]]);
    close();
  });
});

describe("an account with no rows", () => {
  it("a quiet savings account whose only statement (no rows, a printed balance) ended in May is behind by December; one with nothing at all is not listed", async () => {
    const { db, close } = await testDb();
    at("2026-06-03");
    const a = await repo.createAccount(db, { name: "Savings", institution: "Axis Bank", type: "bank", currency: "INR", country: "IN" });
    const b = await repo.createImportBatch(db, { source: "generic_csv", accountId: a.id, filename: "may.csv", sha256: "may", storedPath: null, rowCount: 0, params: { period: { from: "2026-05-01", to: "2026-05-31" } } });
    await repo.addCheckpoint(db, { accountId: a.id, date: "2026-05-31", kind: "balance", value: D(500), currency: "INR", source: "statement", importBatchId: b.id });
    await repo.createAccount(db, { name: "Other", institution: "Canara Bank", type: "bank", currency: "INR", country: "IN" });
    at("2026-12-21");
    const items = (await openItems(db, "2026-12-21")).filter((i) => i.id.startsWith("gap:behind:") || i.id.startsWith("gap:none:"));
    expect(items.map((i) => i.id)).toEqual([`gap:behind:${a.id}`]);
    close();
  });
});

describe("what a file covers", () => {
  it("a line dated after the day the file is from does not carry its coverage past that day", () => {
    const b = { params: { period: { from: "2026-04-01", to: "2027-03-31" } }, importedAt: "2026-07-15T10:00:00.000Z" };
    expect(printedSpan(b, "2027-03-31")).toEqual({ from: "2026-04-01", to: "2026-07-15" });
    // a line on or before the day still counts, though the heading ends earlier
    expect(printedSpan({ params: { covers: { from: "2026-04-01", to: "2026-06-30" } }, importedAt: "2026-07-15T10:00:00.000Z" }, "2026-07-02")).toEqual({ from: "2026-04-01", to: "2026-07-02" });
    // the file's own day, where recorded, is the cap; never a day after it was imported
    expect(printedSpan({ params: { period: { from: "2026-04-01", to: "2027-03-31" }, fileDay: "2026-07-10" }, importedAt: "2026-12-21T10:00:00.000Z" })).toEqual({ from: "2026-04-01", to: "2026-07-10" });
    expect(printedSpan({ params: { period: { from: "2026-04-01", to: "2027-03-31" }, fileDay: "2027-01-01" }, importedAt: "2026-12-21T10:00:00.000Z" })).toEqual({ from: "2026-04-01", to: "2026-12-21" });
  });
});

describe("the due list counts a source's own documents only", () => {
  it("a depository statement kept in the broker's account does not make the broker's funds statement up to date", async () => {
    const { db, close } = await testDb();
    at("2026-04-20");
    const z = await repo.createAccount(db, { name: "Kite", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const share = await repo.createInstrument(db, { kind: "equity", name: "Sample Ltd", symbol: "SAMPLE", isin: "INE000A01010", currency: "INR", assetClass: "equity", geography: "india" });
    const led = await repo.createImportBatch(db, { source: "zerodha_ledger", accountId: z.id, filename: "ledger-2025-26.xlsx", sha256: "led", storedPath: null, rowCount: 1, params: { period: { from: "2025-04-01", to: "2026-03-31" } } });
    await cash(db, z, "2025-06-10", "DEPOSIT", "1000", led.id);
    at("2026-12-20");
    const cas = await repo.createImportBatch(db, { source: "nsdl_cdsl_cas", accountId: z.id, filename: "cas-2026-11.pdf", sha256: "cas", storedPath: null, rowCount: 0, params: { period: { from: "2026-11-01", to: "2026-11-30" } } });
    await repo.addCheckpoint(db, { accountId: z.id, date: "2026-11-30", kind: "holding", instrumentId: share.id, quantity: D(10), currency: "INR", source: "nsdl_cdsl_cas", importBatchId: cas.id });
    at("2026-12-21");
    const row = (await sourcesOverview(db, "2026-12-21", { withOpenItems: false })).groups.flatMap((g) => g.sources).find((x) => x.id === "zerodha")!;
    expect(row.due!.lastCovered).toBe("2026-03-31");
    expect(row.due!.status).toBe("overdue");
    close();
  });
});
