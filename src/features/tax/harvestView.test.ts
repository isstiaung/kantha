import { describe, expect, it } from "vitest";
import type { Account, Instrument, Price, Transaction } from "@/core/db/schema";
import { buildAnalytics } from "@/core/analytics/context";
import { buy, mkAccount, mkInstrument, mkPrice, sell } from "@/core/engine/testutil";
import { harvest, type HarvestOptions } from "@/core/tax";
import { en, placeholders } from "@/strings";
import {
  HARVEST_CAVEATS,
  HARVEST_SKIP_CODES,
  HARVEST_STOPS,
  combinationTexts,
  firstRows,
  gainDetail,
  harvestCaveatText,
  harvestCaveats,
  harvestSkipText,
  harvestSkips,
  lossDetail,
  lossesTogetherTexts,
  stoppedByText,
  type HarvestSkipRow,
} from "./harvestView";

const broker = mkAccount({ id: "broker", type: "broker" });
const folio = mkAccount({ id: "folio", type: "mf_folio_set" });
const bank = mkAccount({ id: "bank", type: "bank" });
const ACCOUNTS: Account[] = [broker, folio, bank];

const SHARE = mkInstrument({ id: "SHARE", kind: "equity", exchange: "NSE", isin: "INE000A01011", name: "Sample Limited" });
const SHARE2 = mkInstrument({ id: "SHARE2", kind: "equity", exchange: "NSE", isin: "INE000B01019", name: "Second Sample Limited" });
const SHARE3 = mkInstrument({ id: "SHARE3", kind: "equity", exchange: "NSE", isin: "INE000C01017", name: "Third Sample Limited" });
const EQMF = mkInstrument({ id: "EQMF", kind: "mf", isin: "INF000A01AA1", name: "Sample Flexi Cap Fund" });
const DEBTMF = mkInstrument({ id: "DEBTMF", kind: "mf", assetClass: "debt", isin: "INF000B01AA9", name: "Sample Liquid Fund" });
const FD = mkInstrument({ id: "FD", kind: "fd", assetClass: "debt", subClass: "FD", name: "Sample Bank FD" });
const INSTRUMENTS: Instrument[] = [SHARE, SHARE2, SHARE3, EQMF, DEBTMF, FD];
const nameOf = (id: string): string => INSTRUMENTS.find((i) => i.id === id)?.name ?? id;

const DAY = "2026-12-20";
const OLD = "2024-01-10"; // long-term on DAY
const NEW = "2026-06-01"; // short-term on DAY
const analytics = (transactions: Transaction[], prices: Price[]) => buildAnalytics({ transactions, instruments: INSTRUMENTS, accounts: ACCOUNTS, prices, fxRates: [], valuations: [] });
const run = (transactions: Transaction[], prices: Record<string, number>, options: HarvestOptions = {}) =>
  harvest(analytics(transactions, Object.entries(prices).map(([id, p]) => mkPrice(id, DAY, p))), DAY, options);
/** A sentence with nothing left to fill in, and not the key itself. */
const worded = (text: string): boolean => /\s/.test(text) && text.endsWith(".") && !text.startsWith("tax.") && placeholders(text).length === 0;

