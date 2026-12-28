// "Compare with" on Returns: the choice makes the index as a recorded decision, the feed prices it by its
// ticker, it replays after Start over, and taking it away never deletes a holding. Synthetic data.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { loadSetup, parseSetup, serialiseSetup } from "@/core/decisions/file";
import { pricedByFeed } from "@/core/market/autofetch";
import { sourceIdsFor } from "@/core/market/resolve";
import { yahooSymbolFor } from "@/core/market/sources/yahoo";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { compareWith, stopComparing } from "./benchmarkChoice";
import { resolveBenchmarks } from "./benchmarks";

const INDICES = ["nifty50", "sp500"] as const;

describe("Compare with", () => {
  it("makes each index once, priced by the feed under its ticker, and it replays", async () => {
    const one = await testDb();
    for (const id of INDICES) await compareWith(one.db, id);
    for (const id of INDICES) await compareWith(one.db, id); // a second choice makes nothing more
    const made = await repo.listInstruments(one.db);
    expect(made.length).toBe(2);
    const resolved = resolveBenchmarks(made);
    expect(INDICES.map((id) => [id, resolved[id]?.kind, yahooSymbolFor(resolved[id]!), resolved[id]!.currency])).toEqual([
      ["nifty50", "index", "^NSEI", "INR"],
      ["sp500", "index", "^GSPC", "USD"],
    ]);
    for (const i of made) {
      expect(pricedByFeed(i)).toBe(true);
      expect(sourceIdsFor(i)[0]).toBe("yahoo");
    }
    // the choices are decisions: Start over brings the same indices back
    const two = await testDb();
    await loadSetup(two.db, parseSetup(await serialiseSetup(one.db)));
    const again = resolveBenchmarks(await repo.listInstruments(two.db));
    expect(INDICES.map((id) => again[id]?.symbol)).toEqual(["^NSEI", "^GSPC"]);
    one.close();
    two.close();
  });

  it("uses an index already there instead of making another", async () => {
    const { db, close } = await testDb();
    const mine = await repo.createInstrument(db, { kind: "index", name: "NIFTY", symbol: "^NSEI", currency: "INR", assetClass: "equity", geography: "india", identifiers: {} });
    expect((await compareWith(db, "nifty50")).id).toBe(mine.id);
    expect((await repo.listInstruments(db)).length).toBe(1);
    close();
  });

  it("stopping deletes only the index it made, as a decision that replays; a holding standing for a benchmark stays", async () => {
    const one = await testDb();
    await compareWith(one.db, "nifty50");
    await stopComparing(one.db, "nifty50");
    expect(resolveBenchmarks(await repo.listInstruments(one.db)).nifty50).toBeUndefined();
    const two = await testDb();
    await loadSetup(two.db, parseSetup(await serialiseSetup(one.db)));
    expect(await repo.listInstruments(two.db)).toEqual([]);

    // an index fund held, known to the feed by the index's own symbol: it stands for the benchmark, and is never deleted from Returns
    const account = await repo.createAccount(one.db, { institution: "Sample Broking", name: "Demat", type: "broker", currency: "INR", country: "IN" });
    const fund = await repo.createInstrument(one.db, { kind: "etf", name: "Sample S&P 500 fund", symbol: "SAMPLESPX", currency: "USD", assetClass: "equity", geography: "us", identifiers: { yahoo: "^GSPC" } });
    await repo.createTransaction(one.db, { accountId: account.id, instrumentId: fund.id, type: "REWARD", tradeDate: "2026-01-01", quantity: D(2), price: null, amount: D(500), fees: D(0), taxes: D(0), currency: "USD", narration: null, notes: null });
    expect((await compareWith(one.db, "sp500")).id).toBe(fund.id);
    await expect(stopComparing(one.db, "sp500")).rejects.toThrow(/stays/);
    expect((await repo.listInstruments(one.db)).map((i) => i.id)).toEqual([fund.id]);
    one.close();
    two.close();
  });
});
