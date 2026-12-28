import { describe, expect, it } from "vitest";
import type { Account, Instrument, Price, Transaction } from "@/core/db/schema";
import { buildAnalytics } from "@/core/analytics/context";
import { buy, mkAccount, mkInstrument, mkPrice, sell } from "@/core/engine/testutil";
import { capitalGains } from "./gains";
import { harvest, type GainHarvest, type HarvestOptions, type LossHarvest } from "./harvest";

const broker = mkAccount({ id: "broker", type: "broker" });
const folio = mkAccount({ id: "folio", type: "mf_folio_set" });
const bank = mkAccount({ id: "bank", type: "bank" });
const ACCOUNTS: Account[] = [broker, folio, bank];

const SHARE = mkInstrument({ id: "SHARE", kind: "equity", exchange: "NSE", isin: "INE000A01011", name: "Sample Limited" });
const SHARE2 = mkInstrument({ id: "SHARE2", kind: "equity", exchange: "NSE", isin: "INE000B01019", name: "Second Sample Limited" });
const SHARE3 = mkInstrument({ id: "SHARE3", kind: "equity", exchange: "NSE", isin: "INE000C01017", name: "Third Sample Limited" });
const EQMF = mkInstrument({ id: "EQMF", kind: "mf", isin: "INF000A01AA1", name: "Sample Flexi Cap Fund" });
const FD = mkInstrument({ id: "FD", kind: "fd", assetClass: "debt", subClass: "FD", name: "Sample Bank FD" });
const INSTRUMENTS: Instrument[] = [SHARE, SHARE2, SHARE3, EQMF, FD];

const DAY = "2026-12-20";
const OLD = "2024-01-10"; // long-term on DAY
const NEW = "2026-06-01"; // short-term on DAY
const analytics = (transactions: Transaction[], prices: Price[]) => buildAnalytics({ transactions, instruments: INSTRUMENTS, accounts: ACCOUNTS, prices, fxRates: [], valuations: [] });
const at = (prices: Record<string, number>): Price[] => Object.entries(prices).map(([id, p]) => mkPrice(id, DAY, p));
const run = (transactions: Transaction[], prices: Record<string, number>, options: HarvestOptions = {}) => harvest(analytics(transactions, at(prices)), DAY, options);
const gainRow = (g: GainHarvest) => [g.instrumentId, g.units.toFixed(), g.gain.toFixed(), g.exemptionUsed.toFixed(), g.futureTaxSaved.toFixed(), g.taxAdded.toFixed(), g.stoppedBy];
const lossRow = (l: LossHarvest) => [l.instrumentId, l.units.toFixed(), l.loss.toFixed(), l.shortTerm.toFixed(), l.longTerm.toFixed(), l.taxSaved.toFixed(), l.lossCarried.shortTerm.toFixed(), l.lossCarried.longTerm.toFixed(), l.coveredByExemption];

