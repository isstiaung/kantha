import { describe, expect, it } from "vitest";
import type { Account, Instrument, Transaction } from "@/core/db/schema";
import { buildAnalytics } from "@/core/analytics/context";
import { realisedPnl } from "@/core/analytics/realised";
import { buy, mkAccount, mkFx, mkInstrument, mkTxn, sell } from "@/core/engine/testutil";
import { capitalGains, taxLines, type CapitalGainsOptions, type TaxLine } from "./gains";
import type { RateSpec } from "./rules";

const broker = mkAccount({ id: "broker", type: "broker" });
const folio = mkAccount({ id: "folio", type: "mf_folio_set" });
const bank = mkAccount({ id: "bank", type: "bank" });
const abroad = mkAccount({ id: "abroad", type: "broker", currency: "USD", country: "US" });
const vault = mkAccount({ id: "vault", type: "physical" });
const pension = mkAccount({ id: "pension", type: "nps" });
const ACCOUNTS: Account[] = [broker, folio, bank, abroad, vault, pension];

const SHARE = mkInstrument({ id: "SHARE", kind: "equity", exchange: "NSE", isin: "INE000A01011", name: "Sample Limited" });
const EQMF = mkInstrument({ id: "EQMF", kind: "mf", isin: "INF000A01AA1", name: "Sample Flexi Cap Fund" });
const DEBTMF = mkInstrument({ id: "DEBTMF", kind: "mf", assetClass: "debt", subClass: "Debt fund", isin: "INF000A01AB9", name: "Sample Corporate Bond Fund" });
const GOLDETF = mkInstrument({ id: "GOLDETF", kind: "etf", assetClass: "gold", subClass: "Gold fund", exchange: "NSE", isin: "INF000A01AC7", name: "Sample Gold ETF" });
const GOLDMF = mkInstrument({ id: "GOLDMF", kind: "mf", assetClass: "gold", subClass: "Gold fund", isin: "INF000A01AD5", name: "Sample Gold Fund" });
const SGB = mkInstrument({ id: "SGB", kind: "sgb", assetClass: "gold", exchange: "NSE", isin: "IN0000000011", name: "Sample Gold Bond" });
const NCD = mkInstrument({ id: "NCD", kind: "bond", assetClass: "debt", exchange: "NSE", isin: "INE000A07018", name: "Sample Finance NCD" });
const PAPER = mkInstrument({ id: "PAPER", kind: "bond", assetClass: "debt", name: "Sample Private Debenture" });
const MLD = mkInstrument({ id: "MLD", kind: "bond", assetClass: "debt", exchange: "BSE", name: "Sample Finance MLD Series 1" });
const USSHARE = mkInstrument({ id: "USSHARE", kind: "equity", geography: "us", exchange: "US", currency: "USD", name: "Sample Inc" });
const BAR = mkInstrument({ id: "BAR", kind: "gold_physical", assetClass: "gold", name: "Gold" });
const FLAT = mkInstrument({ id: "FLAT", kind: "real_estate", assetClass: "real_estate", name: "A flat" });
const FD = mkInstrument({ id: "FD", kind: "fd", assetClass: "debt", subClass: "FD", name: "Sample Bank FD" });
const RD = mkInstrument({ id: "RD", kind: "fd", assetClass: "debt", subClass: "RD", name: "Sample Bank RD" });
const NPS = mkInstrument({ id: "NPS", kind: "nps_scheme", assetClass: "equity", symbol: "NPS-SMP-E-T1", name: "Sample Pension Scheme E" });
const INSTRUMENTS: Instrument[] = [SHARE, EQMF, DEBTMF, GOLDETF, GOLDMF, SGB, NCD, PAPER, MLD, USSHARE, BAR, FLAT, FD, RD, NPS];

const analytics = (transactions: Transaction[]) => buildAnalytics({ transactions, instruments: INSTRUMENTS, accounts: ACCOUNTS, prices: [], fxRates: [mkFx("USD", "INR", "2015-01-01", 80)], valuations: [] });
const linesOf = (transactions: Transaction[], options: CapitalGainsOptions = {}) => taxLines(analytics(transactions), options);
const rate = (r: RateSpec): string => (r.type === "flat" ? `${r.percent}%` : r.type);
const brief = (l: TaxLine): string => `${l.taxClass} ${l.term} ${rate(l.rate)} ${l.section ?? "-"} by ${l.row}${l.sure ? "" : ` ? ${l.reasons.join(",")}`}`;
/** One purchase of 10 at 100 and one sale of all at 150: how the only line comes out. */
const one = (account: string, instrument: string, bought: string, sold: string, extra: { buy?: Parameters<typeof buy>[5]; sell?: Parameters<typeof sell>[5] } = {}): string => {
  const { lines } = linesOf([buy(account, instrument, bought, 10, 100, extra.buy), sell(account, instrument, sold, 10, 150, extra.sell)]);
  expect(lines).toHaveLength(1);
  return brief(lines[0]!);
};
const ON_EXCHANGE = { raw: { exchange: "NSE", segment: "EQ" } };

