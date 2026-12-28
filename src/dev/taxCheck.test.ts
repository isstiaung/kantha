// Opt-in: capital gains by the class the law uses on a COPY of the database, per financial year: gains by legal class and term,
// set-off, exemption used, losses carried, how many lines are not sure and how many lots need a 31 Jan 2018 value, and the
// reconciliation to realisedPnl. Read-only. Totals only: no instrument or account names; digit runs of 6+ are masked.
//   DB_COPY=… npx vitest run src/dev/taxCheck.test.ts --silent=false
//   SLAB and SURCHARGE give a marginal rate and surcharge to work the tax out at (percent: SLAB=20 SURCHARGE=15)
import { describe, it } from "vitest";
import { buildAnalytics } from "@/core/analytics";
import { createDb } from "@/core/db/drizzle";
import { sqliteExecutor } from "@/core/db/testing";
import { loadEngineInput } from "@/core/reconcile/load";
import { capitalGains, classify, type CarriedLoss } from "@/core/tax";

const file = process.env.DB_COPY;
const k = (x: { toNumber(): number }) => Math.round(x.toNumber()).toLocaleString("en-IN");
const k2 = (x: { toNumber(): number }) => x.toNumber().toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const fyName = (fy: number) => `FY ${fy}-${String((fy + 1) % 100).padStart(2, "0")}`;
const carried = (l: readonly CarriedLoss[]) => (l.length === 0 ? "none" : l.map((c) => `${fyName(c.fy)} short ${k(c.shortTerm)} long ${k(c.longTerm)}`).join("; "));
describe.skipIf(!file)("tax check", () => {
  it("prints", async () => {
    const exec = sqliteExecutor(file!);
    const input = await loadEngineInput(createDb(exec));
    const a = buildAnalytics(input);
    const t0 = Date.now();
    const r = capitalGains(a, { slabRate: process.env.SLAB ?? null, surchargeRate: process.env.SURCHARGE ?? null });
    const out = [`${r.lines.length} lines, ${r.notCapital.length} sales that are not capital gains, ${r.needs.length} needs, ${Date.now() - t0} ms`];

    // how the instruments were classed: by class and count, never by name
    const accountOf = new Map<string, string>();
    for (const t of input.transactions) if (t.instrumentId !== null && !accountOf.has(t.instrumentId)) accountOf.set(t.instrumentId, t.accountId);
    const typeOf = new Map(input.accounts.map((x) => [x.id, x.type]));
    const classes = new Map<string, number>();
    for (const i of input.instruments) {
      const c = classify(i, typeOf.get(accountOf.get(i.id) ?? "") ?? null);
      const label = c.capital ? `${c.taxClass}${c.listed ? " (listed)" : ""}${c.sure ? "" : ` NOT SURE: ${c.reason}`}` : `not a capital asset: ${c.instead}`;
      classes.set(label, (classes.get(label) ?? 0) + 1);
    }
    out.push("instruments by legal class:", ...[...classes].sort().map(([label, n]) => `  ${String(n).padStart(4)}  ${label}`));

    for (const y of r.years) {
      out.push("", `${fyName(y.fy)}: ${y.lines.length} lines`);
      for (const c of y.byClass) out.push(`  ${c.taxClass.padEnd(15)} ${c.term.padEnd(5)} ${String(c.lines).padStart(4)} lines  proceeds ${k(c.proceeds).padStart(14)}  cost ${k(c.cost).padStart(14)}  gain ${k(c.gain).padStart(12)}  for tax ${k(c.gainForTax).padStart(12)}`);
      for (const b of y.buckets) out.push(`  bucket ${b.key.padEnd(20)} gains ${k(b.gains).padStart(12)} losses ${k(b.losses).padStart(12)} set off ${k(b.setOffCurrent).padStart(10)} brought forward ${k(b.setOffCarried).padStart(10)} exemption ${k(b.exemption).padStart(9)} taxable ${k(b.taxable).padStart(12)} tax ${b.tax === null ? "(slab)" : k(b.tax)}`);
      if (y.setOff.length > 0) out.push(`  set-off: ${y.setOff.map((s) => `${s.from === "current" ? "this year's" : fyName(s.lossFy)} ${s.lossTerm} loss ${k(s.amount)} -> ${s.bucket}`).join("; ")}`);
      out.push(`  exemption used ${k(y.exemption.used)} of ${y.exemption.limit === null ? "none" : k(y.exemption.limit)}${y.exemption.sure ? "" : " (split not sure)"}; exempt gains ${k(y.exempt)}; fees in units ${y.unitFees.count} costing ${k(y.unitFees.costInr)}`);
      out.push(`  losses: carried in ${carried(y.losses.carriedIn)} | used ${carried(y.losses.used)} | lapsed ${carried(y.losses.lapsed)} | carried out ${carried(y.losses.carriedOut)}`);
      out.push(`  estimate: tax ${k(y.estimate.tax)} + surcharge ${k(y.estimate.surcharge)} + cess ${k(y.estimate.cess)} = ${k(y.estimate.total)}${y.estimate.complete ? "" : `, and ${k(y.estimate.slabTaxable)} at slab rates not taxed here`}`);
      const needs = new Map<string, number>();
      for (const n of y.needs) needs.set(n.kind, (needs.get(n.kind) ?? 0) + 1);
      out.push(`  not sure: ${y.unsureLines} lines ${JSON.stringify(y.lineReasons)}; year ${JSON.stringify(y.reasons)}; needs ${JSON.stringify(Object.fromEntries(needs))}`);
      const other = new Map<string, { n: number; sum: number }>();
      for (const l of y.notCapital) {
        const o = other.get(l.instead) ?? { n: 0, sum: 0 };
        other.set(l.instead, { n: o.n + 1, sum: o.sum + l.amount.toNumber() });
      }
      out.push(`  not capital gains: ${[...other].map(([what, o]) => `${what} ${o.n} sales ${Math.round(o.sum).toLocaleString("en-IN")}`).join("; ") || "none"}`);
      out.push(`  reconciliation: lines ${k2(y.reconciliation.lines)} + not capital ${k2(y.reconciliation.notCapital)} = ${k2(y.reconciliation.lines.plus(y.reconciliation.notCapital))}; realisedPnl ${k2(y.reconciliation.realised)}; difference ${y.reconciliation.difference.toFixed(4)}`);
    }
    const fmv = r.needs.filter((n) => n.kind === "fmv_2018" || n.kind === "fmv_2018_restructured");
    out.push("", `lots that need a 31 Jan 2018 value: ${fmv.length} over ${new Set(fmv.map((n) => n.instrumentKey)).size} instruments; unsure lines in all: ${r.lines.filter((l) => !l.sure).length} of ${r.lines.length}`);
    const unsureByClass = new Map<string, number>();
    for (const l of r.lines) for (const why of l.reasons) unsureByClass.set(`${l.taxClass}: ${why}`, (unsureByClass.get(`${l.taxClass}: ${why}`) ?? 0) + 1);
    out.push("unsure lines by class and reason:", ...[...unsureByClass].sort().map(([label, n]) => `  ${String(n).padStart(4)}  ${label}`));
    console.log(out.join("\n").replace(/\d{6,}/g, "######"));
    exec.close();
  }, 100_000);
});
