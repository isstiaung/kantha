// The Settings tab rendered to static markup with a filed return on record: what the return proposes stands beside the field
// it is for, with its button only when it differs from what is set, and nothing shown is a raw code or a catalog key.
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { buildAnalytics } from "@/core/analytics/context";
import { D } from "@/core/model/decimal";
import { capitalGains, DEFAULT_TAX_SETTINGS, gainsOptions, investmentIncome, type TaxSettings } from "@/core/tax";
import type { StoredTaxDoc } from "@/core/taxdocs/store";
import { SUGGEST_CODES } from "@/core/taxdocs/suggest";
import type { TaxDocEntry, TaxTopic } from "@/core/taxdocs/types";
import { Proposal, SettingsPanel } from "./SettingsPanel";
import type { TaxData } from "./useTax";

vi.mock("@/app/DbProvider", () => ({ useDb: () => ({ db: {} }) }));

const entry = (code: string, amount: number, topic: TaxTopic): TaxDocEntry => ({ topic, code, label: code, amount: D(amount), basis: "filed", level: "total" });

/** A filed return on record as the store gives it: slab-rate income, total income, and a nil figure of losses carried. */
function storedReturn(fy: number, regime: "new" | "old" | undefined, slab: number, total: number, more: TaxDocEntry[] = []): StoredTaxDoc {
  return {
    id: `doc-${fy}`,
    batchId: `batch-${fy}`,
    source: "itr_json",
    filename: `return-${fy}.json`,
    sha256: `sha-${fy}`,
    importedAt: "2026-12-20T10:00:00.000Z",
    kind: "itr",
    fy,
    asOf: `${fy + 1}-07-20`,
    form: "ITR-3",
    filing: "original",
    ...(regime ? { regime } : {}),
    entries: [entry(SUGGEST_CODES.slabIncome, slab, "income.slab"), entry(SUGGEST_CODES.totalIncome, total, "income.total"), entry(SUGGEST_CODES.lossesCarried, 0, "losses.carried"), ...more],
    warnings: [],
  };
}

function taxData(settings: TaxSettings, docs: StoredTaxDoc[], today = "2026-12-25"): TaxData {
  const analytics = buildAnalytics({ transactions: [], instruments: [], accounts: [], prices: [], fxRates: [], valuations: [] });
  const options = gainsOptions(settings);
  const report = capitalGains(analytics, options);
  return { analytics, settings, fmv: { values: {}, sources: {}, owner: {}, notFound: {}, fetchedAt: null }, options, report, links: [], income: investmentIncome(analytics, report, { links: [] }), docs, today };
}

const go = () => undefined;
const render = (el: ReactElement) => renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, el));
const words = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'");
/** A catalog key or a code (words joined by underscores) left in what is shown. */
const leaks = (html: string) => [...new Set(words(html).match(/\b(?:tax|terms|app|settings)\.[a-z]\w*(?:\.\w+)+|\b[a-z]+(?:_[a-z0-9]+)+\b/g) ?? [])];
const buttons = (html: string) => [...html.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);
const panel = (settings: TaxSettings, docs: StoredTaxDoc[], today?: string) => render(createElement(SettingsPanel, { tax: taxData(settings, docs, today), go }));

describe("the Settings tab with a filed return on record", () => {
  // FY 2024-25 is an earlier return that does not count; FY 2025-26: ₹26 lakh at slab rates of ₹70 lakh in all, with a surcharge
  const DOCS = [storedReturn(2024, "old", 900000, 900000), storedReturn(2025, "new", 2600000, 7000000, [entry(SUGGEST_CODES.surcharge, 150000, "tax.surcharge")])];

  it("proposes the slab rate, the surcharge and the losses from the latest return, each with its working and its button", () => {
    const html = panel(DEFAULT_TAX_SETTINGS, DOCS);
    expect(leaks(html)).toEqual([]);
    const text = words(html);
    expect(text).toContain("From your FY 2025-26 return, filed under the new regime.");
    expect(text).toContain("Its income taxed at slab rates, ₹26,00,000, falls in the 30% band: over ₹24 lakh.");
    expect(text).toContain("your income this year may differ, and a Budget can change the bands.");
    expect(text).toContain("Its total income, ₹70,00,000, is over ₹50 lakh and not over ₹1 crore, where the surcharge is 10%.");
    expect(text).toContain("Your FY 2025-26 return carries no capital loss forward into FY 2026-27.");
    expect(buttons(html)).toEqual(expect.arrayContaining(["Use 30%", "Use 10%", "Enter as filed"]));
    // nothing is set by showing it: the fields still say so
    expect(text).toContain("Not set: gains taxed at the slab rate show an amount and no tax.");
    expect(text).toContain("None: no surcharge is added to any estimate.");
    expect(text).not.toContain("FY 2024-25 return");
  });

  it("offers a rate you typed back only as a proposal: the field keeps yours, the button names the return's", () => {
    const html = panel({ ...DEFAULT_TAX_SETTINGS, slabRate: D(20), surchargeRate: D(10) }, DOCS);
    expect(words(html)).toContain("Now 20%.");
    expect(html).toContain('value="20"');
    expect(buttons(html)).toContain("Use 30%");
    // the surcharge set is the return's: one line, no button
    expect(words(html)).toContain("The surcharge set matches your FY 2025-26 return.");
    expect(buttons(html)).not.toContain("Use 10%");
  });

  it("shows one quiet line and no button for what matches already", () => {
    const html = panel({ ...DEFAULT_TAX_SETTINGS, slabRate: D(30), surchargeRate: D(10), openingLosses: { 2026: [] } }, DOCS);
    expect(leaks(html)).toEqual([]);
    const text = words(html);
    expect(text).toContain("The slab rate set matches your FY 2025-26 return, where income taxed at slab rates falls in the 30% band.");
    expect(text).toContain("What is entered for FY 2026-27 matches your FY 2025-26 return.");
    expect(buttons(html).filter((b) => /^Use |^Enter as filed/.test(b ?? ""))).toEqual([]);
  });

  it("says why in words when there is nothing to propose", () => {
    const none = panel(DEFAULT_TAX_SETTINGS, []);
    expect(leaks(none)).toEqual([]);
    expect(words(none)).toContain("No filed return is on record, so there is nothing to propose a rate from.");
    expect(buttons(none).filter((b) => /^Use /.test(b ?? ""))).toEqual([]);
    // an old-regime return whose income is where the rate depends on age; total income over the range one rate covers
    const html = panel(DEFAULT_TAX_SETTINGS, [storedReturn(2022, "old", 420000, 30000000, [entry(SUGGEST_CODES.surcharge, 5, "tax.surcharge")])]);
    expect(leaks(html)).toEqual([]);
    expect(words(html)).toContain("The app does not keep your age, so no slab rate is proposed.");
    expect(words(html)).toContain("depends on how much of it is capital gains and dividends, so no surcharge is proposed.");
    expect(buttons(html).filter((b) => /^Use /.test(b ?? ""))).toEqual([]);
  });

  it("the button hands on the proposal's own change, and nothing renders for no proposal", () => {
    const view = { lines: ["A line."], action: { label: "Use 30%", change: { what: "slabRate" as const, percent: "30" } } };
    expect(buttons(render(createElement(Proposal, { view, busy: false, onUse: go })))).toEqual(["Use 30%"]);
    expect(render(createElement(Proposal, { view, busy: true, onUse: go }))).toContain("disabled");
    expect(render(createElement(Proposal, { view: null, busy: false, onUse: go }))).toBe("");
  });
});
