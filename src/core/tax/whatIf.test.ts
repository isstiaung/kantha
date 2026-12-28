import { describe, expect, it } from "vitest";
import type { Account, FxRate, Instrument, Price, Transaction } from "@/core/db/schema";
import { buildAnalytics } from "@/core/analytics/context";
import { buy, mkAccount, mkFx, mkInstrument, mkPrice, mkTxn, sell } from "@/core/engine/testutil";
import { capitalGains, type CapitalGainsOptions } from "./gains";
import { ledgerOn, saleLines, taxBase, whatIfSell, yearWith, type WhatIfInput, type WhatIfOptions, type WhatIfSale } from "./whatIf";

const broker = mkAccount({ id: "broker", type: "broker" });
const folio = mkAccount({ id: "folio", type: "mf_folio_set" });
const bank = mkAccount({ id: "bank", type: "bank" });
const abroad = mkAccount({ id: "abroad", type: "broker", currency: "USD", country: "US" });
const pension = mkAccount({ id: "pension", type: "nps" });
const ACCOUNTS: Account[] = [broker, folio, bank, abroad, pension];

const SHARE = mkInstrument({ id: "SHARE", kind: "equity", exchange: "NSE", isin: "INE000A01011", name: "Sample Limited" });
const SHARE2 = mkInstrument({ id: "SHARE2", kind: "equity", exchange: "NSE", isin: "INE000B01019", name: "Second Sample Limited" });
const EQMF = mkInstrument({ id: "EQMF", kind: "mf", isin: "INF000A01AA1", name: "Sample Flexi Cap Fund" });
const USSHARE = mkInstrument({ id: "USSHARE", kind: "equity", geography: "us", exchange: "US", currency: "USD", name: "Sample Inc" });
const FD = mkInstrument({ id: "FD", kind: "fd", assetClass: "debt", subClass: "FD", name: "Sample Bank FD" });
const NPS = mkInstrument({ id: "NPS", kind: "nps_scheme", assetClass: "equity", symbol: "NPS-SMP-E-T1", name: "Sample Pension Scheme E" });
const INSTRUMENTS: Instrument[] = [SHARE, SHARE2, EQMF, USSHARE, FD, NPS];

const DAY = "2026-12-20";
const FX: FxRate[] = [mkFx("USD", "INR", "2015-01-01", 80), mkFx("USD", "INR", DAY, 80)];
const analytics = (transactions: Transaction[], prices: Price[] = []) => buildAnalytics({ transactions, instruments: INSTRUMENTS, accounts: ACCOUNTS, prices, fxRates: FX, valuations: [] });
const ask = (transactions: Transaction[], prices: Price[], input: Partial<WhatIfInput> & Pick<WhatIfInput, "instrumentId">, options: WhatIfOptions = {}) =>
  whatIfSell(analytics(transactions, prices), { accountId: "broker", day: DAY, ...input }, options);
function sold(r: ReturnType<typeof whatIfSell>): WhatIfSale {
  if (!r.ok) throw new Error(`no answer: ${r.code}`);
  return r;
}
/** The year's estimate of a ledger in which the sale was really made, less the same ledger without it. */
const reallyAdds = (transactions: Transaction[], sale: Transaction, options: CapitalGainsOptions = {}): string => {
  const fy = +sale.tradeDate.slice(0, 4) - (+sale.tradeDate.slice(5, 7) >= 4 ? 0 : 1);
  const total = (rows: Transaction[]) => capitalGains(analytics(rows), { ...options, fromFy: fy, throughFy: fy }).years.find((y) => y.fy === fy)!.estimate.total;
  return total([...transactions, sale]).minus(total(transactions)).toFixed();
};

