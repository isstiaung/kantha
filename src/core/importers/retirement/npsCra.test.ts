// NPS transaction statement as Protean CRA's site downloads it: fixtures/retirement/nps_cra_like.csv, synthetic.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { detectAll } from "@/core/importers";
import { fixtureBytes } from "../bespoke/testing";
import { D, ZERO } from "@/core/model/decimal";
import { rebuildAllStatementPrices, rebuildStatementPrices } from "@/core/market/statementPrices";
import * as repo from "@/core/repo";
import { npsCraStatement, npsSchemeSymbol } from "./index";

const bytes = fixtureBytes("retirement", "nps_cra_like.csv");
const input = { filename: "nps-2021-22.csv", bytes };
const INR = { accountCurrency: "INR" };
const edited = (change: (text: string) => string) => ({ filename: "nps.csv", bytes: new TextEncoder().encode(change(new TextDecoder().decode(bytes))) });

describe("NPS transaction statement, the CRA site's CSV", () => {
  it("is the reader the registry picks for it; the flattened-table reader's own fixture is not taken for one", async () => {
    expect(await npsCraStatement.detect(input)).toBe(0.97);
    const best = (await detectAll(input)).sort((a, b) => b.confidence - a.confidence)[0]!;
    expect(best.parser.id).toBe("nps_cra_statement");
    expect(await npsCraStatement.detect({ filename: "nps.csv", bytes: fixtureBytes("retirement", "nps_protean_like.csv") })).toBe(0);
    expect(await npsCraStatement.detect({ filename: "nps.pdf", bytes })).toBe(0);
  });

  it("money paid in is a deposit, each scheme's share a purchase at its NAV; a charge paid in units is a sale and a fee; a rebalancing a sale and a purchase", async () => {
    const r = await npsCraStatement.parse(input, INR);
    expect(r.warnings).toEqual([]);
    expect(r.rows.map((x) => [x.tradeDate, x.type, x.instrumentRef?.symbol ?? "", x.quantity?.toFixed() ?? "", x.price?.toFixed() ?? "", x.amount.toFixed()])).toEqual([
      ["2021-04-19", "SELL", "NPS-HDFC-E-T1", "0.5", "20", "10"],
      ["2021-04-19", "FEE", "", "", "", "10"],
      ["2021-04-19", "SELL", "NPS-HDFC-C-T1", "0.4", "15", "6"],
      ["2021-04-19", "FEE", "", "", "", "6"],
      ["2021-04-19", "SELL", "NPS-HDFC-G-T1", "0.25", "16", "4"],
      ["2021-04-19", "FEE", "", "", "", "4"],
      ["2021-09-22", "DEPOSIT", "", "", "", "10000"],
      ["2021-09-22", "BUY", "NPS-HDFC-E-T1", "200", "25", "5000"],
      ["2021-09-22", "BUY", "NPS-HDFC-C-T1", "200", "15", "3000"],
      ["2021-09-22", "BUY", "NPS-HDFC-G-T1", "125", "16", "2000"],
      ["2021-12-10", "SELL", "NPS-HDFC-C-T1", "10", "15", "150"],
      ["2021-12-13", "BUY", "NPS-HDFC-E-T1", "6", "25", "150"],
      ["2022-02-25", "SELL", "NPS-HDFC-C-T1", "2", "15", "30"],
      ["2022-02-25", "FEE", "", "", "", "30"],
    ]);
    // the account keeps no money of its own: what came in bought units, what a sale raised paid its charge or bought the other scheme
    const cash = r.rows.reduce((a, x) => (x.type === "DEPOSIT" || x.type === "SELL" ? a.plus(x.amount) : a.minus(x.amount)), ZERO);
    expect(cash.toFixed()).toBe("0");
    // a sale and its fee are one group; the payer's registration number is not kept
    const [sale, fee] = [r.rows[0]!, r.rows[1]!];
    expect(sale.groupId).toBeTruthy();
    expect(fee.groupId).toBe(sale.groupId);
    expect(r.rows[6]!.narration).toBe("By Contribution · Sample Securities Limited");
    expect(r.instrumentsSeen.map((s) => [s.symbol, s.kind])).toEqual([["NPS-HDFC-E-T1", "nps_scheme"], ["NPS-HDFC-C-T1", "nps_scheme"], ["NPS-HDFC-G-T1", "nps_scheme"]]);
    expect(r.period).toBeUndefined();
  });

  it("each scheme's closing balance is a holding checkpoint, valued as the summary values it", async () => {
    const r = await npsCraStatement.parse(input, INR);
    expect(r.checkpoints.map((c) => [c.date, c.kind, c.instrumentRef?.symbol, c.quantity?.toFixed(), c.value?.toFixed()])).toEqual([
      ["2022-03-31", "holding", "NPS-HDFC-E-T1", "305.5", "7790.25"],
      ["2022-03-31", "holding", "NPS-HDFC-C-T1", "267.6", "4147.8"],
      ["2022-03-31", "holding", "NPS-HDFC-G-T1", "174.75", "2830.95"],
    ]);
  });

  it("says so when a line was not read, when the schemes took in other than what was paid in, and when a line takes units out for a reason it has not met", async () => {
    const lost = await npsCraStatement.parse(edited((t) => t.replace(/^19-Apr-2021,Billing for Q4 2020-2021,\(4\.00\).*\n/m, "")), INR);
    expect(lost.warnings).toEqual(["NPS-HDFC-G-T1: the lines read give 175 units and the statement closes at 174.75: a line was not read"]);
    const short = await npsCraStatement.parse(edited((t) => t.replace("10000.00,0.00,10000.00", "9000.00,0.00,9000.00")), INR);
    expect(short.warnings).toEqual(["2021-09-22: the contributions table says ₹9,000 was paid in and the schemes took in ₹10,000"]);
    const unlisted = await npsCraStatement.parse(edited((t) => t.replace(/^22-Sep-2021,By Contribution,Sample.*\n/m, "")), INR);
    expect(unlisted.rows.filter((x) => x.type === "DEPOSIT").map((x) => [x.tradeDate, x.amount.toFixed()])).toEqual([["2021-09-22", "10000"]]);
    expect(unlisted.warnings).toEqual(["2021-09-22: the schemes took in ₹10,000 that the contributions table does not list: booked as money paid in"]);
    const unmet = await npsCraStatement.parse(edited((t) => t.replace("To unit redemption - on account of payment of annual persistency charges to POP", "To Withdrawal on exit")), INR);
    expect(unmet.rows.filter((x) => x.tradeDate === "2022-02-25").map((x) => x.type)).toEqual(["SELL"]);
    expect(unmet.warnings).toEqual([expect.stringMatching(/"To Withdrawal on exit" takes 2 units out of NPS-HDFC-C-T1 for a reason this reader has not met: booked as a sale, its ₹30 left in the account$/)]);
  });
});

