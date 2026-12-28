import { asc } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { prices } from "@/core/db/schema";
import { testDb } from "@/core/db/testing";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";

describe("allPrices", () => {
  it("gives what a row-by-row read gives: instruments apart, days in order across currencies and sources, prices to the last digit", async () => {
    const { db } = await testDb();
    const ids: string[] = [];
    for (const name of ["A", "B", "C"]) ids.push((await repo.createInstrument(db, { kind: "mf", name, currency: "INR", assetClass: "equity", geography: "india" } as unknown as repo.InstrumentInput)).id);
    expect(await repo.allPrices(db)).toEqual([]);
    const p = (i: number, date: string, price: string, currency = "INR", source = "mfapi") => ({ instrumentId: ids[i]!, date, price: D(price), currency, source });
    await repo.upsertPrices(db, [
      p(1, "2024-01-03", "52.4"), p(1, "2024-01-01", "52.10"), p(1, "2024-01-02", "0.0123456789012345678", "INR", "manual"),
      p(0, "2024-01-02", "123456789012345.123456789"), p(0, "2023-12-31", "1", "USD", "yahoo"), p(0, "2024-01-01", "0"),
      p(2, "2020-02-29", "-3.5"),
    ]);
    const plain = await db.select().from(prices).orderBy(asc(prices.instrumentId), asc(prices.date));
    const read = await repo.allPrices(db);
    const text = (rows: typeof plain) => rows.map((r) => [r.instrumentId, r.date, r.price.toFixed(), r.currency, r.source].join("|"));
    expect(text(read)).toEqual(text(plain));
    expect(read).toHaveLength(7);
    // and a price written after is in the next read
    await repo.upsertPrices(db, [p(2, "2020-03-01", "4")]);
    expect(await repo.allPrices(db)).toHaveLength(8);
  });
});
