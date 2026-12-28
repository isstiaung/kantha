// A fund's class is read from its names. Scheme names below are AMFI's category words with made-up houses.
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { perform } from "@/core/decisions";
import { fundClassFromNames, npsClass } from "@/core/market/fundClass";
import { resolveAmfiCodes } from "@/core/market/sources/amfiCodes";
import * as repo from "@/core/repo";
import { reclassAll } from "./reclass";
import { defaultsForParser, resolveInstrument } from "./resolve";

const cls = (...names: string[]) => fundClassFromNames(names)?.assetClass ?? null;

describe("fund classes by name", () => {
  it("reads gold, silver and debt funds, and leaves share funds and balanced ones alone", () => {
    for (const n of ["GOLDBEES", "SETFGOLD", "Blue Gold ETF Fund of Fund", "BLUESILVER"]) expect([n, cls(n)]).toEqual([n, "gold"]);
    for (const n of ["LIQUIDBEES", "Blue Liquid Fund", "Blue Money Market Fund", "Blue Overnight Fund", "LTGILTBEES", "Blue Corporate Bond Fund", "Blue Low Duration Fund", "Blue Banking & PSU Fund", "Blue Income Opportunities Fund", "Blue Conservative Hybrid Fund"]) expect([n, cls(n)]).toEqual([n, "debt"]);
    for (const n of ["SETFNIF50", "Blue Large Cap Fund", "Blue Long Term Equity Fund", "Blue Equity & Bond Fund", "Blue Aggressive Hybrid Fund", "Blue Dynamic Asset Allocation Fund", "Blue Banking and Financial Services Fund", "Blue Golden Years Fund", "Blue Flexi Cap Fund - Income Distribution cum Capital Withdrawal"]) expect([n, cls(n)]).toEqual([n, null]);
  });
  it("reads a pension scheme by its letter and tier, direct or not", () => {
    expect(["NPS-BLUE-E-T1", "NPS-BLUE-C-T1", "NPS-BLUE-G-T2-DIRECT"].map((s) => [npsClass(s).assetClass, npsClass(s).liquidity])).toEqual([["equity", "locked"], ["debt", "locked"], ["debt", "liquid"]]);
    for (const p of ["nps_protean_statement", "nps_cra_statement"]) expect(defaultsForParser(p, { symbol: "NPS-BLUE-G-T1", kind: "nps_scheme" })).toMatchObject({ kind: "nps_scheme", assetClass: "debt", subClass: "NPS-G" });
  });
});

describe("fund classes in the ledger", () => {
  const fund = (o: { kind: "etf" | "mf"; name: string; isin: string }) => ({ ...o, symbol: o.name, currency: "INR", assetClass: "equity" as const, geography: "india" as const });
  it("a new gold ETF is gold on import; a fund known by a code is debt once AMFI's name says so", async () => {
    const { db, close } = await testDb();
    const gold = await resolveInstrument(db, { symbol: "BLUEGOLD", isin: "INF000X01011" }, defaultsForParser("zerodha_tradebook", { symbol: "BLUEGOLD", isin: "INF000X01011", segment: "EQ" }));
    expect([gold.kind, gold.assetClass]).toEqual(["etf", "gold"]);
    const coded = await repo.createInstrument(db, fund({ kind: "mf", name: "BLGZ-GR", isin: "INF000X01029" }));
    await resolveAmfiCodes(db, async () => ({ status: 200, text: async () => "1;INF000X01029;-;Blue Gilt Fund;10.0;22-Dec-2026" }), [coded]);
    expect((await repo.getInstrument(db, coded.id))!).toMatchObject({ assetClass: "debt", subClass: "Debt fund" });
    close();
  });
  it("a class the owner set stays", async () => {
    const { db, close } = await testDb();
    const i = await repo.createInstrument(db, fund({ kind: "etf", name: "BLUESILVER", isin: "INF000X01037" }));
    await perform(db, "instrument.update", { id: i.id, patch: { assetClass: "debt" } });
    await reclassAll(db);
    expect((await repo.getInstrument(db, i.id))!.assetClass).toBe("debt");
    // set back to equity by hand: still theirs, though the name says silver
    await perform(db, "instrument.update", { id: i.id, patch: { assetClass: "equity" } });
    await reclassAll(db);
    expect((await repo.getInstrument(db, i.id))!.assetClass).toBe("equity");
    close();
  });
});