describe("harvesting: what was left out, and why", () => {
  it("counts each reason the module gives, names the holdings with no price, and says nothing of a reason that did not happen", () => {
    const r = run(
      [
        buy("broker", "SHARE", OLD, 100, 100),
        // no price on record
        buy("broker", "SHARE2", OLD, 10, 100),
        // not a capital asset
        buy("bank", "FD", "2025-01-10", 1, 100000),
      ],
      { SHARE: 300 },
    );
    const skips = harvestSkips(r);
    expect(skips.map((s) => [s.code, s.count, s.holdings.map((h) => h.instrumentId)])).toEqual([
      ["not_capital", 1, []],
      ["no_price", 1, ["SHARE2"]],
    ]);
    expect(skips.map((s) => harvestSkipText(s, nameOf))).toEqual([
      "1 holding is not taxed as a capital gain (an FD, an EPF, PPF or NPS account and the like), so there is nothing to harvest in it.",
      "1 holding has no price, so the app cannot say what a sale would bring: Second Sample Limited.",
    ]);
    expect(harvestSkips(run([buy("broker", "SHARE", OLD, 100, 100)], { SHARE: 300 }))).toEqual([]);
  });

  it("names a few holdings and only counts many", () => {
    const holdings = (n: number) => Array.from({ length: n }, (_, i) => ({ accountId: "broker", instrumentId: i % 2 === 0 ? "SHARE" : "SHARE2" }));
    const row = (n: number): HarvestSkipRow => ({ code: "no_exchange_rate", count: n, holdings: holdings(n) });
    expect(harvestSkipText(row(2), nameOf)).toBe("2 holdings are priced in a currency the app has no exchange rate for, so it cannot say what a sale would bring: Sample Limited and Second Sample Limited.");
    expect(harvestSkipText(row(6), nameOf)).toBe("6 holdings are priced in a currency the app has no exchange rate for, so it cannot say what a sale would bring.");
  });

  it("has a sentence for every reason, every caveat and every way a suggestion stops", () => {
    const rows: HarvestSkipRow[] = HARVEST_SKIP_CODES.flatMap((code) => [1, 7].flatMap((count) => [{ code, count, holdings: [] }, { code, count, holdings: Array.from({ length: count }, () => ({ accountId: "broker", instrumentId: "SHARE" })) }]));
    expect(rows.filter((row) => !worded(harvestSkipText(row, nameOf))).map((row) => `${row.code} ${row.count}`)).toEqual([]);
    expect(HARVEST_CAVEATS.filter((c) => !worded(harvestCaveatText(c)))).toEqual([]);
    expect(HARVEST_STOPS.filter((c) => !worded(stoppedByText(c)))).toEqual([]);
    // and no text for a code the module no longer gives
    expect(Object.keys(en.tax.harvest.caveats).sort()).toEqual([...HARVEST_CAVEATS].sort());
    expect(Object.keys(en.tax.harvest.stopped).sort()).toEqual([...HARVEST_STOPS].sort());
    expect(Object.keys(en.tax.harvest.skipped).sort()).toEqual([...HARVEST_SKIP_CODES, "no_priceNamed", "no_exchange_rateNamed"].sort());
  });
});

