import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { commitImport } from "@/core/importers/commit";
import type { HashedRow } from "@/core/importers/hash";
import { attributeReportedIncome } from "./index";

function credit(i: number, date: string, amount: string, narration: string): HashedRow {
  return { row: { tradeDate: date, type: "DEPOSIT", amount: D(amount), fees: D(0), taxes: D(0), currency: "INR", narration, rowIndex: i, raw: {} }, hash: `bank-${i}-${date}-${amount}` };
}

async function setup(credits: HashedRow[], payouts: [string, string][]) {
  const { db, close } = await testDb();
  const bank = await repo.createAccount(db, { name: "Savings", institution: "Sample Bank", type: "bank", currency: "INR", country: "IN" });
  const folios = await repo.createAccount(db, { name: "Folios", institution: "CAMS KFintech", type: "mf_folio_set", currency: "INR", country: "IN" });
  // a company the user also holds, whose name the fund house shares
  await repo.createInstrument(db, { name: "Sampleco Industries Limited", symbol: "SAMPLECO", isin: "INE000A01011", kind: "equity", currency: "INR", assetClass: "equity", geography: "india" });
  const fund = await repo.createInstrument(db, { name: "DEMO INDIA LARGE CAP FUND - DIRECT PLAN IDCW", isin: "INF789C01L30", kind: "mf", currency: "INR", assetClass: "equity", geography: "india" });
  await commitImport(db, { source: "generic", accountId: bank.id, currency: "INR", filename: "bank.csv", sha256: "b1", storedPath: null, params: {}, checkpoint: null, fresh: credits });
  await commitImport(db, {
    source: "cams_cas", accountId: folios.id, currency: "INR", filename: "cas.pdf", sha256: "c1", storedPath: null, params: {}, checkpoint: null, fresh: [],
    reportedIncome: payouts.map(([date, amount]) => ({ kind: "DIVIDEND" as const, date, instrumentId: fund.id, isin: "INF789C01L30", amount: D(amount), currency: "INR" })),
  });
  const rows = async () => (await repo.listTransactions(db, { accountId: bank.id }, { limit: 100, offset: 0 })).rows.sort((a, b) => a.tradeDate.localeCompare(b.tradeDate)).map((t) => [t.tradeDate, t.type, t.amount.toFixed(2), t.taxes.toFixed(2), t.instrumentId === fund.id]);
  return { db, close, rows };
}

describe("a fund's payouts and the bank's credits", () => {
  it("a credit that says a fund house paid it pays the fund's line, though the house shares its name with a company held", async () => {
    const { db, close, rows } = await setup([credit(0, "2017-03-22", "318", "0001 DIV-SAMPLECO MF 0002"), credit(1, "2019-02-18", "243", "0003 DIV-SAMPLECO MF50300011")], [["2017-03-14", "318.34"], ["2019-02-12", "243.41"]]);
    expect(await attributeReportedIncome(db)).toHaveLength(2);
    // cut to the rupee: booked at what the fund reported, the paise it kept as taxes, so the cash is the bank's figure
    expect(await rows()).toEqual([
      ["2017-03-22", "DIVIDEND", "318.34", "0.34", true],
      ["2019-02-18", "DIVIDEND", "243.41", "0.41", true],
    ]);
    close();
  });

  it("a payout the bank received rounded up to the rupee is booked at the bank's figure; more than half a rupee above is not it", async () => {
    const { db, close, rows } = await setup([credit(0, "2020-12-11", "387", "0001 DIV-DEMO MF 0002"), credit(1, "2021-12-10", "388", "0003 DIV-DEMO MF 0004")], [["2020-12-08", "386.65"], ["2021-12-07", "387.30"]]);
    expect(await attributeReportedIncome(db)).toHaveLength(1);
    expect(await rows()).toEqual([
      ["2020-12-11", "DIVIDEND", "387.00", "0.00", true],
      ["2021-12-10", "DEPOSIT", "388.00", "0.00", false],
    ]);
    close();
  });

  it("the company's own dividend credit still pays no fund's line by a rounded amount", async () => {
    const { db, close, rows } = await setup([credit(0, "2017-03-22", "318", "ACH C- SAMPLECO INDUSTRIES-DIV")], [["2017-03-14", "318.34"]]);
    expect(await attributeReportedIncome(db)).toHaveLength(0);
    expect(await rows()).toEqual([["2017-03-22", "DEPOSIT", "318.00", "0.00", false]]);
    close();
  });
});