describe("what if I sell: the lots a sale takes and what it adds to the year's tax", () => {
  it("takes the oldest units first: a FIFO prefix, each lot with its days held and its term on the day", () => {
    const rows = [buy("broker", "SHARE", "2024-01-10", 10, 100), buy("broker", "SHARE", "2026-06-01", 10, 150)];
    const r = sold(ask(rows, [mkPrice("SHARE", DAY, 200)], { instrumentId: "SHARE", units: 15 }));
    expect(r.lots.map((l) => [l.acquired, l.units.toFixed(), l.cost.toFixed(), l.proceeds.toFixed(), l.heldDays, l.term, l.bucket, l.section])).toEqual([
      ["2024-01-10", "10", "1000", "2000", 1075, "long", "long|112A|12.5", "198"],
      ["2026-06-01", "5", "750", "1000", 202, "short", "short|111A|20", "196"],
    ]);
    expect([r.unitsHeld.toFixed(), r.units.toFixed(), r.proceeds.toFixed(), r.fy, r.taxClass]).toEqual(["20", "15", "3000", 2026, "listed_equity"]);
    expect([r.gains.plain.toFixed(), r.gains.forTax.toFixed(), r.gains.longTerm.toFixed(), r.gains.shortTerm.toFixed()]).toEqual(["1250", "1250", "1000", "250"]);
    expect(r.gains.buckets.map((b) => [b.key, b.lots, b.units.toFixed(), b.gain.toFixed()])).toEqual([
      ["long|112A|12.5", 1, "10", "1000"],
      ["short|111A|20", 1, "5", "250"],
    ]);
    // the long-term 1000 is inside the yearly exemption; the short-term 250 at 20% and 4% cess
    expect([r.tax.added.toFixed(), r.tax.complete, r.exemption.usedWithout.toFixed(), r.exemption.usedWith.toFixed(), r.leaves.toFixed()]).toEqual(["52", true, "0", "1000", "2948"]);
    expect([r.price.perUnit.toFixed(), r.price.date, r.price.source, r.price.currency, r.price.stale]).toEqual(["200", DAY, "price", "INR", false]);
    expect([r.sure, r.notes, r.waiting]).toEqual([true, ["charges_not_estimated"], []]);
    // the same as a ledger in which the sale was made
    expect(reallyAdds(rows, sell("broker", "SHARE", DAY, 15, 200))).toBe("52");
  });

  it("this year's losses and losses brought forward come off by themselves: the answer is the year with the sale less the year without", () => {
    const rows = [
      // FY 2025-26: a short-term loss of 3000, carried forward
      buy("broker", "SHARE2", "2025-04-10", 10, 1000),
      sell("broker", "SHARE2", "2025-09-10", 10, 700),
      // this year: a short-term loss of 1000
      buy("folio", "EQMF", "2026-05-01", 100, 50),
      sell("folio", "EQMF", "2026-08-01", 100, 40),
      buy("broker", "SHARE", "2026-04-10", 10, 100),
    ];
    const r = sold(ask(rows, [mkPrice("SHARE", DAY, 600)], { instrumentId: "SHARE", units: 10 }));
    // gain 5000 − 1000 − 3000 = 1000 at 20%, and cess
    expect([r.gains.shortTerm.toFixed(), r.tax.without.total.toFixed(), r.tax.with.total.toFixed(), r.tax.added.toFixed()]).toEqual(["5000", "0", "208", "208"]);
    expect([r.lossesCarried.without.shortTerm.toFixed(), r.lossesCarried.with.shortTerm.toFixed()]).toEqual(["4000", "0"]);
    // this year's loss is in the gain's own bucket (short-term equity) and nets there; last year's is brought forward against what is left
    expect(r.settlement.with.setOff.map((s) => `${s.from} ${s.lossFy} ${s.amount.toFixed()}`)).toEqual(["carried 2025 3000"]);
    expect(reallyAdds(rows, sell("broker", "SHARE", DAY, 10, 600))).toBe("208");
    // half the units: the gain of 2500 is under the losses, so the sale adds nothing and uses up 2500 of them
    const half = sold(ask(rows, [mkPrice("SHARE", DAY, 600)], { instrumentId: "SHARE", units: 5 }));
    expect([half.tax.added.toFixed(), half.lossesCarried.with.shortTerm.toFixed(), half.leaves.toFixed()]).toEqual(["0", "1500", "3000"]);
  });

  it("the yearly exemption: free up to the limit, 12.5% over it, and nothing free once the year has used it", () => {
    const rows = [buy("broker", "SHARE", "2024-01-10", 1000, 100)];
    const prices = [mkPrice("SHARE", DAY, 300)];
    const within = sold(ask(rows, prices, { instrumentId: "SHARE", units: 500 }));
    expect([within.gains.longTerm.toFixed(), within.tax.added.toFixed(), within.exemption.usedWith.toFixed()]).toEqual(["100000", "0", "100000"]);
    const over = sold(ask(rows, prices, { instrumentId: "SHARE", units: 1000 }));
    // 200000 − 125000 = 75000 at 12.5% = 9375, and 4% cess
    expect([over.gains.longTerm.toFixed(), over.tax.added.toFixed(), over.exemption.limit!.toFixed(), over.exemption.usedWith.toFixed(), over.leaves.toFixed()]).toEqual(["200000", "9750", "125000", "125000", "290250"]);
    // the limit already used by a sale earlier in the year
    const used = [...rows, buy("broker", "SHARE2", "2024-01-10", 1000, 100), sell("broker", "SHARE2", "2026-06-01", 1000, 225)];
    const after = sold(ask(used, prices, { instrumentId: "SHARE", units: 500 }));
    expect([after.exemption.usedWithout.toFixed(), after.tax.added.toFixed()]).toEqual(["125000", "13000"]);
  });

  it("units from an amount are cut down to the holding's own units; more than is held sells everything", () => {
    const share = [buy("broker", "SHARE", "2024-01-10", 10, 100)];
    const prices = [mkPrice("SHARE", DAY, 300), mkPrice("EQMF", DAY, 30)];
    const three = sold(ask(share, prices, { instrumentId: "SHARE", amountInr: 1000 }));
    expect([three.units.toFixed(), three.proceeds.toFixed(), three.notes]).toEqual(["3", "900", ["charges_not_estimated", "cut_to_holding_units"]]);
    expect(ask(share, prices, { instrumentId: "SHARE", amountInr: 100 })).toMatchObject({ ok: false, code: "nothing_to_sell" });
    const all = sold(ask(share, prices, { instrumentId: "SHARE", units: 50 }));
    expect([all.units.toFixed(), all.notes]).toEqual(["10", ["charges_not_estimated", "capped_at_holding"]]);
    // a fund's units go to three places
    const fund = sold(whatIfSell(analytics([buy("folio", "EQMF", "2024-01-10", "100.123", 10)], prices), { accountId: "folio", instrumentId: "EQMF", amountInr: 1000, day: DAY }));
    expect([fund.units.toFixed(), fund.notes]).toEqual(["33.333", ["charges_not_estimated", "cut_to_holding_units", "exit_load_not_known"]]);
  });

  it("no price known is a code; a given price is used and said to be given", () => {
    const rows = [buy("broker", "SHARE", "2024-01-10", 10, 100)];
    const none = ask(rows, [], { instrumentId: "SHARE", units: 5 });
    expect(none).toMatchObject({ ok: false, code: "no_price" });
    expect(!none.ok && none.unitsHeld!.toFixed()).toBe("10");
    const given = sold(ask(rows, [], { instrumentId: "SHARE", units: 5, price: 250 }));
    expect([given.price.source, given.price.date, given.price.perUnit.toFixed(), given.proceeds.toFixed(), given.gains.longTerm.toFixed()]).toEqual(["given", null, "250", "1250", "750"]);
    // a price older than the app takes for current is used, and said to be old
    const old = sold(ask(rows, [mkPrice("SHARE", "2026-11-01", 240)], { instrumentId: "SHARE", units: 5 }));
    expect([old.price.perUnit.toFixed(), old.price.date, old.price.stale, old.notes.includes("price_stale")]).toEqual(["240", "2026-11-01", true, true]);
    // nothing held in that account, and an instrument the app does not have
    expect(whatIfSell(analytics(rows, []), { accountId: "folio", instrumentId: "SHARE", units: 5, day: DAY })).toMatchObject({ ok: false, code: "nothing_held" });
    expect(ask(rows, [], { instrumentId: "NOPE", units: 5 })).toMatchObject({ ok: false, code: "unknown_instrument" });
  });

  it("an FD or a pension account is not a capital asset: a code and what it pays instead, never a number", () => {
    const rows = [buy("bank", "FD", "2026-05-01", 1, 100_000), buy("pension", "NPS", "2022-05-01", 10, 100)];
    const a = analytics(rows, [mkPrice("NPS", DAY, 150)]);
    expect(whatIfSell(a, { accountId: "bank", instrumentId: "FD", units: 1, day: DAY })).toEqual({ ok: false, code: "not_capital", instead: "interest", unitsHeld: null });
    expect(whatIfSell(a, { accountId: "pension", instrumentId: "NPS", units: 5, day: DAY })).toEqual({ ok: false, code: "not_capital", instead: "retirement", unitsHeld: null });
  });

  it("a share listed abroad: its price in its own currency at the day's rate, short-term at slab rates until 24 months", () => {
    const rows = [buy("abroad", "USSHARE", "2025-01-10", 10, 100, { currency: "USD" })];
    const a = analytics(rows, [mkPrice("USSHARE", DAY, 150, "USD")]);
    const input = { accountId: "abroad", instrumentId: "USSHARE", units: 10, day: DAY };
    const r = sold(whatIfSell(a, input));
    expect([r.price.perUnit.toFixed(), r.price.currency, r.price.rateToInr.toFixed(), r.price.rateDate, r.price.stale, r.proceeds.toFixed()]).toEqual(["150", "USD", "80", DAY, false, "120000"]);
    expect(r.lots.map((l) => [l.term, l.bucket, l.foreignCurrency, l.longTermFrom])).toEqual([["short", "short|normal|slab", true, "2027-01-11"]]);
    // no slab rate: the amount at slab rates, no tax on it, and the answer says it is not whole
    expect([r.tax.added.toFixed(), r.tax.slabTaxableAdded.toFixed(), r.tax.complete, r.notes.includes("slab_rate_needed"), r.leaves.toFixed()]).toEqual(["0", "40000", false, true, "120000"]);
    expect([r.sure, r.reasons]).toEqual([false, ["fx_conversion_rule"]]);
    expect(r.waiting.map((w) => [w.why, w.sellOn, w.taxAdded.toFixed(), w.complete])).toEqual([["long_term", "2027-01-11", "5200", false]]);
    // with the owner's rate: 30% and cess now, 12.5% and cess after 24 months
    const rated = sold(whatIfSell(a, input, { slabRate: 30 }));
    expect([rated.tax.added.toFixed(), rated.tax.complete, rated.leaves.toFixed()]).toEqual(["12480", true, "107520"]);
    expect(rated.waiting.map((w) => [w.why, w.turnsOn, w.sellOn, w.daysToWait, w.units.toFixed(), w.taxAdded.toFixed(), w.saves.toFixed(), w.complete, w.assumes])).toEqual([["long_term", "2027-01-10", "2027-01-11", 22, "10", "5200", "7280", true, "same_price"]]);
    // a currency with no rate at all
    const noRate = buildAnalytics({ transactions: rows, instruments: INSTRUMENTS, accounts: ACCOUNTS, prices: [mkPrice("USSHARE", DAY, 150, "USD")], fxRates: [], valuations: [] });
    expect(whatIfSell(noRate, input)).toMatchObject({ ok: false, code: "no_exchange_rate" });
  });

  it("a lot bought before 1 Feb 2018: stepped up to its 31 Jan 2018 value when that is known, at the actual cost and listed when not", () => {
    const rows = [buy("broker", "SHARE", "2017-01-10", 10, 100), buy("broker", "SHARE", "2019-01-10", 10, 100)];
    const prices = [mkPrice("SHARE", DAY, 300)];
    const known = sold(ask(rows, prices, { instrumentId: "SHARE", units: 20 }, { fmv2018: { INE000A01011: 150 } }));
    expect(known.lots.map((l) => [l.acquired, l.grandfathered, l.costBasis, (l.costForTax ?? l.cost).toFixed(), l.gainForTax.toFixed()])).toEqual([
      ["2017-01-10", true, "fmv_2018", "1500", "1500"],
      ["2019-01-10", false, "actual", "1000", "2000"],
    ]);
    expect([known.gains.plain.toFixed(), known.gains.forTax.toFixed()]).toEqual(["4000", "3500"]);
    expect([known.stepUp!.lots, known.stepUp!.units.toFixed(), known.stepUp!.costRaisedBy.toFixed(), known.stepUp!.missing, known.needs]).toEqual([1, "10", "500", 0, []]);
    const missing = sold(ask(rows, prices, { instrumentId: "SHARE", units: 20 }));
    expect([missing.gains.forTax.toFixed(), missing.stepUp!.costRaisedBy.toFixed(), missing.stepUp!.missing, missing.needs.map((n) => n.kind), missing.notes.includes("fmv_2018_missing")]).toEqual(["4000", "0", 1, ["fmv_2018"], true]);
    // only the newer lot: no step-up to speak of
    expect(sold(ask([rows[1]!], prices, { instrumentId: "SHARE", units: 5 })).stepUp).toBeNull();
  });

  it("the ledger is taken as it stood at the end of the day: later rows are left out and counted", () => {
    const rows = [buy("broker", "SHARE", "2024-01-10", 10, 100), sell("broker", "SHARE", "2027-02-01", 10, 500)];
    const r = sold(ask(rows, [mkPrice("SHARE", DAY, 200)], { instrumentId: "SHARE", units: 10 }));
    expect([r.unitsHeld.toFixed(), r.gains.longTerm.toFixed(), r.rowsAfterDay, r.notes.includes("rows_after_day_left_out")]).toEqual(["10", "1000", 1, true]);
  });
});

