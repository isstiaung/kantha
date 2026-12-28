import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { aliasSourceFor, defaultsForParser, instrumentIdLookup, kindFromIsin, resolveInstrument, resolveInstruments } from "./resolve";

describe("defaultsForParser", () => {
  it("picks kind/asset class/geography per source and refines by ISIN", () => {
    expect(defaultsForParser("zerodha_tradebook", { isin: "INE123A01016", exchange: "NSE" })).toEqual({ kind: "equity", currency: "INR", assetClass: "equity", geography: "india", exchange: "NSE" });
    expect(defaultsForParser("zerodha_tradebook", { isin: "INF204KB14I2" }).kind).toBe("etf");
    expect(defaultsForParser("zerodha_tradebook", { isin: "INF204KB14I2", segment: "MF" }).kind).toBe("mf");
    expect(defaultsForParser("zerodha_tradebook", { isin: "IN0020230123" })).toMatchObject({ kind: "sgb", assetClass: "gold" });
    expect(defaultsForParser("cams_cas", { isin: "INF123A01234" })).toEqual({ kind: "mf", currency: "INR", assetClass: "equity", geography: "india", fundEvidence: true });
    // a scheme name with a plan or an option is a fund's, wherever it is listed; an ETF's name is not
    expect(defaultsForParser("nsdl_cdsl_cas", { isin: "INF204KB14I2", name: "SAMPLE FLEXI CAP FUND - DIRECT PLAN - GROWTH" })).toMatchObject({ kind: "mf", fundEvidence: true });
    expect(defaultsForParser("nsdl_cdsl_cas", { isin: "INF204KB14I2", name: "SAMPLE NIFTY 50 ETF" })).toMatchObject({ kind: "etf" });
    expect(defaultsForParser("nsdl_cdsl_cas", { isin: "INF204KB14I2", name: "SAMPLE NIFTY 50 ETF" }).fundEvidence).toBeUndefined();
    expect(defaultsForParser("indmoney_us_stocks")).toMatchObject({ kind: "equity", currency: "USD", geography: "us" });
    expect(defaultsForParser("equitylist_grants", { currency: "USD" })).toMatchObject({ kind: "option_grant", currency: "USD", geography: "us" });
    expect(defaultsForParser("equitylist_grants", { currency: "INR" })).toMatchObject({ kind: "option_grant", currency: "INR", geography: "india" });
    expect(kindFromIsin("INF000000001", { traded: false })).toBe("mf");
    expect(kindFromIsin("US0378331005", { traded: true })).toBeUndefined();
    expect(aliasSourceFor("zerodha_ledger")).toBe("zerodha");
    expect(aliasSourceFor("nsdl_cdsl_cas")).toBe("cas");
  });
});