describe("harvest: gains within the yearly tax-free limit", () => {
  it("the unused limit is what the year's settlement has left; a holding is sold oldest lots first, just as far as the limit goes", () => {
    const rows = [
      // already sold this year: 25000 of long-term gain
      buy("broker", "SHARE3", OLD, 100, 100),
      sell("broker", "SHARE3", "2026-06-10", 100, 350),
      buy("broker", "SHARE", OLD, 100, 100),
      buy("broker", "SHARE", "2024-06-10", 100, 100),
    ];
    const r = run(rows, { SHARE: 1100 });
    expect([r.fy, r.exemption.limit!.toFixed(), r.exemption.used.toFixed(), r.exemption.unused.toFixed(), r.holdings]).toEqual([2026, "125000", "25000", "100000", 1]);
    // 1000 of gain a unit: all of the first lot, none of the second
    expect(r.gains.map(gainRow)).toEqual([["SHARE", "100", "100000", "100000", "12500", "0", "limit"]]);
    const g = r.gains[0]!;
    expect([g.unitsHeld.toFixed(), g.proceeds.toFixed(), g.ratePercent.toFixed(), g.lossesUsedUp.toFixed(), g.sure]).toEqual(["200", "110000", "12.5", "0", true]);
    expect(g.lots.map((l) => [l.acquired, l.units.toFixed(), l.term])).toEqual([[OLD, "100", "long"]]);
    expect([g.price.perUnit.toFixed(), g.price.date, g.price.source]).toEqual(["1100", DAY, "price"]);
    // what it costs to do, as codes
    expect(g.caveats).toEqual(["fresh_holding_period", "charges_not_estimated"]);
    // the year really comes out untaxed with that sale made
    const real = capitalGains(analytics([...rows, sell("broker", "SHARE", DAY, 100, 1100)], [])).years.find((y) => y.fy === 2026)!;
    expect([real.exemption.used.toFixed(), real.estimate.total.toFixed()]).toEqual(["125000", "0"]);
  });

  it("stops inside a lot; a share's units are whole, a fund's go to the places its own units have, and a fund's exit load is not known", () => {
    const r = run([buy("broker", "SHARE", OLD, 1000, 100), buy("folio", "EQMF", OLD, "1000.555", 10)], { SHARE: 400, EQMF: 310 });
    // 300 of gain a unit: 416.67 units fit, so 416 shares and 416.666 fund units
    expect(r.gains.map(gainRow)).toEqual([
      ["EQMF", "416.666", "124999.8", "124999.8", "15624.975", "0", "limit"],
      ["SHARE", "416", "124800", "124800", "15600", "0", "limit"],
    ]);
    expect(r.gains.map((g) => g.caveats.includes("exit_load_not_known"))).toEqual([true, false]);
    // together: the fund first (more gain a rupee sold); the 20 paise of the limit its cut units leave are not worth a second sale
    expect([r.combination.picks.map((p) => p.instrumentId), r.combination.unusedAfter.toFixed(), r.combination.exemptionUsed.toFixed()]).toEqual([["EQMF"], "0.2", "124999.8"]);
  });

  it("the combination adds no holding that would use under 1% of the limit", () => {
    // SHARE fills all but 1000 of the limit (124 units at 1000 of gain); SHARE2 could add 1000: under 1250, so it is left
    const small = run([buy("broker", "SHARE", OLD, 124, 100), buy("broker", "SHARE2", OLD, 1000, 1000)], { SHARE: 1100, SHARE2: 1100 });
    expect([small.combination.picks.map((p) => p.instrumentId), small.combination.unusedAfter.toFixed()]).toEqual([["SHARE"], "1000"]);
    // with 2000 left it is added
    const more = run([buy("broker", "SHARE", OLD, 123, 100), buy("broker", "SHARE2", OLD, 1000, 1000)], { SHARE: 1100, SHARE2: 1100 });
    expect([more.combination.picks.map((p) => [p.instrumentId, p.units.toFixed()]), more.combination.unusedAfter.toFixed()]).toEqual([[["SHARE", "123"], ["SHARE2", "20"]], "0"]);
  });

  it("a lot at a loss in front cannot be skipped: it is sold first and its loss nets against the gains behind it", () => {
    const r = run([buy("broker", "SHARE", OLD, 10, 2000), buy("broker", "SHARE", "2024-06-10", 200, 100)], { SHARE: 1100 });
    // the first 10 lose 9000; 134 of the next lot gain 134000
    expect(r.gains.map(gainRow)).toEqual([["SHARE", "144", "125000", "125000", "15625", "0", "limit"]]);
    expect([r.gains[0]!.lossesInPrefix.toFixed(), r.gains[0]!.caveats.includes("loss_lots_in_front")]).toEqual(["9000", true]);
  });

  it("only the long-term lots the queue starts with: the sale ends before the first short-term lot", () => {
    const r = run([buy("broker", "SHARE", OLD, 50, 100), buy("broker", "SHARE", NEW, 50, 100), buy("broker", "SHARE2", NEW, 500, 100)], { SHARE: 1100, SHARE2: 1100 });
    // SHARE: 50 long-term units, then short-term ones. SHARE2: nothing long-term in front
    expect(r.gains.map(gainRow)).toEqual([["SHARE", "50", "50000", "50000", "6250", "0", "short_term_lot"]]);
    expect(r.exemption.unused.toFixed()).toBe("125000");
  });

  it("when the limit is not reached the sale stops where the gain is highest: not through later lots that only lower it", () => {
    const r = run([buy("broker", "SHARE", OLD, 50, 100), buy("broker", "SHARE", "2024-06-10", 50, 2000)], { SHARE: 1100 });
    expect(r.gains.map(gainRow)).toEqual([["SHARE", "50", "50000", "50000", "6250", "0", "loss_lot"]]);
    const all = run([buy("broker", "SHARE", OLD, 50, 100)], { SHARE: 1100 });
    expect(all.gains.map(gainRow)).toEqual([["SHARE", "50", "50000", "50000", "6250", "0", "holding_end"]]);
  });

  it("losses are set off before the exemption, so a loss brought forward is used up on the way: shown, and not counted as saved", () => {
    const rows = [
      // FY 2025-26: a long-term loss of 20000
      buy("broker", "SHARE3", OLD, 100, 1000),
      sell("broker", "SHARE3", "2025-06-01", 100, 800),
      buy("broker", "SHARE", OLD, 1000, 100),
    ];
    const r = run(rows, { SHARE: 1100 });
    expect(r.year.losses.carriedIn.map((l) => [l.fy, l.longTerm.toFixed()])).toEqual([[2025, "20000"]]);
    // 145 units: 20000 of the gain meets the loss, 125000 the exemption
    expect(r.gains.map(gainRow)).toEqual([["SHARE", "145", "145000", "125000", "15625", "0", "limit"]]);
    expect([r.gains[0]!.lossesUsedUp.toFixed(), r.gains[0]!.caveats.includes("uses_up_losses")]).toEqual(["20000", true]);
  });

  it("nothing is suggested once the year has used the limit, or in a year that has none", () => {
    const rows = [buy("broker", "SHARE3", OLD, 1000, 100), sell("broker", "SHARE3", "2026-06-10", 1000, 300), buy("broker", "SHARE", OLD, 100, 100)];
    const r = run(rows, { SHARE: 1100 });
    expect([r.exemption.unused.toFixed(), r.gains, r.combination.picks, r.combination.exemptionUsed.toFixed()]).toEqual(["0", [], [], "0"]);
    const early = harvest(analytics([buy("broker", "SHARE", "2015-01-10", 100, 100)], [mkPrice("SHARE", "2018-01-15", 1100)]), "2018-01-15");
    expect([early.exemption.limit, early.gains]).toEqual([null, []]);
  });

  it("the best combination is greedy by gain per rupee sold: each holding takes what the ones before it left", () => {
    const rows = [buy("broker", "SHARE", OLD, 80, 100), buy("broker", "SHARE2", OLD, 1000, 1000)];
    const r = run(rows, { SHARE: 1100, SHARE2: 1100 });
    // each alone, the most tax saved first: SHARE2 has 100000 of gain in 11,00,000 sold, SHARE 80000 in 88000
    expect(r.gains.map(gainRow)).toEqual([
      ["SHARE2", "1000", "100000", "100000", "12500", "0", "holding_end"],
      ["SHARE", "80", "80000", "80000", "10000", "0", "holding_end"],
    ]);
    // together: SHARE first (0.91 of gain a rupee sold), then 450 of SHARE2 for the 45000 left
    expect(r.combination.rule).toBe("greedy_gain_per_rupee_sold");
    expect(r.combination.picks.map(gainRow)).toEqual([
      ["SHARE", "80", "80000", "80000", "10000", "0", "holding_end"],
      ["SHARE2", "450", "45000", "45000", "5625", "0", "limit"],
    ]);
    const c = r.combination;
    expect([c.proceeds.toFixed(), c.gain.toFixed(), c.exemptionUsed.toFixed(), c.unusedAfter.toFixed(), c.futureTaxSaved.toFixed(), c.taxAdded.toFixed()]).toEqual(["583000", "125000", "125000", "0", "15625", "0"]);
    const real = capitalGains(analytics([...rows, sell("broker", "SHARE", DAY, 80, 1100), sell("broker", "SHARE2", DAY, 450, 1100)], [])).years.find((y) => y.fy === 2026)!;
    expect([real.exemption.used.toFixed(), real.estimate.total.toFixed()]).toEqual(["125000", "0"]);
  });
});