describe("what if I sell: waiting", () => {
  it("a lot that turns long-term within the window: the day its months complete, and the same sale the day after", () => {
    const rows = [buy("broker", "SHARE", "2026-01-10", 10, 100)];
    const prices = [mkPrice("SHARE", DAY, 300)];
    const r = sold(ask(rows, prices, { instrumentId: "SHARE", units: 10 }));
    // short-term today: 2000 at 20% and cess
    expect([r.lots[0]!.term, r.lots[0]!.longTermFrom, r.tax.added.toFixed()]).toEqual(["short", "2027-01-11", "416"]);
    expect(r.waiting.map((w) => [w.why, w.turnsOn, w.sellOn, w.daysToWait, w.fy, w.lots, w.units.toFixed(), w.taxAdded.toFixed(), w.exemptionUsed.toFixed(), w.saves.toFixed(), w.assumes])).toEqual([
      ["long_term", "2027-01-10", "2027-01-11", 22, 2026, 1, "10", "0", "2000", "416", "same_price"],
    ]);
    expect(r.notes).toContain("wait_assumes_same_price");
    // the same as ledgers in which the sale was made on each day
    expect([reallyAdds(rows, sell("broker", "SHARE", DAY, 10, 300)), reallyAdds(rows, sell("broker", "SHARE", "2027-01-11", 10, 300))]).toEqual(["416", "0"]);
    // held exactly 12 months is still short-term: the first long-term day is the next one
    const edge = sold(whatIfSell(analytics(rows, [mkPrice("SHARE", "2027-01-10", 300)]), { accountId: "broker", instrumentId: "SHARE", units: 10, day: "2027-01-10" }));
    // (1 April is inside the window from here, and offered too: long-term by then, and in next year's exemption)
    expect([edge.lots[0]!.term, edge.lots[0]!.heldDays, edge.waiting.map((w) => [w.why, w.sellOn, w.daysToWait])]).toEqual(["short", 365, [["long_term", "2027-01-11", 1], ["next_year_exemption", "2027-04-01", 81]]]);
    // outside the window nothing is offered; a longer window offers it
    const early = (waitDays?: number) => sold(whatIfSell(analytics(rows, [mkPrice("SHARE", "2026-09-01", 300)]), { accountId: "broker", instrumentId: "SHARE", units: 10, day: "2026-09-01" }, waitDays === undefined ? {} : { waitDays }));
    expect([early().lots[0]!.longTermFrom, early().waiting, early(200).waiting.map((w) => w.sellOn)]).toEqual([null, [], ["2027-01-11"]]);
  });

  it("several lots turning on different days: one comparison per day, each with the lots turned by then", () => {
    const rows = [buy("broker", "SHARE", "2024-01-10", 10, 100), buy("broker", "SHARE", "2026-01-10", 10, 100), buy("broker", "SHARE", "2026-02-10", 10, 100), buy("broker", "SHARE", "2026-11-10", 10, 100)];
    const r = sold(ask(rows, [mkPrice("SHARE", DAY, 300)], { instrumentId: "SHARE", units: 40 }));
    expect(r.lots.map((l) => [l.term, l.longTermFrom])).toEqual([
      ["long", null],
      ["short", "2027-01-11"],
      ["short", "2027-02-11"],
      ["short", null],
    ]);
    // today: three short-term lots, 6000 at 20% and cess
    expect(r.tax.added.toFixed()).toBe("1248");
    expect(r.waiting.map((w) => [w.sellOn, w.lots, w.units.toFixed(), w.taxAdded.toFixed(), w.saves.toFixed()])).toEqual([
      ["2027-01-11", 1, "10", "832", "416"],
      ["2027-02-11", 2, "20", "416", "832"],
    ]);
    expect(reallyAdds(rows, sell("broker", "SHARE", "2027-02-11", 40, 300))).toBe("416");
  });

  it("just before the year ends: on 1 April the sale would use the next year's untouched exemption", () => {
    const rows = [
      buy("broker", "SHARE", "2024-01-10", 100, 100),
      // this year's limit is used up by an earlier sale
      buy("broker", "SHARE2", "2024-01-10", 1000, 100),
      sell("broker", "SHARE2", "2026-06-01", 1000, 225),
    ];
    const day = "2027-03-20";
    const r = sold(whatIfSell(analytics(rows, [mkPrice("SHARE", day, 1100)]), { accountId: "broker", instrumentId: "SHARE", units: 100, day }));
    // 100000 long-term, all over the limit: 12.5% and cess
    expect([r.fy, r.exemption.usedWithout.toFixed(), r.tax.added.toFixed()]).toEqual([2026, "125000", "13000"]);
    expect(r.waiting.map((w) => [w.why, w.turnsOn, w.sellOn, w.daysToWait, w.fy, w.taxAdded.toFixed(), w.exemptionUsed.toFixed(), w.saves.toFixed()])).toEqual([["next_year_exemption", null, "2027-04-01", 12, 2027, "0", "100000", "13000"]]);
    expect(reallyAdds(rows, sell("broker", "SHARE", "2027-04-01", 100, 1100))).toBe("0");
    // a sale with nothing long-term in it has no exemption to wait for
    const short = [...rows, buy("broker", "EQMF", "2027-01-05", 10, 100)];
    const none = sold(whatIfSell(analytics(short, [mkPrice("EQMF", day, 150)]), { accountId: "broker", instrumentId: "EQMF", units: 10, day }));
    expect(none.waiting).toEqual([]);
    // and far from the year end it is not offered
    expect(sold(ask(rows, [mkPrice("SHARE", DAY, 1100)], { instrumentId: "SHARE", units: 100 })).waiting).toEqual([]);
  });

  it("a loss carried into next year is there on 1 April too: the comparison is of each year as it would stand", () => {
    const rows = [
      buy("broker", "SHARE", "2024-01-10", 100, 100),
      // a long-term loss of 30000 this year, with nothing to go against
      buy("broker", "SHARE2", "2024-01-10", 100, 1000),
      sell("broker", "SHARE2", "2026-06-01", 100, 700),
    ];
    const day = "2027-03-20";
    const r = sold(whatIfSell(analytics(rows, [mkPrice("SHARE", day, 2100)]), { accountId: "broker", instrumentId: "SHARE", units: 100, day }));
    // 200000 − 30000 − 125000 = 45000 at 12.5% and cess, on either day
    expect([r.tax.added.toFixed(), r.lossesCarried.without.longTerm.toFixed(), r.lossesCarried.with.longTerm.toFixed()]).toEqual(["5850", "30000", "0"]);
    expect(r.waiting.map((w) => [w.why, w.sellOn, w.taxAdded.toFixed(), w.saves.toFixed()])).toEqual([["next_year_exemption", "2027-04-01", "5850", "0"]]);
    expect(reallyAdds(rows, sell("broker", "SHARE", "2027-04-01", 100, 2100))).toBe("5850");
  });
});