describe("resolveInstrument", () => {
  it("creates with defaults, then matches by ISIN regardless of name, and learns aliases", async () => {
    const { db, close } = await testDb();
    const d = defaultsForParser("cams_cas", { isin: "INF123A01234" });
    const a = await resolveInstrument(db, { isin: "INF123A01234", name: "Sample Flexi Cap Fund - Direct Plan - Growth" }, d, { source: "cas" });
    expect(a).toMatchObject({ kind: "mf", isin: "INF123A01234", name: "Sample Flexi Cap Fund - Direct Plan - Growth", currency: "INR", assetClass: "equity", geography: "india", symbol: null });
    const b = await resolveInstrument(db, { isin: "INF123A01234", name: "Sample Flexi Cap Fund Direct Growth" }, d, { source: "cas" });
    expect(b.id).toBe(a.id);
    // name-only reference (e.g. from a holdings statement) resolves through the learned alias
    const c = await resolveInstrument(db, { name: "Sample Flexi Cap Fund Direct Growth" }, d, { source: "cas" });
    expect(c.id).toBe(a.id);
    expect(await repo.resolveAlias(db, "cas", "Sample Flexi Cap Fund - Direct Plan - Growth")).toBe(a.id);
    expect(await repo.listInstruments(db)).toHaveLength(1);
    close();
  });

  it("matches symbols case-insensitively within a currency and keeps markets apart", async () => {
    const { db, close } = await testDb();
    const inr = defaultsForParser("zerodha_tradebook");
    const usd = defaultsForParser("indmoney_us_stocks");
    const nse = await resolveInstrument(db, { symbol: "ITC" }, inr, { source: "zerodha" });
    const again = await resolveInstrument(db, { symbol: "itc" }, inr, { source: "zerodha" });
    expect(again.id).toBe(nse.id);
    const us = await resolveInstrument(db, { symbol: "ITC", name: "ITC Holdings Corp" }, usd, { source: "indmoney" });
    expect(us.id).not.toBe(nse.id);
    expect(us).toMatchObject({ currency: "USD", geography: "us", exchange: "US" });
    expect(await repo.listInstruments(db)).toHaveLength(2);
    close();
  });

  it("backfills a missing ISIN on a symbol match and prefers an existing instrument by exact name", async () => {
    const { db, close } = await testDb();
    const inr = defaultsForParser("zerodha_tradebook");
    const manual = await repo.createInstrument(db, { kind: "equity", name: "Sample Co Ltd", symbol: "SAMPLECO", currency: "INR", assetClass: "equity", geography: "india" });
    const hit = await resolveInstrument(db, { symbol: "SAMPLECO", isin: "INE123A01016" }, inr, { source: "zerodha" });
    expect(hit.id).toBe(manual.id);
    expect(hit.isin).toBe("INE123A01016");
    const byIsin = await resolveInstrument(db, { isin: "INE123A01016" }, inr, { source: "other" });
    expect(byIsin.id).toBe(manual.id);
    const named = await repo.createInstrument(db, { kind: "equity", name: "Demo Technologies Inc", currency: "USD", assetClass: "equity", geography: "us" });
    const byName = await resolveInstrument(db, { symbol: "DEMO", name: "demo technologies inc" }, defaultsForParser("indmoney_us_stocks"), { source: "indmoney" });
    expect(byName.id).toBe(named.id);
    expect(byName.symbol).toBe("DEMO");
    close();
  });

  it("resolves a parser's instrumentsSeen in one go and builds the commit lookup", async () => {
    const { db, close } = await testDb();
    const refs = [
      { symbol: "SAMPLECO", isin: "INE123A01016" },
      { symbol: "NIFTYBEEZ", isin: "INF204KB14I2" },
      { symbol: "SGBAUG29V-GB", isin: "IN0020230123" },
      { symbol: "sampleco", isin: "INE123A01016" },
    ];
    const map = await resolveInstruments(db, refs, "zerodha_tradebook", { hintFor: () => ({ exchange: "NSE" }) });
    expect(map.size).toBe(3);
    const lookup = instrumentIdLookup(map);
    const all = await repo.listInstruments(db);
    expect(all).toHaveLength(3);
    expect(all.find((i) => i.isin === "INF204KB14I2")).toMatchObject({ kind: "etf", exchange: "NSE" });
    expect(all.find((i) => i.isin === "IN0020230123")).toMatchObject({ kind: "sgb", assetClass: "gold" });
    expect(lookup({ symbol: "SAMPLECO" })).toBe(all.find((i) => i.symbol === "SAMPLECO")!.id);
    expect(lookup({ isin: "INE123A01016" })).toBe(lookup({ symbol: "SAMPLECO" }));
    expect(lookup({ symbol: "UNKNOWN" })).toBeNull();
    expect(await repo.resolveAlias(db, "zerodha", "NIFTYBEEZ")).toBe(all.find((i) => i.isin === "INF204KB14I2")!.id);
    close();
  });
});

describe("parser-stated kind", () => {
  it("a deposit met by any parser resolves as fixed income with its terms, an RD by sub-class", async () => {
    const { defaultsForParser } = await import("./resolve");
    const fd = defaultsForParser("axis_relationship", { kind: "fd", terms: { kind: "fd", principal: "50000", rate: "7" } });
    expect(fd).toMatchObject({ kind: "fd", assetClass: "debt", subClass: "FD", priceSource: "accrual", manualValued: true, identifiers: { principal: "50000" } });
    const rd = defaultsForParser("axis_relationship", { kind: "fd", terms: { kind: "rd", instalment: "5000" } });
    expect(rd.subClass).toBe("RD");
    expect(defaultsForParser("axis_relationship", {}).kind).toBe("equity");
    expect(defaultsForParser("fixed_income_holdings", { kind: "bond" }).subClass).toBe("Bonds");
  });
});

