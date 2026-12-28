import { describe, expect, it } from "vitest";
import { loadSetup, parseSetup, perform, serialiseSetup } from "@/core/decisions";
import { describeDecision } from "@/core/decisions/journal";
import { testDb } from "@/core/db/testing";
import { withLedgerLock } from "@/core/ledgerLock";
import { setSetting } from "@/core/repo/settings";
import {
  DEFAULT_TAX_SETTINGS,
  TAX_FUND_KINDS_KEY,
  TAX_OPENING_LOSSES_KEY,
  TAX_RATES_KEY,
  checkedTaxSetting,
  gainsOptions,
  loadTaxSettings,
  setFundTaxKind,
  setOneInstalment,
  setOpeningLosses,
  setSlabRate,
  setSurchargeRate,
  type TaxSettings,
} from "./settings";

/** The settings with every number as plain text. */
const plain = (s: TaxSettings) => ({
  slabRate: s.slabRate?.toFixed() ?? null,
  surchargeRate: s.surchargeRate.toFixed(),
  oneInstalment: s.oneInstalment,
  fundKinds: s.fundKinds,
  openingLosses: Object.fromEntries(Object.entries(s.openingLosses).map(([fy, l]) => [fy, l.map((x) => `${x.fy} st ${x.shortTerm.toFixed()} lt ${x.longTerm.toFixed()}`)])),
});