describe("harvest: losses", () => {
  /** Sold this year at a short-term gain of 30000: 6000 of tax and 240 of cess. */
  const shortGain = [buy("broker", "SHARE3", "2026-05-01", 100, 100), sell("broker", "SHARE3", "2026-09-01", 100, 400)];

  it("the tax a loss saves is the year without the sale less the year with it; a long-term loss does nothing against short-term gains and is carried", () => {
    const rows = [...shortGain, buy("broker", "SHARE", NEW, 100, 500), buy("broker", "SHARE2", OLD, 100, 500)];
    const r = run(rows, { SHARE: 400, SHARE2: 400 });
    expect(r.year.estimate.total.toFixed()).toBe("6240");
    expect(r.losses.map(lossRow)).toEqual([
      // short-term 10000 against the short-term gain: 20% and cess
      ["SHARE", "100", "10000", "-10000", "0", "2080", "0", "0", false],
      // long-term 10000: only long-term gains would take it; none, so it is carried
      ["SHARE2", "100", "10000", "0", "-10000", "0", "0", "10000", false],
    ]);
    expect(r.losses[0]!.caveats).toEqual(["fresh_holding_period", "charges_not_estimated"]);
    expect(r.gains).toEqual([]);
    // the year with the first sale really made
    const real = capitalGains(analytics([...rows, sell("broker", "SHARE", DAY, 100, 400)], [])).years.find((y) => y.fy === 2026)!;
    expect(real.estimate.total.toFixed()).toBe("4160");
  });

  it("a long-term loss saves 12.5% where the year has long-term gains over the limit", () => {
    const rows = [buy("broker", "SHARE3", OLD, 1000, 100), sell("broker", "SHARE3", "2026-09-01", 1000, 300), buy("broker", "SHARE", OLD, 100, 500)];
    const r = run(rows, { SHARE: 400 });
    // 200000 long-term: 75000 taxed. The loss takes 10000 off that
    expect([r.year.estimate.total.toFixed(), r.losses.map(lossRow)]).toEqual(["9750", [["SHARE", "100", "10000", "0", "-10000", "1300", "0", "0", false]]]);
    expect(r.losses[0]!.exemptionGivenUp.toFixed()).toBe("0");
  });

  it("with nothing to set against, a loss saves nothing this year and is carried forward: both are shown", () => {
    const r = run([buy("broker", "SHARE", NEW, 100, 500)], { SHARE: 400 });
    expect(r.losses.map(lossRow)).toEqual([["SHARE", "100", "10000", "-10000", "0", "0", "10000", "0", false]]);
  });

  it("only the lots the queue starts with at a loss, through to where the loss is deepest; a holding with a gain in front is not offered", () => {
    const rows = [
      // 10 at a loss of 1000, 10 at a gain of 100, 10 at a loss of 5000: all 30, the loss is deepest at the end
      buy("broker", "SHARE", OLD, 10, 500),
      buy("broker", "SHARE", "2025-01-10", 10, 390),
      buy("broker", "SHARE", NEW, 10, 900),
      // 10 at a loss of 1000, then 10 at a gain of 3000: only the first lot
      buy("broker", "SHARE2", OLD, 10, 500),
      buy("broker", "SHARE2", "2025-01-10", 10, 100),
      // a gain in front, a loss behind it
      buy("folio", "EQMF", OLD, 10, 100),
      buy("folio", "EQMF", NEW, 10, 900),
    ];
    const r = run(rows, { SHARE: 400, SHARE2: 400, EQMF: 400 });
    expect(r.losses.map((l) => [l.instrumentId, l.units.toFixed(), l.loss.toFixed(), l.shortTerm.toFixed(), l.longTerm.toFixed(), l.caveats.includes("gain_lots_in_front")])).toEqual([
      ["SHARE", "30", "5900", "-5000", "-900", true],
      ["SHARE2", "10", "1000", "0", "-1000", false],
    ]);
  });

  it("the savings of each alone do not add up: booked together they are settled together", () => {
    const rows = [buy("broker", "SHARE3", "2026-05-01", 100, 100), sell("broker", "SHARE3", "2026-09-01", 100, 220), buy("broker", "SHARE", NEW, 100, 500), buy("broker", "SHARE2", NEW, 100, 500)];
    const r = run(rows, { SHARE: 400, SHARE2: 400 });
    // a short-term gain of 12000; each loss of 10000 alone saves 20% of 10000 and cess
    expect(r.losses.map((l) => [l.instrumentId, l.taxSaved.toFixed()])).toEqual([
      ["SHARE", "2080"],
      ["SHARE2", "2080"],
    ]);
    // both: 20% of the 12000 there is, and 8000 carried
    const t = r.lossesTogether;
    expect([t.count, t.loss.toFixed(), t.taxSaved.toFixed(), t.lossCarried.shortTerm.toFixed(), t.complete]).toEqual([2, "20000", "2496", "8000", true]);
  });

  it("a loss against gains at slab rates: the amount it takes off, and the saving only with the owner's rate", () => {
    const GOLD = "EQMF"; // any holding will do for the loss; the gain is a debt-like one at slab rates
    const debt = mkInstrument({ id: "DEBT", kind: "mf", assetClass: "debt", subClass: "Debt fund", isin: "INF000A01AB9", name: "Sample Corporate Bond Fund" });
    const a = (rows: Transaction[]) => buildAnalytics({ transactions: rows, instruments: [...INSTRUMENTS, debt], accounts: ACCOUNTS, prices: at({ [GOLD]: 400 }), fxRates: [], valuations: [] });
    const rows = [buy("folio", "DEBT", "2025-05-01", 100, 100), sell("folio", "DEBT", "2026-09-01", 100, 400), buy("folio", GOLD, NEW, 100, 500)];
    const blind = harvest(a(rows), DAY).losses[0]!;
    expect([blind.taxSaved.toFixed(), blind.slabTaxableReduced.toFixed(), blind.complete, blind.caveats.includes("slab_rate_needed"), blind.coveredByExemption]).toEqual(["0", "10000", false, true, false]);
    const rated = harvest(a(rows), DAY, { slabRate: 30 }).losses[0]!;
    expect([rated.taxSaved.toFixed(), rated.complete]).toEqual(["3120", true]);
  });
});

