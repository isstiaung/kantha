// Opt-in: "Bought in the period" figures on a COPY of the database, for 1Y and 2Y (or PERIODS=1Y,3Y), with the largest
// holdings and an independent XIRR. Read-only. Digit runs of 6+ in labels and notes are masked; no account holder names are printed.
//   DB_COPY=… [AS_OF=2026-12-21] [PERIODS=1Y,2Y] npx vitest run src/dev/cohortCheck.test.ts --silent=false
import { describe, it } from "vitest";
import { addYears, buildAnalytics, cohortReport } from "@/core/analytics";
import { createDb } from "@/core/db/drizzle";
import { sqliteExecutor } from "@/core/db/testing";
import { addDays } from "@/core/model/dates";
import { loadEngineInput } from "@/core/reconcile/load";

const file = process.env.DB_COPY;
const mask = (s: string) => s.replace(/\d{6,}/g, "######");
const days = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / 86_400_000;
function plainXirr(flows: { date: string; amount: number }[]): number | null {
  const sorted = [...flows].sort((x, y) => (x.date < y.date ? -1 : 1));
  if (sorted.length < 2) return null;
  const t0 = sorted[0]!.date;
  const f = (r: number) => sorted.reduce((s, c) => s + c.amount / Math.pow(1 + r, days(t0, c.date) / 365), 0);
  let lo = -0.99, hi = 10;
  if (f(lo) * f(hi) > 0) return null;
  for (let i = 0; i < 300; i++) {
    const mid = (lo + hi) / 2;
    if (f(lo) * f(mid) <= 0) hi = mid;
    else lo = mid;
  }
  return (lo + hi) / 2;
}
const pct = (x: number | null) => (x === null ? "n/a" : `${(x * 100).toFixed(2)}%`);

describe.skipIf(!file)("cohort check", () => {
  it("prints", async () => {
    const exec = sqliteExecutor(file!);
    const db = createDb(exec);
    const input = await loadEngineInput(db);
    const a = buildAnalytics(input);
    const asOf = process.env.AS_OF ?? new Date().toISOString().slice(0, 10);
    const inst = new Map(input.instruments.map((i) => [i.id, i]));
    const acct = new Map(input.accounts.map((x) => [x.id, x]));
    const out: string[] = [];
    for (const p of (process.env.PERIODS ?? "1Y,2Y").split(",")) {
      const years = Number(p.replace("Y", ""));
      const first = addDays(addYears(asOf, -years), 1);
      const t0 = Date.now();
      const r = cohortReport(a, first, asOf, asOf);
      const ms = Date.now() - t0;
      const c = r.total;
      out.push(`\n${p}: bought ${first} → ${asOf}, measured to ${asOf} (${ms} ms)`);
      out.push(`  purchases ${c.purchases}; invested ${c.investedInr.toFixed(0)}; received ${c.receivedInr.toFixed(0)}; value now ${c.valueInr.toFixed(0)}; value+received ${c.valueInr.plus(c.receivedInr).toFixed(0)}; gain ${c.gainInr.toFixed(0)}`);
      out.push(`  XIRR app ${c.xirr.rate === null ? c.xirr.reason : pct(c.xirr.rate.toNumber())} | independent ${pct(plainXirr(c.flows.map((f) => ({ date: f.date, amount: f.amount.toNumber() }))))}`);
      out.push(`  as-of value at cost ${r.notPriced.atCost} (${r.notPriced.atCostInr.toFixed(0)}), old price/rate ${r.notPriced.oldPrice} (${r.notPriced.oldPriceInr.toFixed(0)}), unpriced ${r.unpriced}, unconverted flows ${r.unconverted}, not separable ${r.notSeparable}`);
      const rowsSum = r.instruments.reduce((s, x) => s + x.gainInr.toNumber(), 0);
      out.push(`  sum of holding gains ${rowsSum.toFixed(0)} (total − sum ${(c.gainInr.toNumber() - rowsSum).toFixed(2)})`);
      out.push("  top holdings by invested: kind/class [symbol] invested → value + received, gain, XIRR");
      for (const h of [...r.instruments].sort((x, y) => y.investedInr.cmp(x.investedInr)).slice(0, 12)) {
        const i = inst.get(h.instrumentId!);
        out.push((`    ${i?.kind}/${i?.assetClass} [${mask(i?.symbol ?? "-")}] ${h.purchases} buys: ${h.investedInr.toFixed(0)} → ${h.valueInr.toFixed(0)} + ${h.receivedInr.toFixed(0)}, gain ${h.gainInr.toFixed(0)}, ${h.xirr.rate === null ? "n/a" : pct(h.xirr.rate.toNumber())}`));
      }
      out.push("  by account:");
      for (const h of [...r.accounts].sort((x, y) => y.investedInr.cmp(x.investedInr))) {
        const x = acct.get(h.accountId!);
        out.push((`    ${x?.type} ${mask(x?.institution ?? "")}: ${h.investedInr.toFixed(0)} → ${h.valueInr.toFixed(0)} + ${h.receivedInr.toFixed(0)}, gain ${h.gainInr.toFixed(0)}, ${h.xirr.rate === null ? "n/a" : pct(h.xirr.rate.toNumber())}`));
      }
      if (r.warnings.length) out.push(mask(`  warnings (${r.warnings.length}): ${r.warnings.slice(0, 6).join(" | ")}`));
    }
    console.log(out.join("\n"));
    exec.close();
  }, 600_000);
});