describe("tax settings", () => {
  it("nothing set: no slab rate, no surcharge, four instalments, no answers", async () => {
    const { db } = await testDb();
    expect(plain(await loadTaxSettings(db))).toEqual(plain(DEFAULT_TAX_SETTINGS));
    expect(plain(await loadTaxSettings(db))).toEqual({ slabRate: null, surchargeRate: "0", oneInstalment: false, fundKinds: {}, openingLosses: {} });
  });

  it("each setting is kept, changed and taken back", async () => {
    const { db } = await testDb();
    await setSlabRate(db, "30");
    await setSurchargeRate(db, "10.0");
    await setOneInstalment(db, true);
    await setFundTaxKind(db, "INF000A01AA1", "hybrid");
    await setFundTaxKind(db, "name:Sample Multi Asset Fund", "other");
    await setOpeningLosses(db, 2025, [
      { fy: 2023, shortTerm: "1000", longTerm: "0" },
      { fy: 2021, shortTerm: "0", longTerm: "2500.50" },
    ]);
    expect(plain(await loadTaxSettings(db))).toEqual({
      slabRate: "30",
      surchargeRate: "10",
      oneInstalment: true,
      fundKinds: { INF000A01AA1: "hybrid", "name:Sample Multi Asset Fund": "other" },
      openingLosses: { 2025: ["2021 st 0 lt 2500.5", "2023 st 1000 lt 0"] },
    });
    await setSlabRate(db, null);
    await setSurchargeRate(db, null);
    await setOneInstalment(db, false);
    await setFundTaxKind(db, "INF000A01AA1", null);
    await setOpeningLosses(db, 2025, null);
    expect(plain(await loadTaxSettings(db))).toEqual({ slabRate: null, surchargeRate: "0", oneInstalment: false, fundKinds: { "name:Sample Multi Asset Fund": "other" }, openingLosses: {} });
  });

  it("a year whose return carried no loss is kept as filed with none: it is not the app's own figure", async () => {
    const { db } = await testDb();
    await setOpeningLosses(db, 2025, []);
    const s = await loadTaxSettings(db);
    expect(s.openingLosses).toEqual({ 2025: [] });
    expect(gainsOptions(s).openingLosses[2025]).toEqual([]);
  });

  it("comes back in the shape the gains report takes", async () => {
    const { db } = await testDb();
    await setSlabRate(db, "20");
    await setFundTaxKind(db, "INF000A01AA1", "debt");
    const o = gainsOptions(await loadTaxSettings(db));
    expect([String(o.slabRate), String(o.surchargeRate), o.fundKinds, o.openingLosses]).toEqual(["20", "0", { INF000A01AA1: "debt" }, {}]);
  });

  it.each<[string, Parameters<typeof checkedTaxSetting>[0], string]>([
    ["a slab rate over 100", { what: "slabRate", percent: "101" }, "Slab rate must be a percentage from 0 to 100."],
    ["a slab rate that is no number", { what: "slabRate", percent: "thirty" }, "Slab rate must be a percentage from 0 to 100."],
    ["a negative surcharge", { what: "surchargeRate", percent: "-1" }, "Surcharge must be a percentage from 0 to 100."],
    ["a fund kind the app does not know", { what: "fundKind", key: "INF000A01AA1", name: "Sample Fund", kind: "liquid" as never }, "How a fund is taxed must be equity, hybrid, debt or other."],
    ["a fund with no key", { what: "fundKind", key: " ", name: "Sample Fund", kind: "debt" }, "How a fund is taxed must be equity, hybrid, debt or other."],
    ["a loss of the year it opens", { what: "openingLosses", fy: 2025, losses: [{ fy: 2025, shortTerm: "1", longTerm: "0" }] }, "Each loss brought forward must be from a different, earlier financial year."],
    ["two losses of one year", { what: "openingLosses", fy: 2025, losses: [{ fy: 2023, shortTerm: "1", longTerm: "0" }, { fy: 2023, shortTerm: "2", longTerm: "0" }] }, "Each loss brought forward must be from a different, earlier financial year."],
    ["a negative loss", { what: "openingLosses", fy: 2025, losses: [{ fy: 2023, shortTerm: "-5", longTerm: "0" }] }, "A loss brought forward must be an amount of zero or more."],
  ])("refuses %s, and nothing is kept", async (_what, change, message) => {
    const { db } = await testDb();
    expect(() => checkedTaxSetting(change)).toThrow(message);
    await expect(perform(db, "tax.setting", change)).rejects.toThrow(message);
    expect(plain(await loadTaxSettings(db))).toEqual(plain(DEFAULT_TAX_SETTINGS));
  });

  it("the edges of a rate are allowed: 0 and 100", () => {
    expect(checkedTaxSetting({ what: "slabRate", percent: "0" })).toEqual({ what: "slabRate", percent: "0" });
    expect(checkedTaxSetting({ what: "surchargeRate", percent: "100" })).toEqual({ what: "surchargeRate", percent: "100" });
    expect(checkedTaxSetting({ what: "slabRate", percent: " 31.20 " })).toEqual({ what: "slabRate", percent: "31.2" });
  });

  it("leaves out what is stored and the app does not know", async () => {
    const { db } = await testDb();
    await setSetting(db, TAX_RATES_KEY, { slabRate: "140", surchargeRate: "x" });
    await setSetting(db, TAX_FUND_KINDS_KEY, { A: "equity", B: "no such kind" });
    await setSetting(db, TAX_OPENING_LOSSES_KEY, { 2025: [{ fy: 2023, shortTerm: "10", longTerm: "0" }, { fy: "x", shortTerm: "1", longTerm: "1" }], later: [] });
    expect(plain(await loadTaxSettings(db))).toEqual({ slabRate: null, surchargeRate: "0", oneInstalment: false, fundKinds: { A: "equity" }, openingLosses: { 2025: ["2023 st 10 lt 0"] } });
  });
});