describe("NPS Tier II, and a holding moved to the scheme's direct variant", () => {
  const tier2 = { filename: "nps-t2.csv", bytes: fixtureBytes("retirement", "nps_cra_tier2_like.csv") };

  it("the direct variant is its own scheme; the move is a sale of every unit and a purchase, no money left behind, nothing said", async () => {
    expect(await npsCraStatement.detect(tier2)).toBe(0.97);
    const r = await npsCraStatement.parse(tier2, INR);
    expect(r.warnings).toEqual([]);
    expect(r.rows.map((x) => [x.tradeDate, x.type, x.instrumentRef?.symbol ?? "", x.quantity?.toFixed() ?? "", x.amount.toFixed()])).toEqual([
      ["2022-05-06", "DEPOSIT", "", "", "3000"],
      ["2022-05-06", "BUY", "NPS-KOTAK-E-T2", "100", "3000"],
      ["2022-07-08", "SELL", "NPS-KOTAK-E-T2", "0.15", "4.5"],
      ["2022-07-08", "FEE", "", "", "4.5"],
      ["2022-11-14", "SELL", "NPS-KOTAK-E-T2", "159.85", "5115.2"],
      ["2022-11-14", "BUY", "NPS-KOTAK-E-T2-DIRECT", "200", "5115.2"],
    ]);
    // the scheme left closes at nothing; the one entered at what the summary says
    expect(r.checkpoints.map((c) => [c.instrumentRef?.symbol, c.quantity?.toFixed(), c.value?.toFixed() ?? null])).toEqual([["NPS-KOTAK-E-T2", "0", null], ["NPS-KOTAK-E-T2-DIRECT", "200", "5400"]]);
    expect(npsSchemeSymbol("NPS TRUST- A/C HDFC PENSION FUND MANAGEMENT LIMITED SCHEME G - TIER I POP")).toBe("NPS-HDFC-G-T1");
    expect(npsSchemeSymbol("NPS TRUST- A/C HDFC PENSION FUND MANAGEMENT LIMITED SCHEME G - TIER II DIRECT")).toBe("NPS-HDFC-G-T2-DIRECT");
  });
});

