// "Statements end on …, N days ago" is about statements: a record kept by hand (the CSV template) and other tools'
// exports are no statement, so an account whose only imports are those has no statement to be behind. Synthetic data.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import type { Account } from "@/core/db/schema";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { GHOSTFOLIO_SOURCE, TEMPLATE_SOURCE_ID } from "@/core/importers/interop/shared";
import { openItems } from "./items";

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

async function behindFor(source: string, params: Record<string, unknown> = {}, prefix = "gap:behind:"): Promise<string[]> {
  const { db, close } = await testDb();
  at("2024-06-30");
  const x = await repo.createAccount(db, { name: "Demat", institution: "ExampleX", type: "broker", currency: "INR", country: "IN" });
  const b = await repo.createImportBatch(db, { source, accountId: x.id, filename: "record.csv", sha256: `sha-${source}`, storedPath: null, rowCount: 2, params });
  await cash(db, x, "2024-05-02", "DEPOSIT", "5000", b.id);
  await cash(db, x, "2024-06-01", "WITHDRAWAL", "1000", b.id);
  at("2026-12-21");
  const ids = (await openItems(db, "2026-12-21")).filter((i) => i.id.startsWith(prefix)).map((i) => i.title);
  close();
  return ids;
}

describe("an account whose only imports are no statement is never 'behind'", () => {
  it("a record kept by hand, a Ghostfolio export: no 'statements end on' item", async () => {
    for (const source of [TEMPLATE_SOURCE_ID, GHOSTFOLIO_SOURCE]) {
      expect(await behindFor(source, { period: { from: "2024-05-01", to: "2024-06-30" } }), source).toEqual([]);
      expect(await behindFor(source), source).toEqual([]);
    }
  });

  it("a broker's own statement with the same rows still is", async () => {
    expect(await behindFor("generic_csv")).toEqual([expect.stringContaining("statements end on")]);
  });

  it("nor asked for a statement at all: its rows are the record", async () => {
    for (const source of [TEMPLATE_SOURCE_ID, GHOSTFOLIO_SOURCE]) expect(await behindFor(source, {}, "gap:none:"), source).toEqual([]);
  });
});