describe("tax.setting: the journalled decision", () => {
  it("is applied and kept in the journal", async () => {
    const { db } = await testDb();
    await perform(db, "tax.setting", { what: "slabRate", percent: "30" });
    await perform(db, "tax.setting", { what: "fundKind", key: "INF000A01AA1", name: "Sample Balanced Advantage Fund", kind: "hybrid" });
    expect(plain(await loadTaxSettings(db))).toMatchObject({ slabRate: "30", fundKinds: { INF000A01AA1: "hybrid" } });
    expect((await db.query.decisions.findMany()).map((d) => [d.kind, d.status])).toEqual([
      ["tax.setting", "applied"],
      ["tax.setting", "applied"],
    ]);
  });

  it("says what was decided in words", () => {
    const said = (payload: unknown) => describeDecision("tax.setting", payload);
    expect(said({ what: "slabRate", percent: "30" })).toBe("Tax: your slab rate is 30%");
    expect(said({ what: "slabRate", percent: "31.2" })).toBe("Tax: your slab rate is 31.2%");
    expect(said({ what: "slabRate", percent: null })).toBe("Tax: no slab rate");
    expect(said({ what: "surchargeRate", percent: "15" })).toBe("Tax: your surcharge is 15%");
    expect(said({ what: "surchargeRate", percent: null })).toBe("Tax: your surcharge is 0%");
    expect(said({ what: "oneInstalment", on: true })).toBe("Tax: you pay advance tax in one instalment by 15 March");
    expect(said({ what: "oneInstalment", on: false })).toBe("Tax: you pay advance tax in four instalments");
    expect(said({ what: "fundKind", key: "INF000A01AA1", name: "Sample Fund", kind: "debt" })).toBe("Tax: Sample Fund is taxed as a debt fund");
    expect(said({ what: "fundKind", key: "INF000A01AA1", name: "Sample Fund", kind: "other" })).toBe("Tax: Sample Fund is taxed as a gold, international or other fund");
    expect(said({ what: "fundKind", key: "INF000A01AA1", name: "Sample Fund", kind: null })).toBe("Tax: Sample Fund is taxed as the app reads it");
    expect(said({ what: "openingLosses", fy: 2025, losses: [] })).toBe("Tax: losses brought forward into FY 2025-26 are as you filed them");
    expect(said({ what: "openingLosses", fy: 2025, losses: null })).toBe("Tax: losses brought forward into FY 2025-26 are as the app works them out");
  });

  it("every setting holds when the saved setup is loaded into an empty database, the last word on each winning", async () => {
    const { db } = await testDb();
    await perform(db, "tax.setting", { what: "slabRate", percent: "20" });
    await perform(db, "tax.setting", { what: "slabRate", percent: "30" });
    await perform(db, "tax.setting", { what: "surchargeRate", percent: "10" });
    await perform(db, "tax.setting", { what: "oneInstalment", on: true });
    await perform(db, "tax.setting", { what: "fundKind", key: "INF000A01AA1", name: "Sample Balanced Advantage Fund", kind: "hybrid" });
    await perform(db, "tax.setting", { what: "fundKind", key: "symbol:SMPGOLD", name: "Sample Gold ETF", kind: "other" });
    await perform(db, "tax.setting", { what: "fundKind", key: "name:Sample Old Fund", name: "Sample Old Fund", kind: "debt" });
    await perform(db, "tax.setting", { what: "fundKind", key: "name:Sample Old Fund", name: "Sample Old Fund", kind: null });
    await perform(db, "tax.setting", { what: "openingLosses", fy: 2024, losses: [{ fy: 2022, shortTerm: "500", longTerm: "0" }] });
    await perform(db, "tax.setting", { what: "openingLosses", fy: 2024, losses: null });
    await perform(db, "tax.setting", { what: "openingLosses", fy: 2025, losses: [{ fy: 2023, shortTerm: "12000", longTerm: "3400.75" }] });
    const before = plain(await loadTaxSettings(db));
    expect(before).toEqual({
      slabRate: "30",
      surchargeRate: "10",
      oneInstalment: true,
      fundKinds: { INF000A01AA1: "hybrid", "symbol:SMPGOLD": "other" },
      openingLosses: { 2025: ["2023 st 12000 lt 3400.75"] },
    });
    const setup = await serialiseSetup(db);
    const after = await testDb();
    await withLedgerLock(after.db, () => loadSetup(after.db, parseSetup(setup)));
    expect(plain(await loadTaxSettings(after.db))).toEqual(before);
  });
});