describe("taxLines: short or long term, rate and section by the rule in force on the sale date", () => {
  it.each<[string, string, string, string, string, string]>([
    // shares: 1 Apr 2018, 23 Jul 2024, 1 Apr 2026; "more than 12 months"
    ["a share sold the day before long-term gains were taxed", "broker", "SHARE", "2016-01-10", "2018-03-31", "listed_equity long exempt 10(38) by shares, to Mar 2018"],
    ["the day they were", "broker", "SHARE", "2016-01-10", "2018-04-01", "listed_equity long 10% 112A by shares, to Jul 2024"],
    ["held exactly 12 months, sold 22 Jul 2024", "broker", "SHARE", "2023-07-22", "2024-07-22", "listed_equity short 15% 111A by shares, to Jul 2024"],
    ["held exactly 12 months, sold 23 Jul 2024", "broker", "SHARE", "2023-07-23", "2024-07-23", "listed_equity short 20% 111A by shares"],
    ["held 12 months and a day", "broker", "SHARE", "2023-07-22", "2024-07-23", "listed_equity long 12.5% 112A by shares"],
    ["long-term, 31 Mar 2026: the 1961 Act", "broker", "SHARE", "2024-01-01", "2026-03-31", "listed_equity long 12.5% 112A by shares"],
    ["long-term, 1 Apr 2026: the 2025 Act", "broker", "SHARE", "2024-01-01", "2026-04-01", "listed_equity long 12.5% 198 by shares"],
    ["short-term, 1 Apr 2026", "broker", "SHARE", "2026-01-01", "2026-04-01", "listed_equity short 20% 196 by shares"],
    ["an equity fund follows the share", "folio", "EQMF", "2023-07-22", "2024-07-23", "equity_fund long 12.5% 112A by shares"],
    // debt fund: by the day it was BOUGHT (1 Apr 2023), 36 months then 24
    ["a debt fund unit bought 31 Mar 2023", "folio", "DEBTMF", "2023-03-31", "2026-05-01", "debt_fund long 12.5% 197 by debt fund"],
    ["one bought 1 Apr 2023: short-term whatever the holding", "folio", "DEBTMF", "2023-04-01", "2026-05-01", "debt_fund short slab 76 by debt fund, bought from Apr 2023"],
    ["the same, sold under the 1961 Act", "folio", "DEBTMF", "2023-04-01", "2026-03-31", "debt_fund short slab 50AA by debt fund, bought from Apr 2023"],
    ["held exactly 36 months, sold 22 Jul 2024", "folio", "DEBTMF", "2021-07-22", "2024-07-22", "debt_fund short slab - by debt fund, to Jul 2024"],
    ["held 36 months and a day, sold 22 Jul 2024", "folio", "DEBTMF", "2021-07-21", "2024-07-22", "debt_fund long 20% 112 by debt fund, to Jul 2024"],
    ["held exactly 24 months, sold after 23 Jul 2024", "folio", "DEBTMF", "2022-08-01", "2024-08-01", "debt_fund short slab - by debt fund"],
    ["held 24 months and a day", "folio", "DEBTMF", "2022-08-01", "2024-08-02", "debt_fund long 12.5% 112 by debt fund"],
    // gold funds bought from 1 Apr 2023: always short until 31 Mar 2025; 12 months listed, 24 not
    ["a gold ETF bought 1 Apr 2023, sold 31 Mar 2025", "broker", "GOLDETF", "2023-04-01", "2025-03-31", "other_fund short slab 50AA by other fund, bought from Apr 2023, to Mar 2025"],
    ["sold 1 Apr 2025", "broker", "GOLDETF", "2023-04-01", "2025-04-01", "other_fund long 12.5% 112 by listed other fund, bought from Apr 2023"],
    ["a gold fund, exactly 24 months on 1 Apr 2025", "folio", "GOLDMF", "2023-04-01", "2025-04-01", "other_fund short slab - by other fund, bought from Apr 2023"],
    ["a gold fund, 24 months and a day", "folio", "GOLDMF", "2023-04-01", "2025-04-02", "other_fund long 12.5% 112 by other fund, bought from Apr 2023"],
    ["a gold ETF bought earlier, 13 months, sold 22 Jul 2024", "broker", "GOLDETF", "2023-03-31", "2024-07-22", "other_fund short slab - by other fund, to Jul 2024"],
    ["the same sold 23 Jul 2024", "broker", "GOLDETF", "2023-03-31", "2024-07-23", "other_fund long 12.5% 112 by listed other fund"],
    // bonds
    ["a listed bond after 12 months, before", "broker", "NCD", "2023-01-01", "2024-07-22", "listed_bond long 10% 112 by listed bond, to Jul 2024"],
    ["and after", "broker", "NCD", "2023-01-01", "2024-07-23", "listed_bond long 12.5% 112 by listed bond"],
    ["an unlisted debenture held over 36 months, sold 22 Jul 2024", "broker", "PAPER", "2021-01-01", "2024-07-22", "unlisted_bond long 20% 112 by unlisted bond, to Jul 2024 ? listing_not_known"],
    ["sold 23 Jul 2024: short-term whatever the holding", "broker", "PAPER", "2021-01-01", "2024-07-23", "unlisted_bond short slab 50AA by unlisted bond ? listing_not_known"],
    ["a market-linked debenture, 31 Mar 2023", "broker", "MLD", "2021-01-01", "2023-03-31", "mld long 10% 112 by market-linked debenture, to Mar 2023"],
    ["1 Apr 2023", "broker", "MLD", "2021-01-01", "2023-04-01", "mld short slab 50AA by market-linked debenture"],
    // gold, property
    ["gold held exactly 24 months", "vault", "BAR", "2022-09-01", "2024-09-01", "physical_gold short slab - by gold"],
    ["gold held 24 months and a day", "vault", "BAR", "2022-09-01", "2024-09-02", "physical_gold long 12.5% 112 by gold"],
  ])("%s", (_what, account, instrument, bought, sold, want) => {
    expect(one(account, instrument, bought, sold)).toBe(want);
  });

  it("a long-term loss on a share sold before 1 Apr 2018 is out of set-off like the gain would be, and the line says the rules have no entry for it", () => {
    const { lines } = linesOf([buy("broker", "SHARE", "2016-01-10", 10, 100), sell("broker", "SHARE", "2018-03-31", 10, 70)]);
    expect(brief(lines[0]!)).toBe("listed_equity long exempt 10(38) by shares, to Mar 2018 ? outside_rules_sheet");
    // and a sale before the first day the sheet covers
    expect(one("broker", "SHARE", "2016-01-10", "2017-03-31")).toBe("listed_equity long exempt 10(38) by shares, to Mar 2018 ? outside_rules_sheet");
  });

  it("a share listed abroad: 24 months, the app's exchange rates, and the year says the return converts differently", () => {
    const usd = { currency: "USD" };
    expect(one("abroad", "USSHARE", "2022-07-23", "2024-07-23", { buy: usd, sell: usd })).toBe("foreign_share short slab - by foreign share or fund");
    expect(one("abroad", "USSHARE", "2022-07-22", "2024-07-23", { buy: usd, sell: usd })).toBe("foreign_share long 12.5% 112 by foreign share or fund");
    const r = capitalGains(analytics([buy("abroad", "USSHARE", "2022-07-22", 10, 100, usd), sell("abroad", "USSHARE", "2024-07-23", 10, 150, usd)]));
    expect(r.lines[0]).toMatchObject({ foreignCurrency: true, sure: true });
    expect(r.lines[0]!.gain.toFixed()).toBe("40000");
    expect(r.years[0]!.reasons).toContain("fx_conversion_rule");
  });

  it("Sovereign Gold Bond: a redemption is exempt until 31 Mar 2026; after it only when held from issue to maturity", () => {
    const redeem = (date: string) => mkTxn({ accountId: "broker", instrumentId: "SGB", type: "MATURITY", tradeDate: date, quantity: 10, amount: 1500 });
    const at = (bought: Transaction, out: Transaction) => brief(linesOf([bought, out]).lines[0]!);
    expect(at(buy("broker", "SGB", "2020-01-01", 10, 100, ON_EXCHANGE), redeem("2026-03-31"))).toBe("sgb long exempt 47(viic) by gold bond redeemed, to Mar 2026");
    // bought on an exchange: taxable from 1 Apr 2026
    expect(at(buy("broker", "SGB", "2020-01-01", 10, 100, ON_EXCHANGE), redeem("2026-04-01"))).toBe("sgb long 12.5% 197 by gold bond redeemed");
    // not bought on an exchange: taken as held from issue to maturity, and not sure
    expect(at(buy("broker", "SGB", "2020-01-01", 10, 100), redeem("2026-04-01"))).toBe("sgb long exempt 70(1)(x) by gold bond redeemed, held from issue ? sgb_issue_not_known");
    // a sale on an exchange
    expect(one("broker", "SGB", "2023-01-01", "2024-07-23")).toBe("sgb long 12.5% 112 by gold bond sold");
    // before 23 Jul 2024: 20% on the indexed gain or 10% on the plain one, whichever is less. 13 months: 1000 × 363 ÷ 348
    const [old] = linesOf([buy("broker", "SGB", "2023-06-01", 10, 100), sell("broker", "SGB", "2024-07-22", 10, 150)]).lines;
    expect(brief(old!)).toBe("sgb long 10% 112 by gold bond sold, to Jul 2024 ? sgb_holding_before_2024");
    expect(old!.costForTax).toBeNull();
    // a small gain: 20% of (1040 − 1000 × 363 ÷ 348) is nothing, less than 10% of 40
    const [small] = linesOf([buy("broker", "SGB", "2023-06-01", 10, 100), sell("broker", "SGB", "2024-07-22", 10, 104)]).lines;
    expect([rate(small!.rate), small!.costBasis, small!.costForTax!.toFixed(4), small!.gainForTax.toFixed(4)]).toEqual(["20%", "indexed", "1043.1034", "-3.1034"]);
  });

  it("indexation before 23 Jul 2024: cost × index of the year of sale ÷ index of the first year held; a year the table lacks is asked for", () => {
    // bought FY 2019-20 (289), sold FY 2024-25 (363)
    const { lines, needs } = linesOf([buy("folio", "DEBTMF", "2020-01-01", 10, 100), sell("folio", "DEBTMF", "2024-07-22", 10, 150)]);
    expect([lines[0]!.costBasis, lines[0]!.cost.toFixed(), lines[0]!.costForTax!.toFixed(4), lines[0]!.gain.toFixed(), lines[0]!.gainForTax.toFixed(4)]).toEqual(["indexed", "1000", "1256.0554", "500", "243.9446"]);
    expect(needs).toEqual([]);
    // sold a day later: no indexation at all
    expect(linesOf([buy("folio", "DEBTMF", "2020-01-01", 10, 100), sell("folio", "DEBTMF", "2024-07-23", 10, 150)]).lines[0]).toMatchObject({ costBasis: "actual", costForTax: null });
    // first held in FY 2014-15 (240), sold FY 2020-21 (301): the table has every year from 2001-02, so the lot is indexed
    const old = linesOf([buy("vault", "BAR", "2014-06-01", 10, 100), sell("vault", "BAR", "2020-06-01", 10, 150)]);
    expect(old.lines[0]).toMatchObject({ costBasis: "indexed", term: "long" });
    expect([old.lines[0]!.costForTax!.toFixed(4), old.lines[0]!.gainForTax.toFixed(4)]).toEqual(["1254.1667", "245.8333"]);
    expect(old.needs).toEqual([]);
    // sold in FY 2027-28, whose index the table does not have (land bought before 23 Jul 2024 is compared with indexation):
    // the actual cost, and the line is listed
    const later = linesOf([buy("vault", "FLAT", "2017-06-01", 1, 1_000_000), sell("vault", "FLAT", "2027-06-01", 1, 1_500_000)]);
    expect(later.lines[0]).toMatchObject({ costBasis: "actual", costForTax: null, term: "long" });
    expect(later.needs).toMatchObject([{ kind: "cost_inflation_index", indexFy: 2027, fy: 2027, instrumentKey: "name:A flat" }]);
  });

  it("land bought before 23 Jul 2024 and sold after: 12.5% on the plain gain or 20% on the indexed one, whichever is less", () => {
    const flat = (price: number) => linesOf([buy("vault", "FLAT", "2017-06-01", 1, 1_000_000), sell("vault", "FLAT", "2025-01-10", 1, price)]).lines[0]!;
    // indexed cost 10,00,000 × 363 ÷ 272 = 13,34,558.82. Sold at 14,00,000: 20% of 65,441 is less than 12.5% of 4,00,000
    expect([rate(flat(1_400_000).rate), flat(1_400_000).costBasis, flat(1_400_000).gainForTax.toFixed(0)]).toEqual(["20%", "indexed", "65441"]);
    // sold at 30,00,000: 12.5% of 20,00,000 is less than 20% of 16,65,441
    expect([rate(flat(3_000_000).rate), flat(3_000_000).costBasis, flat(3_000_000).gainForTax.toFixed(0)]).toEqual(["12.5%", "actual", "2000000"]);
    // a loss is not indexed
    expect([rate(flat(900_000).rate), flat(900_000).costBasis, flat(900_000).gainForTax.toFixed(0)]).toEqual(["12.5%", "actual", "-100000"]);
    // bought from 23 Jul 2024: no choice
    expect(brief(linesOf([buy("vault", "FLAT", "2024-07-23", 1, 1_000_000), sell("vault", "FLAT", "2027-01-10", 1, 1_400_000)]).lines[0]!)).toBe("property long 12.5% 197 by property");
  });
});

