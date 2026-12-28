// What a refresh changes on the ledger: rebuilt inside the ledger lock, the same whichever lands first, and nothing
// written after Start over.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import type { Db } from "@/core/db/drizzle";
import { D } from "@/core/model/decimal";
import type { IsoDate } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { commitImport } from "@/core/importers/commit";
import { withLedgerLock } from "@/core/ledgerLock";
import { createRefreshRunner } from "@/core/market/autofetch";
import { getMarketSettings } from "@/core/market/refresh";
import { fakeHttp, response } from "@/core/market/testutil";
import { refreshWithFollowUps } from "./afterRefresh";
import { reconstructHoldings } from "./reconstruct";

const ISIN = "INF000S01010";
const CLOSES: [IsoDate, number][] = [["2023-12-29", 98], ["2024-01-02", 100], ["2024-01-03", 101.5], ["2024-01-04", 103.25], ["2024-01-05", 104]];

/** A fund's NAV history as mfapi serves it: a fund's reconstructed units are costed at the NAV of their day, a share's are not. */
function navs(closes: [IsoDate, number][]): string {
  const data = [...closes].reverse().map(([d, nav]) => ({ date: `${d.slice(8, 10)}-${d.slice(5, 7)}-${d.slice(0, 4)}`, nav: nav.toFixed(5) }));
  return JSON.stringify({ meta: { scheme_code: 100001, scheme_name: "Sample Fund - Direct Plan - Growth" }, data, status: "SUCCESS" });
}

async function world() {
  const { db, close } = await testDb();
  const broker = await repo.createAccount(db, { name: "Demat", institution: "Broker", type: "broker", currency: "INR", country: "IN" });
  const stock = await repo.createInstrument(db, { kind: "mf", name: "Sample Fund", symbol: "SAMPLE", isin: ISIN, currency: "INR", assetClass: "equity", geography: "india", identifiers: { amfi: "100001" } });
  return { db, close, broker, stock };
}

/** The Tax P&L's dividend on 10 units the ledger never bought, and the rebuild after it, as the import does: holding the ledger. */
async function importDividend(db: Db, brokerId: string, stockId: string) {
  await withLedgerLock(db, async () => {
    await commitImport(db, {
      source: "zerodha_taxpnl",
      accountId: brokerId,
      currency: "INR",
      filename: "taxpnl.xlsx",
      sha256: "tp",
      storedPath: null,
      params: { period: { from: "2023-04-01", to: "2024-03-31" } },
      checkpoint: null,
      fresh: [],
      reportedIncome: [{ kind: "DIVIDEND", date: "2024-01-05", instrumentId: stockId, symbol: "SAMPLE", isin: ISIN, quantity: D(10), perUnit: D(2), amount: D(20), currency: "INR" }],
    });
    await reconstructHoldings(db, brokerId);
  });
}

const fetchPrices = (db: Db) => refreshWithFollowUps(db, fakeHttp([{ match: "/mf/100001", respond: () => response(200, navs(CLOSES)) }]), { asOf: "2024-01-08", fx: false, sleep: async () => undefined, delayMs: 0 });

/** The ledger by content: no ids, batches or timestamps. */
async function ledger(db: Db): Promise<string[]> {
  const names = new Map([...(await repo.listAccounts(db)).map((a) => [a.id, a.name] as const), ...(await repo.listInstruments(db)).map((i) => [i.id, i.symbol ?? i.name] as const)]);
  return (await repo.allTransactions(db))
    .map((t) => JSON.stringify([names.get(t.accountId), t.instrumentId ? names.get(t.instrumentId) : null, t.type, t.tradeDate, t.quantity?.toFixed() ?? null, t.price?.toFixed() ?? null, t.amount.toFixed(), t.currency, t.narration, t.notes, t.raw]))
    .sort();
}

describe("a reconstruction read prices: rebuilt over the ones a refresh stores", () => {
  it("gives the same ledger whether the prices land before, after or while the import rebuilds", async () => {
    const before = await world();
    await fetchPrices(before.db);
    await importDividend(before.db, before.broker.id, before.stock.id);

    const after = await world();
    await importDividend(after.db, after.broker.id, after.stock.id);
    // without prices the 10 units arrived at no cost: the ledger depends on the prices
    const unpriced = await ledger(after.db);
    expect(unpriced).not.toEqual(await ledger(before.db));
    await fetchPrices(after.db);

    const together = await world();
    await Promise.all([importDividend(together.db, together.broker.id, together.stock.id), fetchPrices(together.db)]);

    const expected = await ledger(before.db);
    expect(expected.some((row) => row.includes('"1032.5"'))).toBe(true); // 10 units at the close of 4 Jan 2024
    expect(await ledger(after.db)).toEqual(expected);
    expect(await ledger(together.db)).toEqual(expected);
    for (const w of [before, after, together]) w.close();
  });
});

describe("Start over waits for the refresh in flight", () => {
  it("drops what was queued, and nothing the refresh writes lands on the emptied database", async () => {
    const { db, close, stock } = await world();
    let serve!: () => void;
    const served = new Promise<void>((r) => (serve = r));
    const http = fakeHttp([{ match: "/mf/100001", respond: async () => (await served, response(200, navs(CLOSES))) }]);
    let runs = 0;
    const runner = createRefreshRunner(db, (opts) => {
      runs++;
      return refreshWithFollowUps(db, http, { ...opts, asOf: "2024-01-08", fx: false, sleep: async () => undefined, delayMs: 0 });
    });
    const inFlight = runner.refresh({});
    const queued = runner.fetchMissing([stock.id]);
    await new Promise((r) => setTimeout(r, 0));
    const reset = runner.runAlone(() => withLedgerLock(db, () => repo.resetAllData(db)));
    // the feed answers only now: its prices, splits and settings are written before the reset, not after
    serve();
    expect((await inFlight).instruments[0]).toMatchObject({ fetched: 5 });
    await reset;
    expect(await queued).toBeNull();
    expect(runs).toBe(1);
    expect(await repo.pricesFor(db, stock.id)).toEqual([]);
    expect(await repo.listInstruments(db)).toEqual([]);
    expect(await repo.getSetting(db, "market")).toBeUndefined();
    expect((await getMarketSettings(db)).lastRefreshAt).toBeNull();
    close();
  });
});
