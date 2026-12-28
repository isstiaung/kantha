// "On record and as filed" rendered to static markup: with no document, with the synthetic documents of every kind read by the
// real readers, with a return alone, and every row opened. Nothing throws, and nothing shown is a raw code or a catalog key.
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it, vi } from "vitest";
import { buildAnalytics } from "@/core/analytics/context";
import { buy, mkAccount, mkInstrument, sell } from "@/core/engine/testutil";
import { capitalGains, DEFAULT_TAX_SETTINGS, gainsOptions, investmentIncome } from "@/core/tax";
import { COMPARE_REASONS, compareYear, comparedYears } from "@/core/taxdocs/compare";
import { taxDocReaderFor } from "@/core/taxdocs/registry";
import type { StoredTaxDoc } from "@/core/taxdocs/store";
import { compareReasonText, OnRecordSection, OnRecordTable } from "./OnRecordSection";
import type { TaxData } from "./useTax";
import { YearPanel } from "./YearPanel";

vi.mock("@/app/DbProvider", () => ({ useDb: () => ({ db: {} }) }));

const DIR = join(process.cwd(), "fixtures/tax");
const render = (el: ReactElement) => renderToStaticMarkup(createElement(QueryClientProvider, { client: new QueryClient() }, el));
const words = (html: string) => html.replace(/<[^>]+>/g, " ");
/** A catalog key or a code (words joined by underscores) left in what is shown. Codes a document prints (SFT-016) are not ours. */
const leaks = (html: string) => [...new Set(words(html).match(/\b(?:tax|terms|app|settings)\.[a-z]\w*(?:\.\w+)+|\b[a-z]+(?:_[a-z0-9]+)+\b/g) ?? [])];
const names = { instrument: () => "A holding", account: () => "An account" };

/** Every synthetic document under fixtures/tax that its reader reads whole, as the store would give it back. */
async function fixtureDocs(): Promise<StoredTaxDoc[]> {
  const out: StoredTaxDoc[] = [];
  for (const [i, name] of readdirSync(DIR).filter((n) => /\.(pdf|json|xml)$/.test(n) && !/misread/.test(n)).sort().entries()) {
    const input = { filename: name, bytes: new Uint8Array(readFileSync(join(DIR, name))) };
    const reader = await taxDocReaderFor(input);
    if (!reader) throw new Error(`no reader for ${name}`);
    out.push({ ...(await reader.read(input)), id: `doc${i}`, batchId: `batch${i}`, source: reader.id, filename: name, sha256: `sha${i}`, importedAt: `2026-12-28T00:00:${String(i).padStart(2, "0")}.000Z` });
  }
  return out;
}

function taxData(docs: StoredTaxDoc[], today = "2026-12-25"): TaxData {
  const broker = mkAccount({ id: "broker", type: "broker" });
  const instruments = [mkInstrument({ id: "ALPHA", kind: "equity", exchange: "NSE", isin: "INE000A01011", name: "Alpha Sample Limited" })];
  const analytics = buildAnalytics({ transactions: [buy("broker", "ALPHA", "2023-01-10", 10, 100), sell("broker", "ALPHA", "2025-06-10", 10, 150)], instruments, accounts: [broker], prices: [], fxRates: [], valuations: [] });
  const options = gainsOptions(DEFAULT_TAX_SETTINGS);
  const report = capitalGains(analytics, options);
  return { analytics, settings: DEFAULT_TAX_SETTINGS, fmv: { values: {}, sources: {}, owner: {}, notFound: {}, fetchedAt: null }, options, report, links: [], income: investmentIncome(analytics, report, { links: [] }), docs, today };
}

describe("On record and as filed", () => {
  it("with no document, says what to save and which button reads it", () => {
    const tax = taxData([]);
    const html = words(render(createElement(OnRecordSection, { tax, fy: 2025, year: tax.report.years.find((y) => y.fy === 2025) ?? null, income: null, names })));
    expect(html).toContain("No tax documents on record for FY 2025-26");
    expect(html).toContain("Import Documents/statements");
    expect(leaks(html)).toEqual([]);
  });

  it("every year the synthetic documents are about, every row opened, in words", async () => {
    const docs = await fixtureDocs();
    expect(new Set(docs.map((d) => d.kind)).size).toBe(4);
    const tax = taxData(docs);
    const years = comparedYears({ income: tax.income.years, years: tax.report.years, docs });
    expect(years.length).toBeGreaterThan(3);
    let rows = 0;
    for (const fy of years) {
      const year = tax.report.years.find((y) => y.fy === fy) ?? null;
      const income = tax.income.years.find((y) => y.fy === fy) ?? null;
      const html = render(createElement(OnRecordSection, { tax, fy, year, income, names, openAll: true }));
      expect(leaks(html), `FY ${fy}`).toEqual([]);
      expect(words(html), `FY ${fy}`).not.toMatch(/\{[a-zA-Z]+\}|undefined|NaN|\[object/);
      const cmp = compareYear(fy, { income, year, docs, taxPaid: tax.income.taxPaid });
      rows += cmp.rows.length;
      if (cmp.any) expect(html).toContain("On record for");
      // closed, the table has one line a row and one a group
      const closed = render(createElement(OnRecordTable, { cmp, names }));
      expect((closed.match(/<tr/g) ?? []).length).toBe(1 + cmp.rows.length + new Set(cmp.rows.map((r) => r.group)).size);
    }
    expect(rows).toBeGreaterThan(30);
  });

  it("a year with only documents is offered by the year picker", async () => {
    const docs = (await fixtureDocs()).filter((d) => d.kind === "itr");
    const oldest = Math.min(...docs.map((d) => d.fy));
    const html = render(createElement(YearPanel, { tax: taxData(docs), go: () => undefined }));
    expect(html).toContain(`value="${oldest}"`);
    expect(leaks(html)).toEqual([]);
  });

  it("has words for every reason, with and without the figures a note can carry", () => {
    for (const code of COMPARE_REASONS) {
      for (const text of [compareReasonText({ code }), compareReasonText({ code, count: 1 }), compareReasonText({ code, count: 3, days: 2 })]) {
        expect(text, code).not.toContain(code);
        expect(text, code).not.toMatch(/\{[a-zA-Z]+\}/);
      }
    }
  });
});
