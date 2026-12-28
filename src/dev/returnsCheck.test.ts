// Opt-in: the Returns page's portfolio figures for every period, recomputed two ways on a COPY of the database, with the
// figures by account and the flows by kind, so a number on the page can be checked. Read-only.
//   DB_COPY=… [AS_OF=2026-12-21] [PERIOD=1Y] npx vitest run src/dev/returnsCheck.test.ts --silent=false
import { describe, it } from "vitest";
import { buildAnalytics, periodRange, PERIOD_KINDS, returnsReport, type PeriodKind } from "@/core/analytics";
import { createDb } from "@/core/db/drizzle";
import { sqliteExecutor } from "@/core/db/testing";
import { PORTFOLIO_ACCOUNT_TYPES } from "@/core/model/enums";
import { loadEngineInput } from "@/core/reconcile/load";
import * as repo from "@/core/repo";

const file = process.env.DB_COPY;
const days = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / 86_400_000;
/** XIRR by bisection on plain numbers: nothing shared with the app's own solver. */
function plainXirr(flows: { date: string; amount: number }[]): number | null {
  if (flows.length < 2) return null;
  const t0 = flows[0]!.date;
  const f = (r: number) => flows.reduce((s, c) => s + c.amount / Math.pow(1 + r, days(t0, c.date) / 365), 0);
  let lo = -0.99, hi = 10;
  if (f(lo) * f(hi) > 0) return null;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (f(lo) * f(mid) <= 0) hi = mid;
    else lo = mid;
  }
  return (lo + hi) / 2;
}

describe.skipIf(!file)("returns check", () => {
  it("prints", async () => {
    const exec = sqliteExecutor(file!);
    const db = createDb(exec);
    const input = await loadEngineInput(db);
    const a = buildAnalytics(input);
    const asOf = process.env.AS_OF ?? new Date().toISOString().slice(0, 10);
    const accounts = new Map((await repo.listAccounts(db)).map((x) => [x.id, x]));
    const name = (id: string) => `${accounts.get(id)?.institution} · ${accounts.get(id)?.name}`;
    const out: string[] = [];
    // net worth and portfolio today, by account
    let nw = 0, pf = 0;
    const by = new Map<string, number>();
    for (const v of a.valuedAt(asOf)) {
      if (v.assetClass === "projected" || !v.valueInr) continue;
      const n = v.valueInr.toNumber();
      nw += n;
      if (PORTFOLIO_ACCOUNT_TYPES.has(accounts.get(v.position.accountId)?.type ?? "bank")) pf += n;
      by.set(v.position.accountId, (by.get(v.position.accountId) ?? 0) + n);
    }
    out.push(`as of ${asOf}: net worth ${nw.toFixed(0)}, portfolio ${pf.toFixed(0)}, outside the portfolio ${(nw - pf).toFixed(0)}`);
    for (const [id, n] of [...by].sort((x, y) => y[1] - x[1])) out.push(`  ${PORTFOLIO_ACCOUNT_TYPES.has(accounts.get(id)?.type ?? "bank") ? "portfolio" : "outside  "} ${name(id)} (${accounts.get(id)?.type}) ${n.toFixed(0)}`);
    const kinds = (process.env.PERIOD ? [process.env.PERIOD] : PERIOD_KINDS) as PeriodKind[];
    for (const kind of kinds) {
      const range = periodRange(kind, asOf, a.earliest);
      const r = returnsReport(a, range.from, range.to);
      const p = r.portfolio;
      const start = p.startValueInr.toNumber(), end = p.endValueInr.toNumber();
      const flows = p.flows.flows.map((f) => ({ date: f.date, amount: f.amountInr.toNumber() }));
      const net = -flows.reduce((s, f) => s + f.amount, 0);
      const mine = plainXirr([{ date: range.from, amount: -start }, ...flows, { date: range.to, amount: end }].filter((f) => f.amount !== 0));
      out.push(`\n${kind} ${range.from} → ${range.to}: start ${start.toFixed(0)}, end ${end.toFixed(0)}, net contributions ${p.netContributionInr.toFixed(0)} (re-added ${net.toFixed(0)}), gain ${p.gainInr.toFixed(0)} (end − start − net = ${(end - start - net).toFixed(0)}), flows ${flows.length}`);
      out.push(`  XIRR app ${JSON.stringify(p.xirr).slice(0, 120)} | independent ${mine === null ? "none" : (mine * 100).toFixed(2) + "%"}`);
      out.push(`  TWR app ${JSON.stringify(p.twr, (k, v) => (k === "periods" || k === "subPeriods" && Array.isArray(v) ? undefined : v)).slice(0, 260)}`);
      if (!process.env.PERIOD && kind !== "1Y") continue;
      // every row the page lists, a bank's included: a bank holding a deposit is listed for that deposit alone, and the
      // rows together are the portfolio, so the sum must equal the portfolio's gain
      out.push("  by account: start → end, net contributions, gain");
      let sum = 0, banks = 0;
      for (const s of r.accounts) {
        if (s.scope.kind !== "account") continue;
        sum += s.gainInr.toNumber();
        if (s.scope.holdingsOnly) banks += s.gainInr.toNumber();
        out.push(`    ${name(s.scope.accountId)}${s.scope.holdingsOnly ? " (its deposits only)" : ""}: ${s.startValueInr.toFixed(0)} → ${s.endValueInr.toFixed(0)}, net ${s.netContributionInr.toFixed(0)}, gain ${s.gainInr.toFixed(0)}`);
      }
      out.push(`    sum of account gains ${sum.toFixed(0)} (investment accounts ${(sum - banks).toFixed(0)}, deposits held in banks ${banks.toFixed(0)}); portfolio − sum ${p.gainInr.toNumber() - sum >= 0 ? "" : "−"}${Math.abs(p.gainInr.toNumber() - sum).toFixed(0)}`);
      const byKind = new Map<string, { n: number; sum: number }>();
      for (const f of p.flows.flows) {
        const k = `${name(f.accountId)} ${f.type}`;
        const e = byKind.get(k) ?? { n: 0, sum: 0 };
        e.n++; e.sum += f.amountInr.toNumber();
        byKind.set(k, e);
      }
      out.push("  portfolio flows by account and type (negative = money put in):");
      for (const [k, e] of [...byKind].sort((x, y) => x[1].sum - y[1].sum)) out.push(`    ${k}: ${e.n} rows, ${e.sum.toFixed(0)}`);
      // income of portfolio holdings that was paid straight to an account outside the portfolio
      let paidOut = 0, paidN = 0;
      const held = new Set(a.txns.filter((t) => t.instrumentId && PORTFOLIO_ACCOUNT_TYPES.has(accounts.get(t.accountId)?.type ?? "bank")).map((t) => t.instrumentId!));
      for (const t of a.txns) {
        if (t.tradeDate <= range.from || t.tradeDate > range.to) continue;
        if (PORTFOLIO_ACCOUNT_TYPES.has(accounts.get(t.accountId)?.type ?? "bank")) continue;
        if (!t.instrumentId || !held.has(t.instrumentId)) continue;
        if (t.type === "DIVIDEND" || t.type === "INTEREST" || t.type === "COUPON") { paidOut += t.amount.minus(t.taxes).toNumber(); paidN++; }
      }
      out.push(`  income of investment-account holdings booked in accounts outside the portfolio in this period: ${paidN} rows, ${paidOut.toFixed(0)} (already in the holder's row above)`);
      if (p.flows.warnings.length) out.push(`  warnings: ${p.flows.warnings.slice(0, 5).join(" | ")}`);
    }
    console.log(out.join("\n"));
    exec.close();
  }, 600_000);
});
