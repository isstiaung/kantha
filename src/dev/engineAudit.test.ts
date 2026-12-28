// Opt-in, read-only: dump the engine's and analytics' numbers for a COPY of a real database as JSON, so an
// independent recomputation (Python) can be diffed against them. Writes nothing to the database.
//   DB_COPY=/path/copy.sqlite OUT=/path/out.json [AS_OF=YYYY-MM-DD] npx vitest run src/dev/engineAudit.test.ts --reporter=verbose
import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import * as XLSX from "xlsx";
import { extractText, getDocumentProxy } from "unpdf";
import { sqliteExecutor } from "@/core/db/testing";
import { createDb } from "@/core/db/drizzle";
import { buildPositionBook } from "@/core/engine/positions";
import { buy, mkAccount, mkInstrument, mkTxn, sell } from "@/core/engine/testutil";
import { netWorthAt, netWorthSeries, earliestDate } from "@/core/engine/networth";
import { allocation, buildAnalytics, periodRange, realisedPnl, returnsReport, scopeReturns, xirr, twr } from "@/core/analytics";
import { buildSnapshot, snapshotToXlsx, snapshotToPdf } from "@/core/export";
import { holdingsSheetRows, assetClassSheetRows, accountsSheetRows } from "@/core/export/holdingsXlsx";
import { loadEngineInput } from "@/core/reconcile/load";
import { eachMonthEnd, today } from "@/core/model/dates";
import type { Dec } from "@/core/model/decimal";
import type { TargetDimension } from "@/core/model/enums";
import * as repo from "@/core/repo";

const file = process.env.DB_COPY;
const out = process.env.OUT;
const s = (d: Dec | null | undefined): string | null => (d === null || d === undefined ? null : d.toFixed());

