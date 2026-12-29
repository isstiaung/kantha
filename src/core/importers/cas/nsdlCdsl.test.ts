import { describe, expect, it } from "vitest";
import { fixtureBytes } from "../bespoke/testing";
import { nsdlCdslCas, participantMatches } from "./nsdlCdsl";
import { symbolSpelledBy } from "../resolve";

describe("nsdl/cdsl CAS, a layout without the holdings headings (read line by line, and said)", () => {
  const bytes = fixtureBytes("cas", "nsdl_cas_like.pdf");
  it("emits holding checkpoints only, one per ISIN line, dated as-on", async () => {
    const r = await nsdlCdslCas.parse({ filename: "nsdl.pdf", bytes }, { accountCurrency: "INR" });
    expect(r.warnings).toEqual(["This statement's layout was not recognised: holdings were read line by line. Check each quantity before importing."]);
    expect(r.rows).toEqual([]);
    expect(r.checkpoints).toHaveLength(7);
    for (const cp of r.checkpoints) expect(cp).toMatchObject({ date: "2024-06-30", kind: "holding", currency: "INR" });
    const byIsin = Object.fromEntries(r.checkpoints.map((c) => [c.instrumentRef!.isin, c]));
    expect(byIsin["INE123A01016"]!.quantity!.toFixed()).toBe("14");
    expect(byIsin["INF123A01234"]!.note).toBe("folio 12345678/0");
    expect(r.completeHoldings).toBeUndefined();
  });

  it("imported into one account, a statement it cannot read by heading keeps nothing when it covers several accounts", async () => {
    const r = await nsdlCdslCas.parse({ filename: "nsdl.pdf", bytes }, { accountCurrency: "INR", account: { institution: "Sample", name: "Demat", type: "broker" } });
    expect(r.checkpoints).toEqual([]);
    expect(r.warnings.at(-1)).toMatch(/^This statement covers 3 accounts and its layout was not recognised/);
  });
});

