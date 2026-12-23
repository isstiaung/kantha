// "Compare with" on the Returns page: choosing the Nifty 50 or the S&P 500 makes the index's instrument
// when there is none, as a recorded decision (instrument.create, so it replays after Start over), and its prices come from the
// feed like any instrument's (Yahoo: ^NSEI, ^GSPC, the tickers resolveBenchmarks already knows). Taking one away deletes
// the index it made (instrument.delete, recorded too); a holding that stands for a benchmark is never deleted from here.

import type { Db } from "@/core/db/drizzle";
import type { Instrument } from "@/core/db/schema";
import { perform } from "@/core/decisions";
import * as repo from "@/core/repo";
import { t } from "@/strings";
import { BENCHMARKS, resolveBenchmarks, type BenchmarkId } from "./benchmarks";

/** The instrument each benchmark is made as: an index, tagged with the benchmark and carrying the ticker its feed knows. */
export function benchmarkInstrumentInput(id: BenchmarkId): repo.InstrumentInput {
  const base = { kind: "index" as const, isin: null, exchange: null, subClass: null, liquidity: "liquid" as const, priceSource: null, manualValued: false, notes: "Made by Returns → Compare with, to compare the portfolio with it. It holds nothing." };
  switch (id) {
    case "nifty50":
      return { ...base, name: BENCHMARKS.nifty50.label, symbol: "^NSEI", currency: "INR", assetClass: "equity", geography: "india", identifiers: { benchmark: "nifty50" } };
    case "sp500":
      return { ...base, name: BENCHMARKS.sp500.label, symbol: "^GSPC", currency: "USD", assetClass: "equity", geography: "us", identifiers: { benchmark: "sp500" } };
  }
}

/** The instrument comparing with this benchmark: the one already standing for it, else a new index made by a recorded decision. */
export async function compareWith(db: Db, id: BenchmarkId): Promise<Instrument> {
  const existing = resolveBenchmarks(await repo.listInstruments(db))[id];
  if (existing) return existing;
  return perform(db, "instrument.create", benchmarkInstrumentInput(id));
}

/** Whether "stop comparing" may take this instrument away: an index that nothing else uses (never a holding of the user's). */
export async function canStopComparing(db: Db, instrument: Instrument): Promise<boolean> {
  return instrument.kind === "index" && (await repo.instrumentDeleteBlockers(db, instrument.id)).length === 0;
}

/** Stops comparing with the benchmark: its index is deleted by a recorded decision. Refused for anything but an unused index. */
export async function stopComparing(db: Db, id: BenchmarkId): Promise<void> {
  const instrument = resolveBenchmarks(await repo.listInstruments(db))[id];
  if (!instrument) return;
  if (!(await canStopComparing(db, instrument))) throw new Error(t("returns.compare.cannotStop", { name: instrument.name }));
  await perform(db, "instrument.delete", { id: instrument.id });
}