describe.skipIf(!file || !out)("engine audit dump on a db copy", () => {
  it("dumps positions, realised, valuation, series, returns, allocation and export totals", async () => {
    const exec = sqliteExecutor(file!);
    const db = createDb(exec);
    const asOf = process.env.AS_OF ?? today();
    const input = await loadEngineInput(db);
    const dump: Record<string, unknown> = { asOf, staleDays: input.staleDays ?? null };

    // 1. positions (all transactions)
    const book = buildPositionBook(input.transactions);
    dump.positions = book.positions().map((p) => ({
      key: p.key,
      accountId: p.accountId,
      instrumentId: p.instrumentId,
      currency: p.currency,
      quantity: s(p.quantity),
      costNative: s(p.costNative),
      costInr: s(p.costInr),
      realizedNative: s(p.realizedNative),
      lots: p.lots.map((l) => ({ txnId: l.txnId, date: l.date, quantity: s(l.quantity), costNative: s(l.costNative), costInr: s(l.costInr) })),
    }));
    dump.positionWarnings = book.warnings;

    // 2. realised
    const a = buildAnalytics(input);
    const realised = realisedPnl(a);
    dump.realised = {
      totalInr: s(realised.totalInr),
      warnings: realised.warnings,
      byFy: realised.byFy.map((f) => ({ fy: f.fy, shortTermInr: s(f.shortTermInr), longTermInr: s(f.longTermInr), totalInr: s(f.totalInr), unconverted: f.unconverted, sales: f.sales.length })),
      sales: realised.sales.map((x) => ({
        txnId: x.txnId,
        date: x.date,
        fy: x.fy,
        accountId: x.accountId,
        instrumentId: x.instrumentId,
        assetClass: x.assetClass,
        quantity: s(x.quantity),
        proceedsNative: s(x.proceedsNative),
        costNative: s(x.costNative),
        gainNative: s(x.gainNative),
        gainInr: s(x.gainInr),
        shortTermInr: s(x.shortTermInr),
        longTermInr: s(x.longTermInr),
        oversold: x.oversold,
        lots: x.lots.map((l) => ({ acquiredTxnId: l.acquiredTxnId, acquiredDate: l.acquiredDate, quantity: s(l.quantity), costNative: s(l.costNative), holdingDays: l.holdingDays, longTerm: l.longTerm })),
      })),
    };

    // 3. valuation at asOf
    const now = netWorthAt(input, asOf);
    const pointOf = (p: typeof now.point) => ({
      date: p.date,
      totalInr: s(p.totalInr),
      portfolioInr: s(p.portfolioInr),
      liabilitiesInr: s(p.liabilitiesInr),
      unpricedCount: p.unpricedCount,
      byAssetClass: Object.fromEntries(Object.entries(p.byAssetClass).map(([k, v]) => [k, s(v)])),
      bySubClass: Object.fromEntries(Object.entries(p.bySubClass).map(([k, v]) => [k, s(v)])),
      byAccount: Object.fromEntries(Object.entries(p.byAccount).map(([k, v]) => [k, s(v)])),
      byCurrency: Object.fromEntries(Object.entries(p.byCurrency).map(([k, v]) => [k, s(v)])),
      byGeography: Object.fromEntries(Object.entries(p.byGeography).map(([k, v]) => [k, s(v)])),
      byLiquidity: Object.fromEntries(Object.entries(p.byLiquidity).map(([k, v]) => [k, s(v)])),
    });
    dump.now = {
      point: pointOf(now.point),
      warnings: now.warnings,
      valued: now.valued.map((v) => ({
        key: v.position.key,
        accountId: v.position.accountId,
        instrumentId: v.position.instrumentId,
        quantity: s(v.position.quantity),
        costNative: s(v.position.costNative),
        costInr: s(v.position.costInr),
        valueNative: s(v.valueNative),
        valueInr: s(v.valueInr),
        priceNative: s(v.priceNative),
        priceDate: v.priceDate,
        currency: v.currency,
        stale: v.stale,
        unpriced: v.unpriced,
        atCost: v.atCost,
        assetClass: v.assetClass,
        subClass: v.subClass,
        geography: v.geography,
        liquidity: v.liquidity,
        accountType: v.accountType,
        isPortfolio: v.isPortfolio,
        accountLevel: v.accountLevel,
      })),
    };

    // 4. net-worth series: dashboard "ALL" = month-ends from the first transaction to asOf
    const first = earliestDate(input.transactions)!;
    const dates = eachMonthEnd(first, asOf);
    dump.series = netWorthSeries(input, dates).map(pointOf);

    // 5. returns over ALL
    const range = periodRange("ALL", asOf, a.earliest);
    const report = returnsReport(a, range.from, range.to);
    const scopeOut = (r: typeof report.portfolio) => ({
      key: r.key,
      startValueInr: s(r.startValueInr),
      endValueInr: s(r.endValueInr),
      startUnpriced: r.flows.startUnpriced,
      endUnpriced: r.flows.endUnpriced,
      netContributionInr: s(r.netContributionInr),
      gainInr: s(r.gainInr),
      xirr: r.xirr.rate === null ? { rate: null, reason: r.xirr.reason } : { rate: s(r.xirr.rate), iterations: r.xirr.iterations },
      twr: { cumulative: s(r.twr.cumulative), annualised: s(r.twr.annualised), days: r.twr.days, subPeriods: r.twr.subPeriods, skipped: r.twr.skipped, reason: r.twr.reason },
      unconverted: r.flows.unconverted.map((u) => ({ txnId: u.txnId, date: u.date, currency: u.currency, amountNative: s(u.amountNative) })),
      warnings: r.flows.warnings,
      flows: r.flows.flows.map((f) => ({ date: f.date, txnId: f.txnId, type: f.type, accountId: f.accountId, instrumentId: f.instrumentId, amountNative: s(f.amountNative), currency: f.currency, amountInr: s(f.amountInr), fxRate: s(f.fxRate) })),
      seriesPoints: r.series.length,
      series: r.series.map((p) => ({ date: p.date, value: s(p.value) })),
    });
    dump.returns = {
      range,
      portfolio: scopeOut(report.portfolio),
      accounts: report.accounts.map(scopeOut),
      instruments: report.instruments.map(scopeOut),
    };

    // 6. allocation
    const targets = await repo.listTargets(db);
    const valuedNow = a.valuedAt(asOf);
    const alloc: Record<string, unknown> = {};
    for (const dim of ["asset_class", "geography", "currency"] as TargetDimension[]) {
      for (const universe of ["portfolio", "networth"] as const) {
        const r = allocation(valuedNow, targets, dim, { universe });
        alloc[`${dim}|${universe}`] = {
          totalInr: s(r.totalInr),
          unpricedCount: r.unpricedCount,
          targetTotalPct: s(r.targetTotalPct),
          rows: r.rows.map((x) => ({ key: x.key, actualPct: s(x.actualPct), valueInr: s(x.valueInr), targetPct: s(x.targetPct), gapInr: s(x.gapInr) })),
        };
      }
    }
    dump.allocation = alloc;

    // 7. exports
    const snap = await buildSnapshot(db, asOf);
    const xlsx = snapshotToXlsx(snap);
    const wb = XLSX.read(xlsx, { type: "array" });
    const sheetRows = (name: string) => XLSX.utils.sheet_to_json<(string | number | null)[]>(wb.Sheets[name]!, { header: 1, raw: true });
    const pdf = await snapshotToPdf(snap, new Date("2026-10-29T00:00:00Z"));
    let pdfText = "";
    try {
      const doc = await getDocumentProxy(new Uint8Array(pdf));
      const t = await extractText(doc, { mergePages: true });
      pdfText = Array.isArray(t.text) ? t.text.join("\n") : t.text;
    } catch (e) {
      pdfText = `extract failed: ${String(e)}`;
    }
    dump.exports = {
      snapshot: {
        asOf: snap.asOf,
        point: pointOf(snap.point),
        holdingsTotalInr: s(snap.holdingsTotalInr),
        holdings: snap.holdings.map((h) => ({ accountId: h.accountId, instrumentId: h.instrumentId, quantity: s(h.quantity), priceNative: s(h.priceNative), avgCostInr: s(h.avgCostInr), costInr: s(h.costInr), valueInr: s(h.valueInr), unrealisedInr: s(h.unrealisedInr), weightPct: s(h.weightPct), priceDate: h.valued.priceDate, stale: h.valued.stale, atCost: h.valued.atCost })),
        accounts: snap.accounts.map((r) => ({ accountId: r.account.id, type: r.account.type, balances: r.balances.map((b) => ({ currency: b.currency, native: s(b.native), valueInr: s(b.valueInr), kind: b.kind })), totalInr: s(r.totalInr) })),
        warnings: snap.warnings,
      },
      xlsx: {
        holdings: sheetRows("Holdings"),
        byAssetClass: sheetRows("By asset class"),
        accounts: sheetRows("Accounts"),
      },
      sheetRowsDirect: { holdingsTail: holdingsSheetRows(snap).slice(-2), assetClass: assetClassSheetRows(snap), accountsHead: accountsSheetRows(snap).slice(0, 12) },
      pdfText,
    };

    // 8. a couple of direct solver probes so the Python side can check the solver itself
    dump.solverProbe = {
      xirr: (() => {
        const r = xirr([
          { date: "2020-01-01", amount: input.transactions[0]!.amount.neg().plus(-1000) },
          { date: "2021-01-01", amount: input.transactions[0]!.amount.plus(1100) },
        ]);
        return r.rate === null ? null : s(r.rate);
      })(),
    };
    void scopeReturns;
    void twr;

    // 9. synthetic corporate-action scenarios (no DB): how BONUS, SPLIT and a reverse SPLIT reach cost basis and realised P&L
    const acc = mkAccount({ id: "synAcc", type: "broker" });
    const inst = mkInstrument({ id: "synInst", kind: "etf", assetClass: "equity" });
    const scenario = (name: string, txns: ReturnType<typeof mkTxn>[]) => {
      const b = buildPositionBook(txns);
      const pos = b.positions().find((p) => p.instrumentId === inst.id)!;
      const an = buildAnalytics({ transactions: txns, instruments: [inst], accounts: [acc], prices: [], fxRates: [], valuations: [] });
      const rp = realisedPnl(an, { portfolioOnly: false });
      return {
        name,
        quantity: s(pos.quantity),
        costNative: s(pos.costNative),
        realizedNative: s(pos.realizedNative),
        lots: pos.lots.map((l) => ({ date: l.date, quantity: s(l.quantity), costNative: s(l.costNative) })),
        warnings: b.warnings,
        sales: rp.sales.map((x) => ({ date: x.date, quantity: s(x.quantity), proceeds: s(x.proceedsNative), cost: s(x.costNative), gain: s(x.gainNative), lt: s(x.longTermInr), st: s(x.shortTermInr), lots: x.lots.map((l) => ({ acquiredDate: l.acquiredDate, quantity: s(l.quantity), cost: s(l.costNative), longTerm: l.longTerm })) })),
      };
    };
    const A = acc.id;
    const I = inst.id;
    dump.synthetic = [
      scenario("split 1:10 then partial sale", [
        buy(A, I, "2021-05-11", 2, 800),
        mkTxn({ accountId: A, instrumentId: I, type: "SPLIT", tradeDate: "2022-01-14", quantity: 18, amount: 0 }),
        sell(A, I, "2022-06-09", 7, 90),
      ]),
      scenario("bonus 1:1 then sale across original and bonus lots", [
        buy(A, I, "2020-02-04", 32, 640),
        mkTxn({ accountId: A, instrumentId: I, type: "BONUS", tradeDate: "2023-11-17", quantity: 32, amount: 0 }),
        sell(A, I, "2024-03-05", 37, 700),
      ]),
      scenario("reverse split 10:1 then partial sale", [
        buy(A, I, "2020-01-01", 100, 10),
        mkTxn({ accountId: A, instrumentId: I, type: "SPLIT", tradeDate: "2021-01-01", quantity: -90, amount: 0 }),
        sell(A, I, "2021-06-01", 5, 120),
      ]),
      scenario("split with two lots then sale of more than the first lot", [
        buy(A, I, "2021-05-11", 2, 800),
        buy(A, I, "2021-08-16", 3, 900),
        mkTxn({ accountId: A, instrumentId: I, type: "SPLIT", tradeDate: "2022-01-14", quantity: 45, amount: 0 }),
        sell(A, I, "2022-06-09", 26, 90),
      ]),
    ];

    writeFileSync(out!, JSON.stringify(dump));
    console.log(`wrote ${out} (asOf ${asOf}, ${input.transactions.length} txns, ${input.prices.length} prices)`);
    exec.close();
    expect(true).toBe(true);
  });
});