describe("the 31 Jan 2018 step-up", () => {
  /** 10 bought at 100 in 2017, sold at `price` in 2020, with the 31 Jan 2018 value per unit `fmv`. */
  const stepped = (price: number, fmv: number | null, bought = "2017-01-10") => {
    const r = linesOf([buy("broker", "SHARE", bought, 10, 100), sell("broker", "SHARE", "2020-06-01", 10, price)], fmv === null ? {} : { fmv2018: { INE000A01011: fmv } });
    const l = r.lines[0]!;
    return { cost: (l.costForTax ?? l.cost).toFixed(), basis: l.costBasis, gain: l.gain.toFixed(), gainForTax: l.gainForTax.toFixed(), grandfathered: l.grandfathered, needs: r.needs.map((n) => `${n.kind} ${n.instrumentKey} ${n.units?.toFixed()}`) };
  };

  it("cost is the higher of the actual cost and the lower of that day's value and the sale consideration: three cases", () => {
    // value between cost and sale: the value
    expect(stepped(200, 150)).toEqual({ cost: "1500", basis: "fmv_2018", gain: "1000", gainForTax: "500", grandfathered: true, needs: [] });
    // value above the sale: the sale consideration, so no gain and no loss
    expect(stepped(200, 250)).toEqual({ cost: "2000", basis: "fmv_2018", gain: "1000", gainForTax: "0", grandfathered: true, needs: [] });
    // value below the actual cost: the actual cost
    expect(stepped(200, 50)).toEqual({ cost: "1000", basis: "actual", gain: "1000", gainForTax: "1000", grandfathered: true, needs: [] });
    // sold below cost: the actual cost stands and the loss is the real one
    expect(stepped(80, 150)).toEqual({ cost: "1000", basis: "actual", gain: "-200", gainForTax: "-200", grandfathered: true, needs: [] });
  });

  it("a value that is missing: computed with the actual cost and the lot is listed", () => {
    expect(stepped(200, null)).toEqual({ cost: "1000", basis: "actual", gain: "1000", gainForTax: "1000", grandfathered: true, needs: ["fmv_2018 INE000A01011 10"] });
  });

  it("only lots bought up to 31 Jan 2018, only when long-term, only for sales from 1 Apr 2018", () => {
    expect(stepped(200, 150, "2018-01-31")).toMatchObject({ cost: "1500", grandfathered: true });
    expect(stepped(200, 150, "2018-02-01")).toMatchObject({ cost: "1000", grandfathered: false, needs: [] });
    const short = linesOf([buy("broker", "SHARE", "2017-12-01", 10, 100), sell("broker", "SHARE", "2018-06-01", 10, 200)], { fmv2018: { INE000A01011: 150 } }).lines[0]!;
    expect([short.term, short.grandfathered, short.costForTax]).toEqual(["short", false, null]);
    const early = linesOf([buy("broker", "SHARE", "2016-01-01", 10, 100), sell("broker", "SHARE", "2018-03-31", 10, 200)]);
    expect([early.lines[0]!.grandfathered, early.needs]).toEqual([false, []]);
  });

  it("the consideration is the amount before charges; the gain is after them", () => {
    // value 2500 above the consideration 2000: cost 2000, and the 30 of charges is a loss, as Schedule 112A's columns give it
    const l = linesOf([buy("broker", "SHARE", "2017-01-10", 10, 100), sell("broker", "SHARE", "2020-06-01", 10, 200, { fees: 20, taxes: 10 })], { fmv2018: { INE000A01011: 250 } }).lines[0]!;
    expect([l.consideration.toFixed(), l.proceeds.toFixed(), l.costForTax!.toFixed(), l.gainForTax.toFixed(), l.fmv2018!.total.toFixed()]).toEqual(["2000", "1970", "2000", "-30", "2500"]);
  });

  it("a split after 31 Jan 2018 changes the units: the value is per unit as held that day", () => {
    // 10 bought, split into 20 in 2019, all 20 sold at 120; the value was 150 on each of the 10
    const split = mkTxn({ accountId: "broker", instrumentId: "SHARE", type: "SPLIT", tradeDate: "2019-05-01", quantity: 10, amount: 0 });
    const r = linesOf([buy("broker", "SHARE", "2017-01-10", 10, 100), split, sell("broker", "SHARE", "2020-06-01", 20, 120)], { fmv2018: { INE000A01011: 150 } });
    const l = r.lines[0]!;
    expect([l.units.toFixed(), l.fmv2018!.total.toFixed(), l.costForTax!.toFixed(), l.gainForTax.toFixed()]).toEqual(["20", "1500", "1500", "900"]);
    // a split before that day is already in that day's price
    const before = mkTxn({ accountId: "broker", instrumentId: "SHARE", type: "SPLIT", tradeDate: "2017-08-01", quantity: 10, amount: 0 });
    expect(linesOf([buy("broker", "SHARE", "2017-01-10", 10, 100), before, sell("broker", "SHARE", "2020-06-01", 20, 120)], { fmv2018: { INE000A01011: 75 } }).lines[0]!.fmv2018!.total.toFixed()).toBe("1500");
    // without the value, the lot is listed with the units as they were
    expect(linesOf([buy("broker", "SHARE", "2017-01-10", 10, 100), split, sell("broker", "SHARE", "2020-06-01", 20, 120)]).needs).toMatchObject([{ kind: "fmv_2018" }]);
    expect(linesOf([buy("broker", "SHARE", "2017-01-10", 10, 100), split, sell("broker", "SHARE", "2020-06-01", 20, 120)]).needs[0]!.units!.toFixed()).toBe("10");
  });

  it("a bonus after that day is a lot of its own at no cost; the first lot keeps its value", () => {
    const bonus = mkTxn({ accountId: "broker", instrumentId: "SHARE", type: "BONUS", tradeDate: "2019-05-01", quantity: 10, amount: 0 });
    const { lines } = linesOf([buy("broker", "SHARE", "2017-01-10", 10, 100), bonus, sell("broker", "SHARE", "2020-06-01", 20, 120)], { fmv2018: { INE000A01011: 150 } });
    expect(lines.map((l) => [l.acquired, l.units.toFixed(), l.grandfathered, (l.costForTax ?? l.cost).toFixed(), l.gainForTax.toFixed()])).toEqual([
      ["2017-01-10", "10", true, "1200", "0"],
      ["2019-05-01", "10", false, "0", "1200"],
    ]);
  });

  it("a demerger after that day moved part of the cost out: no rule for the value, so the actual cost and the lot is listed", () => {
    const demerger = mkTxn({ accountId: "broker", instrumentId: "SHARE", type: "CORP_ACTION", tradeDate: "2019-05-01", quantity: 0, amount: 0, raw: { costFraction: "0.25" } });
    const r = linesOf([buy("broker", "SHARE", "2017-01-10", 10, 100), demerger, sell("broker", "SHARE", "2020-06-01", 10, 200)], { fmv2018: { INE000A01011: 150 } });
    expect([r.lines[0]!.cost.toFixed(), r.lines[0]!.costForTax, r.needs.map((n) => n.kind)]).toEqual(["750", null, ["fmv_2018_restructured"]]);
    // and units that arrived after it carrying an earlier purchase day (the demerged company's)
    const arrived = mkTxn({ accountId: "broker", instrumentId: "SHARE", type: "BONUS", tradeDate: "2019-05-01", quantity: 10, amount: 0, raw: { acquiredDate: "2017-01-10" } });
    const child = linesOf([arrived, sell("broker", "SHARE", "2020-06-01", 10, 200)], { fmv2018: { INE000A01011: 150 } });
    expect([child.lines[0]!.acquired, child.lines[0]!.grandfathered, child.needs.map((n) => n.kind)]).toEqual(["2017-01-10", true, ["fmv_2018_restructured"]]);
  });

  it("the owner's own value for such units is taken; a fetched value never is", () => {
    const demerger = mkTxn({ accountId: "broker", instrumentId: "SHARE", type: "CORP_ACTION", tradeDate: "2019-05-01", quantity: 0, amount: 0, raw: { costFraction: "0.25" } });
    const rows = [buy("broker", "SHARE", "2017-01-10", 10, 100), demerger, sell("broker", "SHARE", "2020-06-01", 10, 200)];
    const r = linesOf(rows, { fmv2018: { INE000A01011: 999 }, fmv2018Owner: { INE000A01011: 150 } });
    // higher of the cost left (750) and the lower of the value (1,500) and the sale (2,000)
    expect([r.lines[0]!.cost.toFixed(), r.lines[0]!.costForTax?.toFixed(), r.lines[0]!.costBasis, r.lines[0]!.gainForTax.toFixed(), r.needs]).toEqual(["750", "1500", "fmv_2018", "500", []]);
    // a lot that was not restructured does not read the owner-only table
    const plain = linesOf([buy("broker", "SHARE", "2017-01-10", 10, 100), sell("broker", "SHARE", "2020-06-01", 10, 200)], { fmv2018Owner: { INE000A01011: 150 } });
    expect(plain.needs.map((n) => n.kind)).toEqual(["fmv_2018"]);
  });
});

