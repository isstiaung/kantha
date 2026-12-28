// An Indian depository's consolidated statement (CAS) lists only what an Indian depository holds: securities with an
// Indian ISIN (INE…, INF…, IN0…), else one listed on NSE or BSE, else one priced in rupees. US-listed shares held through a
// platform are in no such statement, so To settle never asks for a CAS about them. Synthetic accounts and holdings.
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { Db } from "@/core/db/drizzle";
import { testDb } from "@/core/db/testing";
import type { Account, Instrument } from "@/core/db/schema";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { depositoryCanHold, openItems } from "./items";

beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-15T12:00:00"));
});
afterAll(() => {
  vi.useRealTimers();
});

const buy = (db: Db, a: Account, i: Instrument, currency: string) =>
  repo.createTransaction(db, { accountId: a.id, instrumentId: i.id, type: "BUY", tradeDate: "2026-10-10", quantity: D(2), price: D(100), amount: D(200), fees: ZERO, taxes: ZERO, currency, narration: "buy" });

async function usShare(db: Db, symbol: string, isin?: string) {
  return repo.createInstrument(db, { kind: "equity", name: `${symbol} Inc`, symbol, ...(isin ? { isin } : {}), exchange: "US", currency: "USD", assetClass: "equity", geography: "us" });
}

describe("holdings no Indian depository statement has confirmed", () => {
  it("which holdings an Indian depository can hold", () => {
    const i = (o: Partial<Instrument>) => ({ isin: null, exchange: null, currency: "INR", ...o }) as Instrument;
    expect(depositoryCanHold(i({ isin: "INE000A01010", exchange: "NSE" }))).toBe(true);
    expect(depositoryCanHold(i({ isin: "INF000A01011" }))).toBe(true);
    expect(depositoryCanHold(i({ isin: "IN0020240027", exchange: "NSE" }))).toBe(true);
    expect(depositoryCanHold(i({ exchange: "BSE" }))).toBe(true);
    // a T-bill with no ISIN or exchange, in rupees
    expect(depositoryCanHold(i({}))).toBe(true);
    expect(depositoryCanHold(i({ isin: "US0000000001", exchange: "US", currency: "USD" }))).toBe(false);
    expect(depositoryCanHold(i({ exchange: "US", currency: "USD" }))).toBe(false);
    expect(depositoryCanHold(i({ exchange: "NASDAQ", currency: "USD" }))).toBe(false);
    expect(depositoryCanHold(i({ currency: "USD" }))).toBe(false);
  });

  it("US shares held through a platform get no CAS item; Indian shares in a demat still do, counted alone", async () => {
    const { db, close } = await testDb();
    const us = await repo.createAccount(db, { name: "US Stocks", institution: "INDmoney", type: "broker", currency: "USD", country: "US" });
    const other = await repo.createAccount(db, { name: "Global", institution: "Sample Overseas Broker", type: "broker", currency: "USD", country: "US" });
    const demat = await repo.createAccount(db, { name: "Kite", institution: "Sample Broker", type: "broker", currency: "INR", country: "IN" });
    await buy(db, us, await usShare(db, "AAA"), "USD");
    await buy(db, us, await usShare(db, "BBB", "US0000000002"), "USD");
    await buy(db, other, await usShare(db, "CCC"), "USD");
    await buy(db, demat, await repo.createInstrument(db, { kind: "equity", name: "Sample Ltd", symbol: "SAMPLE", isin: "INE000A01010", exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" }), "INR");
    // a US share held in the demat account as well (it cannot be, but the item must not count it)
    await buy(db, demat, await usShare(db, "DDD"), "USD");
    const items = (await openItems(db, "2026-12-15")).filter((i) => i.id.startsWith("doubt:holdings:"));
    expect(items.map((i) => i.id)).toEqual([`doubt:holdings:${demat.id}`]);
    expect(items[0]!.title).toBe("Sample Broker · Kite: 1 holding no depository statement has confirmed");
    close();
  });
});