// A CDSL-issued CAS laid out as CDSL prints it (fixtures/cas/cdsl_cas_like.pdf, scripts/fixtures/cas-cdsl-pdf.mjs)
describe("CDSL-issued consolidated account statement", () => {
  const bytes = fixtureBytes("cas", "cdsl_cas_like.pdf");
  const parse = (account?: { institution: string; name: string; type: "broker" | "bond_platform" | "mf_folio_set" }) =>
    nsdlCdslCas.parse({ filename: "cdsl.pdf", bytes }, { accountCurrency: "INR", ...(account ? { account } : {}) });

  it("imported into the broker's account: its demat holdings, each once, at the current balance; what belongs elsewhere is said", async () => {
    const r = await parse({ institution: "Alpha", name: "Demat", type: "broker" });
    const got = Object.fromEntries(r.checkpoints.map((c) => [c.instrumentRef!.isin, [c.quantity!.toFixed(), c.value?.toFixed(2), c.instrumentRef!.name]]));
    expect(got).toEqual({
      // a name wrapped above and below the ISIN line, with "VALUE" in it, is a name
      INE000A01011: ["45", "58959.00", "SAMPLE TEXTILES LIMITED"],
      // on the next page, under the furniture, the holder's name and the repeated header
      INF000D01017: ["618.437", "57154.09", "DELTA MUTUAL FUND-DELTA FLEXI CAP FUND DIRECT PLAN GROWTH"],
      // the transactions table's opening (52) and closing (57) balances are not holdings
      INF000G01014: ["61", "7223.62", "GAMMA MF- GAMMA GOLD ETF"],
      // the current balance, not the free balance (57.902) nor the lock-in table's 354.483
      INF000D02015: ["412.385", "153368.46", "DELTA MF-DELTA LONG TERM EQUITY FUND DIRECT GROWTH"],
      // a bond's quantity, not its coupon (9.75); its maturity date is not part of its name
      INE000B07015: ["3", "30450.00", "KAPL 9.75 NCD 14NV28"],
    });
    for (const c of r.checkpoints) expect(c).toMatchObject({ date: "2025-03-31", kind: "holding", currency: "INR", note: "CDSL demat with ALPHA BROKING LIMITED" });
    // the TER table's fund no longer held is not a holding
    expect(r.checkpoints.some((c) => c.instrumentRef!.isin === "INF000Z01019")).toBe(false);
    expect(r.completeHoldings).toBe("2025-03-31");
    expect(r.instrumentsSeen.find((s) => s.isin === "INE000B07015")!.kind).toBe("bond");
    expect(r.warnings).toEqual([
      "Not recorded in this account: 1 holding in the NSDL demat account with BETAWATER SERVICES PRIVATE LIMITED (₹40,000). Import this statement into that account to record it.",
      "Not recorded in this account: 1 holding in fund folios held with the fund houses (₹24,585.60). Import this statement into that account to record it.",
    ]);
  });

  it("imported into the bond platform's account: its NSDL holding, the current balance read from the line above the ISIN", async () => {
    const r = await parse({ institution: "Betawater Services", name: "Bonds", type: "bond_platform" });
    expect(r.checkpoints.map((c) => [c.instrumentRef!.isin, c.quantity!.toFixed(), c.value!.toFixed(2), c.note])).toEqual([["INE000C07013", "40", "40000.00", "NSDL demat with BETAWATER SERVICES PRIVATE LIMITED"]]);
    expect(r.instrumentsSeen[0]!.kind).toBe("bond");
  });

  it("imported into a fund-folio account: the folio, its closing units and valuation", async () => {
    const r = await parse({ institution: "Theta Mutual Fund", name: "Folios", type: "mf_folio_set" });
    expect(r.checkpoints.map((c) => [c.instrumentRef!.isin, c.quantity!.toFixed(), c.value!.toFixed(2), c.instrumentRef!.name])).toEqual([["INF000T01016", "640.25", "24585.60", "THTA - THETA INDIA HYBRID EQUITY FUND - DIRECT PLAN IDCW PLAN"]]);
    expect(r.checkpoints[0]!.note).toMatch(/^folio 9100000001 696\/0$/);
    expect(r.instrumentsSeen[0]!.kind).toBe("mf");
  });

  it("an account whose institution is no participant in the statement gets nothing, and is told", async () => {
    const r = await parse({ institution: "Omega Securities", name: "Demat", type: "broker" });
    expect(r.checkpoints).toEqual([]);
    expect(r.warnings.at(-1)).toBe("Nothing in this statement belongs to Omega Securities · Demat: no demat account with that participant.");
  });

  it("participants go by their own names: Zerodha's is Zerodha Broking, Wint Wealth's FourDegreeWater", () => {
    expect(participantMatches("ZERODHA BROKING LIMITED", { institution: "Zerodha", name: "Kite-Coin" })).toBe(true);
    expect(participantMatches("FOURDEGREEWATER SERVICES PRIVATE LIMITED", { institution: "Wint Wealth", name: "Bonds" })).toBe(true);
    expect(participantMatches("FOURDEGREEWATER SERVICES PRIVATE LIMITED", { institution: "Zerodha", name: "Kite-Coin" })).toBe(false);
    // a participant that renamed itself; an institution typed as one word still answers to its leading name
    expect(participantMatches("WINT SECURITIES PRIVATE LIMITED", { institution: "Wint Wealth", name: "Bonds" })).toBe(true);
    expect(participantMatches("WINT SECURITIES PRIVATE LIMITED", { institution: "WintWealth", name: "Bonds" })).toBe(true);
    expect(participantMatches("WINT SECURITIES PRIVATE LIMITED", { institution: "Zerodha", name: "Kite-Coin" })).toBe(false);
    expect(participantMatches("MONEYLICIOUS SECURITIES PRIVATE LIMITED", { institution: "Stable Money", name: "Bonds" })).toBe(false);
    expect(participantMatches("ZERODHA BROKING LIMITED", { institution: "Stable Money", name: "Bonds" })).toBe(false);
    expect(participantMatches("HDFC SECURITIES LIMITED", { institution: "HDFC Bank", name: "Savings" })).toBe(true);
    // what kind of account it is, in the account's own name, names no institution
    expect(participantMatches("OLD STOCKS AND SHARES LIMITED", { institution: "INDmoney", name: "US Stocks" })).toBe(false);
    expect(participantMatches("TRADING SAMPLE LIMITED", { institution: "Trading Sample", name: "Demat" })).toBe(true);
  });

  it("a listed company's printed name spells its symbol, for a share known without an ISIN", () => {
    expect(symbolSpelledBy("SAMPLE MOTORS LIMITED")).toBe("SAMPLEMOTORS");
    expect(symbolSpelledBy("ACME INDIA LIMITED - EQUITY SHARES")).toBe("ACMEINDIA");
    expect(symbolSpelledBy("EXAMPLE PETROLEUM CORPORATION LTD EQUITY SHARES")).toBeNull();
  });
});