describe("kindFromIsin", () => {
  it("tells SGBs from other government securities by the symbol or name", () => {
    expect(kindFromIsin("IN0020240019", { traded: true, symbol: "SGBMAR29X" })).toBe("sgb");
    expect(kindFromIsin("IN0020200112", { traded: true, name: "SOVEREIGN GOLD BOND 2.50% JUN 2031" })).toBe("sgb");
    expect(kindFromIsin("IN0020240027", { traded: true, symbol: "717GS2028" })).toBe("bond");
    expect(kindFromIsin("IN0020240027", { traded: true })).toBe("sgb"); // nothing to go on: the documented assumption
  });
  it("reads the debenture type code of a company ISIN", () => {
    expect(kindFromIsin("INE123A07011", { traded: true, symbol: "1120ABC27" })).toBe("bond");
    expect(kindFromIsin("INE000K07809", { traded: true })).toBe("bond");
    expect(kindFromIsin("INE002A01018", { traded: true, symbol: "RELIANCE" })).toBe("equity");
  });
  it("gives bonds a debt default through the Zerodha parsers", () => {
    expect(defaultsForParser("zerodha_tradebook", { isin: "INE123A07011", symbol: "1120ABC27" })).toMatchObject({ kind: "bond", assetClass: "debt", subClass: "Bonds" });
    expect(defaultsForParser("zerodha_taxpnl", { isin: "IN0020240027", symbol: "717GS2028" })).toMatchObject({ kind: "bond", assetClass: "debt" });
    expect(defaultsForParser("zerodha_taxpnl", { isin: "IN0020240019", symbol: "SGBMAR29X" })).toMatchObject({ kind: "sgb", assetClass: "gold" });
  });
});

describe("kindFromIsin: BSE-style SGB names", () => {
  it("reads 'GOLDBONDS' as a sovereign gold bond", () => {
    expect(kindFromIsin("IN0020190073", { traded: true, name: "2.50%GOLDBONDS2027SR-IV" })).toBe("sgb");
    expect(kindFromIsin("IN0020190073", { traded: true, name: "7.26% GS 2033" })).toBe("bond");
  });
});

describe("an instrument carries the ISIN its latest-dated evidence prints", () => {
  const OLD = { isin: "INF732E01102", symbol: "GOLDBEES" };
  const NEW = { isin: "INF204KB17I5", symbol: "GOLDBEES" };
  const run = async (order: { ref: typeof OLD; on: string }[]) => {
    const { db } = await testDb();
    const ids = new Set<string>();
    for (const { ref, on } of order) ids.add((await resolveInstruments(db, [ref], "zerodha_tradebook", { seenOnFor: () => on as never })).get(`${ref.isin}|${ref.symbol}|`)?.id ?? (await repo.listInstruments(db))[0]!.id);
    return { list: await repo.listInstruments(db), ids };
  };
  it("old file first, then new: the new ISIN, one instrument", async () => {
    const { list } = await run([{ ref: OLD, on: "2019-07-02" }, { ref: NEW, on: "2025-02-13" }]);
    expect(list.map((i) => i.isin)).toEqual([NEW.isin]);
  });
  it("new file first, then old: still the new ISIN, one instrument", async () => {
    const { list } = await run([{ ref: NEW, on: "2025-02-13" }, { ref: OLD, on: "2019-07-02" }]);
    expect(list.map((i) => i.isin)).toEqual([NEW.isin]);
  });
  it("an old file after the switch finds the same instrument and leaves the ISIN", async () => {
    const { list } = await run([{ ref: OLD, on: "2019-07-02" }, { ref: NEW, on: "2025-02-13" }, { ref: { isin: OLD.isin, symbol: "GOLDBEES" }, on: "2020-01-01" }]);
    expect(list.map((i) => i.isin)).toEqual([NEW.isin]);
  });
  it("an instrument with no date for its ISIN (made before the rule) keeps it", async () => {
    const { db } = await testDb();
    await resolveInstrument(db, NEW, defaultsForParser("zerodha_tradebook", NEW));
    await resolveInstruments(db, [OLD], "zerodha_tradebook", { seenOnFor: () => "2027-01-01" as never });
    expect((await repo.listInstruments(db)).map((i) => i.isin)).toEqual([NEW.isin]);
  });
});

describe("the latest-ISIN rule's edges", () => {
  it("two files of the same day agree whatever their order", async () => {
    const A = { isin: "INF732E01102", symbol: "GOLDBEES" };
    const B = { isin: "INF204KB17I5", symbol: "GOLDBEES" };
    const final = async (first: typeof A, second: typeof A) => {
      const { db } = await testDb();
      await resolveInstruments(db, [first], "zerodha_tradebook", { seenOnFor: () => "2025-01-01" as never });
      await resolveInstruments(db, [second], "zerodha_tradebook", { seenOnFor: () => "2025-01-01" as never });
      return (await repo.listInstruments(db)).map((i) => i.isin);
    };
    expect(await final(A, B)).toEqual(await final(B, A));
  });
  it("a symbol match never moves a share's ISIN to a fund's or a bond's", async () => {
    const { db } = await testDb();
    await resolveInstruments(db, [{ isin: "INE000A01010", symbol: "SAMPLE" }], "zerodha_tradebook", { seenOnFor: () => "2020-01-01" as never });
    await resolveInstruments(db, [{ isin: "INF000A01010", symbol: "SAMPLE" }], "zerodha_tradebook", { seenOnFor: () => "2025-01-01" as never });
    expect((await repo.listInstruments(db)).some((i) => i.isin === "INE000A01010")).toBe(true);
  });
});

