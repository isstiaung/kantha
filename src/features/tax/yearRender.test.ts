// The three panels (By year, Schedule 112A, Settings) rendered to static markup from a synthetic ledger: nothing throws, and
// nothing shown is a raw code or a catalog key. What a click opens (a holding's lots, the losses form, the source of a
// 31 Jan 2018 value) is rendered apart.
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { buildAnalytics } from "@/core/analytics/context";
import type { Transaction } from "@/core/db/schema";
import { buy, mkAccount, mkInstrument, sell } from "@/core/engine/testutil";
import { D } from "@/core/model/decimal";
import { capitalGains, DEFAULT_TAX_SETTINGS, gainsOptions, investmentIncome, type TaxSettings } from "@/core/tax";
import { Schedule112APanel, FmvSource } from "./Schedule112APanel";
import { fmvRows } from "./schedule";
import { LossForm, SettingsPanel } from "./SettingsPanel";
import { lossDraft } from "./settings";
import type { TaxData } from "./useTax";
import { gainsByHolding } from "./year";
import { HoldingLines, YearPanel } from "./YearPanel";

vi.mock("@/app/DbProvider", () => ({ useDb: () => ({ db: {} }) }));

const broker = mkAccount({ id: "broker", type: "broker" });
const folio = mkAccount({ id: "folio", type: "mf_folio_set" });
const INSTRUMENTS = [
  mkInstrument({ id: "ALPHA", kind: "equity", exchange: "NSE", isin: "INE000A01011", name: "Alpha Sample Limited" }),
  mkInstrument({ id: "OLD", kind: "equity", exchange: "NSE", isin: "INE000C01017", name: "Gamma Sample Limited" }),
  mkInstrument({ id: "DEBT", kind: "mf", assetClass: "debt", subClass: "Debt fund", isin: "INF000A01AB9", name: "Sample Corporate Bond Fund" }),
  mkInstrument({ id: "MIXED", kind: "mf", isin: "INF000A01AC7", name: "Sample Balanced Advantage Fund" }),
];
/** A loss in FY 2023-24; in FY 2024-25 a long-term gain on a share bought before 31 Jan 2018, a slab-rate gain and a fund of unknown mix. */
const LEDGER: Transaction[] = [
  buy("broker", "ALPHA", "2023-05-01", 10, 100),
  sell("broker", "ALPHA", "2023-09-01", 10, 60),
  buy("broker", "OLD", "2017-03-01", 10, 100),
  sell("broker", "OLD", "2024-10-01", 10, 300),
  buy("folio", "DEBT", "2023-06-01", 100, 10),
  sell("folio", "DEBT", "2024-11-01", 100, 12),
  buy("folio", "MIXED", "2024-08-01", 10, 10),
  sell("folio", "MIXED", "2024-09-10", 10, 11),
];
const NO_FMV: TaxData["fmv"] = { values: {}, sources: {}, owner: {}, notFound: {}, fetchedAt: null };

function taxData(settings: TaxSettings, today: string, transactions = LEDGER): TaxData {
  const analytics = buildAnalytics({ transactions, instruments: INSTRUMENTS, accounts: [broker, folio], prices: [], fxRates: [], valuations: [] });
  const options = gainsOptions(settings);
  const report = capitalGains(analytics, options);
  return { analytics, settings, fmv: NO_FMV, options, report, links: [], income: investmentIncome(analytics, report, { links: [] }), docs: [], today };
}

const SETTINGS: [string, TaxSettings][] = [
  ["nothing set", DEFAULT_TAX_SETTINGS],
  ["everything set", { slabRate: D(30), surchargeRate: D(10), oneInstalment: true, fundKinds: { INF000Z01ZZ9: "debt" }, openingLosses: { 2024: [{ fy: 2022, shortTerm: D(5000), longTerm: D(100) }], 2021: [] } }],
];

const go = () => undefined;
const render = (el: ReactElement) => renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, el));
const words = (html: string) => html.replace(/<[^>]+>/g, " ");
/** A catalog key or a code (words joined by underscores) left in what is shown. */
const leaks = (html: string) => [...new Set(words(html).match(/\b(?:tax|terms|app|settings)\.[a-z]\w*(?:\.\w+)+|\b[a-z]+(?:_[a-z0-9]+)+\b/g) ?? [])];