describe("harvest: gains and losses together, and what is left out", () => {
  it("a loss that only eats gains the exemption already covered saves nothing, and is flagged; the lists stay apart", () => {
    const rows = [
      // 100000 of long-term gain sold this year: all inside the exemption, no tax
      buy("broker", "SHARE3", OLD, 100, 100),
      sell("broker", "SHARE3", "2026-09-01", 100, 1100),
      // a short-term loss of 30000 open
      buy("broker", "SHARE", NEW, 100, 500),
      // and a long-term gain open
      buy("broker", "SHARE2", OLD, 100, 100),
    ];
    const r = run(rows, { SHARE: 200, SHARE2: 1100 });
    expect([r.year.estimate.total.toFixed(), r.exemption.used.toFixed(), r.exemption.unused.toFixed()]).toEqual(["0", "100000", "25000"]);
    expect(r.losses.map(lossRow)).toEqual([["SHARE", "100", "30000", "-30000", "0", "0", "0", "0", true]]);
    expect(r.losses[0]!.exemptionGivenUp.toFixed()).toBe("30000");
    // the gain list is worked out against the year as it stands, without that loss
    expect(r.gains.map(gainRow)).toEqual([["SHARE2", "25", "25000", "25000", "3125", "0", "limit"]]);
    expect(r.notes).toEqual(["lists_worked_out_separately"]);
  });

  it("a loss that partly meets taxed gains saves that part, is not flagged, and still says what exemption it puts out of use", () => {
    const rows = [
      // long-term 100000 (exempt) and short-term 10000 (taxed at 20%)
      buy("broker", "SHARE3", OLD, 100, 100),
      sell("broker", "SHARE3", "2026-09-01", 100, 1100),
      buy("broker", "SHARE2", "2026-05-01", 100, 100),
      sell("broker", "SHARE2", "2026-09-01", 100, 200),
      buy("broker", "SHARE", NEW, 100, 500),
    ];
    const l = run(rows, { SHARE: 200 }).losses[0]!;
    // 30000 short-term: 10000 nets the short-term gain, 20000 goes on to the long-term gain the exemption covered
    expect([l.taxSaved.toFixed(), l.exemptionGivenUp.toFixed(), l.coveredByExemption]).toEqual(["2080", "20000", false]);
  });

  it("an FD, a holding with no price and anything bought after the day are left out, and counted", () => {
    const rows = [
      buy("bank", "FD", "2026-05-01", 1, 100_000),
      buy("broker", "SHARE", NEW, 100, 500),
      buy("broker", "SHARE2", NEW, 100, 500),
      // after the day
      buy("broker", "SHARE3", "2027-01-05", 100, 500),
      // sold out before the day: not a holding
      buy("folio", "EQMF", OLD, 10, 100),
      sell("folio", "EQMF", "2025-06-01", 10, 50),
    ];
    const a = analytics(rows, [...at({ SHARE: 400 }), mkPrice("SHARE3", "2027-01-05", 100)]);
    const r = harvest(a, DAY);
    expect(r.losses.map((l) => l.instrumentId)).toEqual(["SHARE"]);
    expect([r.holdings, r.leftOut.notCapital, r.leftOut.lossSetsOffNothing, r.leftOut.unpriced, r.rowsAfterDay]).toEqual([1, 1, 0, [{ accountId: "broker", instrumentId: "SHARE2", code: "no_price" }], 1]);
  });

  it("the same holding in two accounts is two queues: each is its own suggestion", () => {
    const rows = [buy("broker", "SHARE", OLD, 10, 100), buy("folio", "SHARE", NEW, 10, 2000)];
    const r = run(rows, { SHARE: 1100 });
    expect(r.gains.map((g) => [g.accountId, g.units.toFixed(), g.gain.toFixed()])).toEqual([["broker", "10", "10000"]]);
    expect(r.losses.map((l) => [l.accountId, l.units.toFixed(), l.loss.toFixed()])).toEqual([["folio", "10", "9000"]]);
  });
});