describe("what is not a capital gain, what is not sure, and adding up", () => {
  it("an FD or RD paying more than was put in pays interest: no line, and the year lists it as interest", () => {
    const r = capitalGains(
      analytics([
        buy("bank", "FD", "2023-05-01", 1, 100_000),
        mkTxn({ accountId: "bank", instrumentId: "FD", type: "MATURITY", tradeDate: "2024-05-01", quantity: 1, amount: 107_000 }),
        buy("bank", "RD", "2023-06-01", 1, 5_000),
        buy("bank", "RD", "2023-07-01", 1, 5_000),
        mkTxn({ accountId: "bank", instrumentId: "RD", type: "MATURITY", tradeDate: "2024-06-01", amount: 10_400 }),
      ]),
    );
    expect(r.lines).toEqual([]);
    expect(r.notCapital.map((l) => [l.instead, l.date, l.amount.toFixed()])).toEqual([
      ["interest", "2024-05-01", "7000"],
      ["interest", "2024-06-01", "400"],
    ]);
    const y = r.years[0]!;
    expect([y.fy, y.interest.toFixed(), y.estimate.total.toFixed(), y.buckets]).toEqual([2024, "7400", "0", []]);
    expect([y.reconciliation.realised.toFixed(), y.reconciliation.difference.toFixed()]).toEqual(["0", "0"]); // interest, so not in the realised gain either
  });

  it("a pension scheme's units are not a capital gain either", () => {
    const r = capitalGains(analytics([buy("pension", "NPS", "2022-05-01", 10, 100), sell("pension", "NPS", "2024-05-01", 10, 150)]));
    expect(r.lines).toEqual([]);
    expect(r.notCapital.map((l) => [l.instead, l.amount.toFixed()])).toEqual([["retirement", "500"]]);
    expect(r.years[0]!.interest.toFixed()).toBe("0");
  });

  it("units sold that were never bought: a line with no cost and no purchase day, short-term, not sure", () => {
    const r = capitalGains(analytics([buy("broker", "SHARE", "2022-01-01", 4, 100), sell("broker", "SHARE", "2024-05-01", 10, 150)]));
    expect(r.lines.map((l) => [l.acquired, l.units.toFixed(), l.proceeds.toFixed(), l.cost.toFixed(), l.term, l.sure, l.reasons])).toEqual([
      ["2022-01-01", "4", "600", "400", "long", false, ["sold_more_than_held"]],
      [null, "6", "900", "0", "short", false, ["sold_more_than_held"]],
    ]);
    expect(r.years[0]!.reconciliation.difference.toFixed()).toBe("0");
  });

  it("split shares keep the first purchase day; not sure only when the split's day would change the term", () => {
    const split = (date: string) => mkTxn({ accountId: "broker", instrumentId: "SHARE", type: "SPLIT", tradeDate: date, quantity: 10, amount: 0 });
    const term = (splitOn: string) => linesOf([buy("broker", "SHARE", "2022-01-10", 10, 100), split(splitOn), sell("broker", "SHARE", "2024-09-01", 20, 80)]).lines.map((l) => [l.term, l.reasons]);
    expect(term("2023-01-10")).toEqual([["long", []]]);
    expect(term("2024-01-10")).toEqual([["long", ["split_holding_period"]]]);
  });

  it("a sale with no exchange rate is left out, as realisedPnl leaves it out, and listed", () => {
    const a = buildAnalytics({ transactions: [buy("abroad", "USSHARE", "2022-01-01", 10, 100, { currency: "USD" }), sell("abroad", "USSHARE", "2024-05-01", 10, 150, { currency: "USD" })], instruments: INSTRUMENTS, accounts: ACCOUNTS, prices: [], fxRates: [], valuations: [] });
    const r = capitalGains(a);
    expect([r.lines.length, r.needs.map((n) => n.kind), r.years[0]!.reconciliation.difference.toFixed()]).toEqual([0, ["exchange_rate"], "0"]);
  });

  it("every year adds up: the lines' plain gain plus what is not a capital gain, FD interest apart, is realisedPnl's total", () => {
    const usd = { currency: "USD" };
    const a = analytics([
      buy("broker", "SHARE", "2016-03-01", 30, 100, { fees: 3 }),
      buy("broker", "SHARE", "2019-03-01", 30, 140, { taxes: 7 }),
      buy("folio", "DEBTMF", "2019-06-01", 1000, "10.1234"),
      buy("folio", "EQMF", "2021-02-01", "333.333", "30.07"),
      buy("broker", "GOLDETF", "2023-05-01", 70, 50),
      buy("abroad", "USSHARE", "2020-01-01", 7, 310, { ...usd, fxRateToInr: "71.3" }),
      buy("bank", "FD", "2021-04-10", 1, 50_000),
      sell("broker", "SHARE", "2018-03-10", 7, 190, { fees: 4, taxes: 2 }),
      sell("broker", "SHARE", "2019-09-10", 13, 170, { fees: 4, taxes: 2 }),
      sell("broker", "SHARE", "2024-07-23", 37, 260, { fees: 9, taxes: 11 }),
      sell("folio", "DEBTMF", "2022-07-01", 333, "12.9871"),
      sell("folio", "DEBTMF", "2024-10-01", 667, "14.5"),
      sell("folio", "EQMF", "2024-10-03", "111.111", "55.5", { taxes: 1 }),
      sell("broker", "GOLDETF", "2025-04-02", 70, 71),
      sell("abroad", "USSHARE", "2024-08-01", 3, 410, { ...usd, fxRateToInr: "83.7", fees: 1 }),
      mkTxn({ accountId: "bank", instrumentId: "FD", type: "MATURITY", tradeDate: "2024-04-10", quantity: 1, amount: 61_234 }),
    ]);
    const realised = realisedPnl(a);
    const r = capitalGains(a, { fmv2018: { INE000A01011: 120 } });
    expect(r.years.map((y) => y.fy)).toEqual([2017, 2018, 2019, 2020, 2021, 2022, 2023, 2024, 2025]);
    for (const y of r.years) {
      const want = realised.byFy.find((f) => f.fy === y.fy)?.totalInr.toNumber() ?? 0;
      const lines = y.lines.reduce((s, l) => s + l.gain.toNumber(), 0);
      const outside = y.notCapital.filter((l) => l.instead !== "interest").reduce((s, l) => s + l.amount.toNumber(), 0);
      expect(lines + outside, `FY ${y.fy}`).toBeCloseTo(want, 6);
      expect(y.reconciliation.difference.abs().toNumber(), `FY ${y.fy}`).toBeLessThan(1e-9);
      // and the classes are the lines
      expect(y.byClass.reduce((s, c) => s + c.gain.toNumber(), 0)).toBeCloseTo(lines, 6);
    }
    expect(r.years.find((y) => y.fy === 2024)!.interest.toFixed()).toBe("11234");
    expect(r.lines.length).toBeGreaterThan(8);
    // nothing sold is missing: every sale's units are on its lines
    for (const s of realised.sales.filter((x) => r.lines.some((l) => l.saleTxnId === x.txnId))) expect(r.lines.filter((l) => l.saleTxnId === s.txnId).reduce((q, l) => q + l.units.toNumber(), 0)).toBeCloseTo(s.quantity.toNumber(), 9);
  });
});