describe("the panels render in words", () => {
  for (const [label, settings] of SETTINGS) {
    it(`By year, every year, with ${label}`, () => {
      for (const today of ["2023-06-01", "2024-06-01", "2026-12-25"]) {
        const html = render(createElement(YearPanel, { tax: taxData(settings, today), go }));
        expect(leaks(html)).toEqual([]);
        expect(html).toContain("Estimate");
      }
    });

    it(`Schedule 112A and Settings, with ${label}`, () => {
      const tax = taxData(settings, "2026-12-25");
      const schedule = render(createElement(Schedule112APanel, { tax, go }));
      expect(leaks(schedule)).toEqual([]);
      expect(schedule).toContain("Gamma Sample Limited");
      const panel = render(createElement(SettingsPanel, { tax, go }));
      expect(leaks(panel)).toEqual([]);
      // the fund whose mix the name does not give is offered a choice
      expect(panel).toContain("Sample Balanced Advantage Fund");
    });
  }

  it("says what there is to say of an empty ledger", () => {
    const tax = taxData(DEFAULT_TAX_SETTINGS, "2026-12-25", []);
    for (const panel of [YearPanel, Schedule112APanel, SettingsPanel]) expect(leaks(render(createElement(panel, { tax, go })))).toEqual([]);
  });

  it("asks for the slab rate only when a gain is taxed at it", () => {
    const html = (transactions: Transaction[]) => words(render(createElement(YearPanel, { tax: taxData(DEFAULT_TAX_SETTINGS, "2024-06-01", transactions), go })));
    // FY 2024-25 has a debt-fund gain of ₹200 taxed at the slab rate
    expect(html(LEDGER.slice(2))).toContain("Set slab rate");
    // with the earlier year's loss of ₹400 brought forward nothing is left to tax at it
    expect(html(LEDGER)).not.toContain("Set slab rate");
  });
});

describe("what a click opens", () => {
  it("lists a holding's lots, with why any is not sure said once", () => {
    const { report } = taxData(SETTINGS[1]![1], "2026-12-25");
    let lots = 0;
    for (const year of report.years) {
      for (const holding of gainsByHolding(year.lines)) {
        const html = render(createElement(HoldingLines, { holding }));
        expect(leaks(html)).toEqual([]);
        expect((html.match(/<tr/g) ?? []).length).toBe(holding.lines.length + 1);
        lots += holding.lines.length;
      }
    }
    expect(lots).toBe(4);
  });

  it("shows the form for losses as filed", () => {
    const { report, settings } = taxData(SETTINGS[1]![1], "2026-12-25");
    const none = () => undefined;
    const html = render(createElement(LossForm, { draft: { ...lossDraft(2024, settings.openingLosses, report), isNew: false }, openYears: [2024], busy: false, onYear: none, onRows: none, onCancel: none, onSave: none }));
    expect(leaks(html)).toEqual([]);
    expect(html).toContain("FY 2022-23");
  });

  it("says where a 31 Jan 2018 value came from, or why there is none, in every state", () => {
    const fetched = { perUnit: D(250), basis: "exchange_high" as const, day: "2018-01-31", bse: D(250), nse: D(240), sure: false, reason: "exchanges_differ" as const };
    const wanted = (key: string, over: object = {}) => ({ key, instrumentId: key, isin: "INE000A01011", listed: true, sold: { plain: 1, restructured: 1 }, held: { plain: 0, restructured: 0 }, ownerOnly: false, ...over });
    const rows = fmvRows(
      [wanted("A"), wanted("B", { ownerOnly: true }), wanted("C", { isin: null }), wanted("D"), wanted("E"), wanted("F", { ownerOnly: true }), wanted("G")],
      {
        sources: { A: { perUnit: D(250), from: "fetched", fetched, sure: false, reason: "exchanges_differ" }, E: { perUnit: D(9), from: "owner", fetched, sure: true, reason: null } },
        owner: { E: "9", F: "4" },
        notFound: { D: "not_in_exchange_files" },
      },
      (id) => id,
    );
    expect(rows).toHaveLength(7);
    for (const row of rows) {
      const html = render(createElement(FmvSource, { row }));
      expect(leaks(html)).toEqual([]);
      expect(words(html).trim()).not.toBe("");
    }
  });
});