describe("harvesting: a suggestion in sentences", () => {
  it("a gain: the units and the price, why the sale stops, what the limit covers and the tax a later sale no longer bears", () => {
    const r = run([buy("broker", "SHARE", OLD, 100, 100), buy("broker", "SHARE", "2024-06-10", 100, 100), buy("folio", "EQMF", OLD, "1000.555", 10)], { SHARE: 1100, EQMF: 310 });
    const share = r.gains.find((g) => g.instrumentId === "SHARE")!;
    expect(gainDetail(share)).toEqual([
      "You hold 200 units; the sale takes 125 units.",
      "It takes 2 lots, the first bought on 10 Jan 2024.",
      "Counted at ₹1,100 a unit, the price of 20 Dec 2026.",
      "The sale stops where the limit is used up.",
      "Of the ₹1,25,000 gain booked, the yearly limit covers ₹1,25,000.",
      "Future tax saved is 12.5% of the ₹1,25,000 the limit covers, ₹15,625: bought back, the units cost that much more.",
    ]);
    // every caveat on any suggestion, once: a fund adds the exit load
    expect(harvestCaveats(r)).toEqual(["fresh_holding_period", "charges_not_estimated", "exit_load_not_known"]);
    expect(combinationTexts(r)).toEqual([
      // the fund books more tax-free gain for each rupee sold than the share, and its units go to three places
      "Selling the units below of 1 holding brings ₹1,29,166.46 and books a gain of ₹1,24,999.80. It uses ₹1,24,999.80 of the limit and leaves ₹0.20 of it.",
      "It adds no tax now, and saves ₹15,624.98 of tax on a later sale.",
      "How the app chose: the holdings with the most tax-free gain for each rupee sold come first, each taking what is left of the FY 2026-27 limit. A holding that would use less than 1% of the limit is not added.",
    ]);
  });

  it("a gain that ends at a short-term purchase says so", () => {
    const r = run([buy("broker", "SHARE", OLD, 10, 100), buy("broker", "SHARE", NEW, 10, 100)], { SHARE: 300 });
    expect(r.gains.map((g) => gainDetail(g)[3])).toEqual(["The sale stops before the next lot, which is still short-term."]);
  });

  it("losses: each by its term, what it saves against gains already booked, and all of them together", () => {
    const r = run(
      [
        // booked this year: a short-term gain of 5000
        buy("broker", "SHARE3", "2026-04-10", 10, 100),
        sell("broker", "SHARE3", "2026-09-10", 10, 600),
        // below cost: short-term 2000, and long-term 4000
        buy("broker", "SHARE", NEW, 10, 1000),
        buy("broker", "SHARE2", OLD, 10, 1000),
      ],
      { SHARE: 800, SHARE2: 600 },
    );
    expect(r.losses.map((l) => [l.instrumentId, l.loss.toFixed(), l.taxSaved.toFixed()])).toEqual([
      ["SHARE", "2000", "416"],
      ["SHARE2", "4000", "0"],
    ]);
    expect(lossDetail(r.losses[0]!)).toEqual([
      "You hold 10 units; the sale takes 10 units.",
      "It takes 1 lot, bought on 1 Jun 2026.",
      "Counted at ₹800 a unit, the price of 20 Dec 2026.",
      "The loss is ₹2,000 short-term and ₹0 long-term.",
    ]);
    expect(lossDetail(r.losses[1]!)[3]).toBe("The loss is ₹0 short-term and ₹4,000 long-term.");
    expect(lossesTogetherTexts(r)).toEqual([
      "All 2 booked together come to a loss of ₹6,000: they save ₹416 of tax this year, and carry forward ₹0 of short-term and ₹4,000 of long-term loss.",
      "The saving together is not the sum of the rows: each row counts the same gains.",
    ]);
    // long-term losses alone, with only a short-term gain booked: nothing saved, said as nothing
    const noSaving = run([buy("broker", "SHARE3", "2026-04-10", 10, 100), sell("broker", "SHARE3", "2026-09-10", 10, 600), buy("broker", "SHARE", OLD, 10, 1000), buy("broker", "SHARE2", OLD, 10, 1000)], { SHARE: 800, SHARE2: 600 });
    expect(lossesTogetherTexts(noSaving)[0]).toBe("All 2 booked together come to a loss of ₹6,000: they save ₹0 of tax this year, and carry forward ₹0 of short-term and ₹6,000 of long-term loss.");
    // one loss alone has no "together"
    expect(lossesTogetherTexts(run([buy("broker", "SHARE", NEW, 10, 1000)], { SHARE: 800 }))).toEqual([]);
  });

  it("a loss against a gain at the slab rate says the saving is not counted until the rate is set", () => {
    const rows = [buy("folio", "DEBTMF", "2026-04-10", 100, 100), sell("folio", "DEBTMF", "2026-09-10", 50, 150), buy("broker", "SHARE", NEW, 10, 1000)];
    const none = run(rows, { SHARE: 800, DEBTMF: 150 });
    expect([none.losses[0]!.complete, none.losses[0]!.caveats.includes("slab_rate_needed")]).toEqual([false, true]);
    expect(lossDetail(none.losses[0]!).at(-1)).toBe("It takes ₹2,000 off gains taxed at your slab rate. Your slab rate is not set, so the tax saved on that part is not counted.");
    expect(harvestCaveats(none)).toContain("slab_rate_needed");
    const set = run(rows, { SHARE: 800, DEBTMF: 150 }, { slabRate: "30" });
    expect([set.losses[0]!.complete, lossDetail(set.losses[0]!)]).toEqual([true, lossDetail(set.losses[0]!).slice(0, 4)]);
  });

  it("an empty ledger and a year with nothing to suggest give empty lists, not errors", () => {
    const empty = run([], {});
    expect([empty.gains, empty.losses, harvestSkips(empty), harvestCaveats(empty), combinationTexts(empty), lossesTogetherTexts(empty)]).toEqual([[], [], [], [], [], []]);
  });

  it("shows the first few rows of a long list until all are asked for", () => {
    const rows = Array.from({ length: 25 }, (_, n) => n);
    expect([firstRows(rows, false).length, firstRows(rows, true).length, firstRows(rows.slice(0, 10), false).length]).toEqual([10, 25, 10]);
  });
});