describe("a fund held in demat", () => {
  const ISIN = "INF000A01AA1";
  const asEtf = (db: Parameters<typeof resolveInstruments>[0]) => resolveInstruments(db, [{ isin: ISIN, name: "SAMPLE FLEXI CAP FUND" }], "nsdl_cdsl_cas", { seenOn: "2026-11-30" });
  const asFund = (db: Parameters<typeof resolveInstruments>[0]) => resolveInstruments(db, [{ isin: ISIN, symbol: "SAMPLE FLEXI CAP FUND" }], "zerodha_tradebook", { hintFor: () => ({ segment: "MF" }), seenOn: "2026-11-12" });

  it("taken for an ETF from its ISIN becomes a fund when the broker's MF segment lists it: its exchange prices go so its NAV is fetched", async () => {
    const { db, close } = await testDb();
    await asEtf(db);
    const etf = (await repo.listInstruments(db))[0]!;
    expect([etf.kind, etf.exchange]).toEqual(["etf", "NSE"]);
    await repo.upsertPrices(db, [{ instrumentId: etf.id, date: "2026-11-01", price: D("100"), currency: "INR", source: "yahoo" }, { instrumentId: etf.id, date: "2026-11-02", price: D("101"), currency: "INR", source: "manual" }]);
    await asFund(db);
    const fund = (await repo.listInstruments(db))[0]!;
    expect([fund.id, fund.kind, fund.exchange]).toEqual([etf.id, "mf", null]);
    // the exchange's price is gone, the one the user typed stays
    expect((await repo.pricesFor(db, fund.id)).map((p) => p.source)).toEqual(["manual"]);
    close();
  });

  it("whose kind the user set is left as the user set it", async () => {
    const { db, close } = await testDb();
    await asEtf(db);
    const etf = (await repo.listInstruments(db))[0]!;
    await repo.appendDecision(db, { kind: "instrument.update", payload: { instrument: { isin: ISIN, kind: "etf", symbol: null, name: etf.name }, patch: { kind: "etf" } }, requires: [], recordedAt: "2026-12-01T00:00:00Z", status: "applied" });
    await asFund(db);
    expect((await repo.listInstruments(db))[0]!.kind).toBe("etf");
    close();
  });

  it("made before the rule: the one-off maintenance re-kinds it from the MF segment rows on the ledger, and only it", async () => {
    const { rekindFundsFromEvidence } = await import("./resolve");
    const { db, close } = await testDb();
    const broker = await repo.createAccount(db, { name: "Demat", institution: "Zerodha", type: "broker", currency: "INR", country: "IN" });
    const fund = await repo.createInstrument(db, { kind: "etf", name: "SAMPLE FLEXI CAP FUND", symbol: "SAMPLE FLEXI CAP FUND", isin: ISIN, exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" });
    const etf = await repo.createInstrument(db, { kind: "etf", name: "SAMPLE NIFTY 50 ETF", symbol: "SAMPLEBEES", isin: "INF000A01BB9", exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" });
    const named = await repo.createInstrument(db, { kind: "etf", name: "SAMPLE MIDCAP FUND - REGULAR PLAN - IDCW", isin: "INF000A01CC7", exchange: "NSE", currency: "INR", assetClass: "equity", geography: "india" });
    const buy = (instrumentId: string, segment: string) => ({ accountId: broker.id, instrumentId, type: "BUY" as const, tradeDate: "2026-11-12", quantity: D(1), price: D(100), amount: D(100), fees: D(0), taxes: D(0), currency: "INR", narration: null, raw: { segment } });
    await repo.createTransaction(db, buy(fund.id, "MF"));
    await repo.createTransaction(db, buy(etf.id, "EQ"));
    expect((await rekindFundsFromEvidence(db)).sort()).toEqual([fund.id, named.id].sort());
    expect((await repo.listInstruments(db)).map((i) => [i.name, i.kind]).sort()).toEqual([
      ["SAMPLE FLEXI CAP FUND", "mf"],
      ["SAMPLE MIDCAP FUND - REGULAR PLAN - IDCW", "mf"],
      ["SAMPLE NIFTY 50 ETF", "etf"],
    ]);
    expect(await rekindFundsFromEvidence(db)).toEqual([]);
    close();
  });
});