describe("an NPS scheme is priced from what its own statements print", () => {
  it("each line's NAV on its day, the statement's own valuation at the period's end; a deleted row takes its price with it; other kinds are left alone", async () => {
    const { db, close } = await testDb();
    const nps = await repo.createAccount(db, { name: "NPS", institution: "Sample CRA", type: "nps", currency: "INR", country: "IN" });
    const scheme = await repo.createInstrument(db, { kind: "nps_scheme", name: "HDFC PENSION FUND SCHEME E - TIER I", symbol: "NPS-HDFC-E-T1", currency: "INR", assetClass: "equity", geography: "india", identifiers: {} });
    const share = await repo.createInstrument(db, { kind: "equity", name: "A Share", symbol: "ASHARE", currency: "INR", assetClass: "equity", geography: "india", identifiers: {} });
    const row = (instrumentId: string, type: "BUY" | "SELL", date: string, units: number, price: number) =>
      repo.createTransaction(db, { accountId: nps.id, instrumentId, type, tradeDate: date, quantity: D(units), price: D(price), amount: D(units).times(price), fees: ZERO, taxes: ZERO, currency: "INR", narration: type, raw: {} });
    await row(scheme.id, "SELL", "2021-04-19", 0.5, 20);
    const buy = await row(scheme.id, "BUY", "2021-09-22", 200, 25);
    await row(share.id, "BUY", "2021-09-22", 1, 100);
    await repo.addCheckpoint(db, { accountId: nps.id, kind: "holding", date: "2022-03-31", instrumentId: scheme.id, quantity: D("305.5"), value: D("7790.25"), currency: "INR", source: "import" });
    expect(await rebuildAllStatementPrices(db)).toBe(3);
    const prices = async (id: string) => (await repo.pricesFor(db, id)).map((p) => [p.date, p.price.toFixed(), p.source]).reverse();
    expect(await prices(scheme.id)).toEqual([["2021-04-19", "20", "statement"], ["2021-09-22", "25", "statement"], ["2022-03-31", "25.5", "statement"]]);
    expect(await prices(share.id)).toEqual([]);
    await repo.deleteTransaction(db, buy.id);
    expect(await rebuildStatementPrices(db, scheme)).toBe(2);
    expect((await prices(scheme.id)).map((p) => p[0])).toEqual(["2021-04-19", "2022-03-31"]);
    expect(await rebuildStatementPrices(db, share)).toBe(0);
    await close();
  });

  it("says the days it covers: from its schemes' opening balances to their closing ones, with none of a report's replacing", async () => {
    const r = await npsCraStatement.parse({ filename: "nps.csv", bytes: fixtureBytes("retirement", "nps_cra_like.csv") }, { accountCurrency: "INR" });
    expect(r.covers).toEqual({ from: "2021-04-01", to: "2022-03-31" });
    expect(r.period).toBeUndefined();
  });
});