describe("the cheaper route harvest and the waiting comparisons take", () => {
  it("lines from the instrument's own rows, settled in the one year, are the full replay's", () => {
    const usd = { currency: "USD" };
    const rows = [
      buy("broker", "SHARE", "2016-03-01", 30, 100, { fees: 3 }),
      buy("broker", "SHARE", "2019-03-01", 30, 140, { taxes: 7 }),
      mkTxn({ accountId: "broker", instrumentId: "SHARE", type: "SPLIT", tradeDate: "2020-05-01", quantity: 60, amount: 0 }),
      buy("broker", "SHARE", "2026-05-01", 40, 90),
      sell("broker", "SHARE", "2025-06-10", 20, 110, { fees: 4 }),
      buy("broker", "SHARE2", "2024-02-01", 50, 400),
      sell("broker", "SHARE2", "2026-06-10", 20, 250, { fees: 9 }),
      buy("folio", "EQMF", "2021-02-01", "333.333", "30.07"),
      sell("folio", "EQMF", "2026-10-03", "111.111", "55.5", { taxes: 1 }),
      buy("abroad", "USSHARE", "2025-08-01", 7, 310, usd),
      sell("abroad", "USSHARE", "2026-08-01", 3, 410, usd),
      // units moved in kind between two accounts keep their lots
      mkTxn({ accountId: "broker", instrumentId: "SHARE2", type: "WITHDRAWAL", tradeDate: "2026-11-01", quantity: 10, amount: 0 }),
      mkTxn({ accountId: "folio", instrumentId: "SHARE2", type: "DEPOSIT", tradeDate: "2026-11-01", quantity: 10, amount: 0 }),
    ];
    const options: CapitalGainsOptions = { slabRate: 30, surchargeRate: 10, fmv2018: { INE000A01011: 60 } };
    const a = analytics(rows, [mkPrice("SHARE", DAY, 150), mkPrice("SHARE2", DAY, 380)]);
    const ledger = ledgerOn(a, DAY);
    const base = taxBase(ledger, options, 2026);
    for (const [accountId, instrumentId, units, price] of [
      ["broker", "SHARE", 130, 150],
      ["broker", "SHARE2", 15, 380],
      ["folio", "SHARE2", 10, 380],
    ] as const) {
      const real = capitalGains(analytics([...rows, sell(accountId, instrumentId, DAY, units, price)]), options).years.find((y) => y.fy === 2026)!;
      const sale = { id: "hypothetical:test", accountId, instrumentId, day: DAY, units: sold(whatIfSell(a, { accountId, instrumentId, units, day: DAY }, options)).units, amount: sold(whatIfSell(a, { accountId, instrumentId, units, day: DAY }, options)).proceeds, currency: "INR", rateToInr: null };
      const cheap = yearWith(base, 2026, saleLines(ledger, [sale], options).lines.get(sale.id)!);
      const literal = sold(whatIfSell(a, { accountId, instrumentId, units, day: DAY }, options)).settlement.with;
      const shape = (y: typeof cheap) => ({
        buckets: y.buckets.map((b) => [b.key, b.gains.toFixed(6), b.losses.toFixed(6), b.setOffCurrent.toFixed(6), b.setOffCarried.toFixed(6), b.exemption.toFixed(6), b.taxable.toFixed(6), b.tax?.toFixed(6), b.surcharge?.toFixed(6)]),
        exemption: y.exemption.used.toFixed(6),
        carried: y.losses.carriedOut.map((l) => [l.fy, l.shortTerm.toFixed(6), l.longTerm.toFixed(6)]),
        total: y.estimate.total.toFixed(6),
        reasons: [...y.reasons].sort(),
      });
      expect(shape(cheap), `${accountId} ${instrumentId}`).toEqual(shape(real));
      expect(shape(literal), `${accountId} ${instrumentId}`).toEqual(shape(real));
    }
  });
});
