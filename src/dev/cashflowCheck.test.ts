// Opt-in: the Cash flow page's figures on a COPY of the database, and an independent check that saved + not counted is what the
// ledger's own cash moved by. Read-only. Payer names are not printed; digit runs of 6+ are masked.
//   DB_COPY=… npx vitest run src/dev/cashflowCheck.test.ts --silent=false
import { describe, it } from "vitest";
import { buildAnalytics } from "@/core/analytics";
import { cashFlow, cashFlowPeriods, cashFlowTotals, gainsOf } from "@/core/cashflow";
import { creditMarks, payerMarks } from "@/core/cashflow/marks";
import { allTransferLinks } from "@/core/credits";
import { createDb } from "@/core/db/drizzle";
import { sqliteExecutor } from "@/core/db/testing";
import { netWorthSeries } from "@/core/engine/networth";
import { D, ZERO } from "@/core/model/decimal";
import { addDays } from "@/core/model/dates";
import { loadEngineInput } from "@/core/reconcile/load";

const file = process.env.DB_COPY;
const k = (x: { toNumber(): number }) => Math.round(x.toNumber()).toLocaleString("en-IN").padStart(12);
describe.skipIf(!file)("cash flow check", () => {
  it("prints", async () => {
    const exec = sqliteExecutor(file!);
    const db = createDb(exec);
    const input = await loadEngineInput(db);
    const a = buildAnalytics(input);
    const asOf = process.env.AS_OF ?? new Date().toISOString().slice(0, 10);
    const t0 = Date.now();
    const cf = cashFlow({ accounts: input.accounts, transactions: input.transactions, links: await allTransferLinks(db), marks: await payerMarks(db), credits: await creditMarks(db), rate: (c, d) => a.ctx.fx.rate(c, "INR", d) });
    const out = [`${cf.entries.length} entries, ${cf.unconverted.length} unconverted, ${Date.now() - t0} ms`];
    const periods = cashFlowPeriods("fy", a.earliest!, asOf);
    const nw = new Map(netWorthSeries(input, [...periods.map((p) => addDays(p.from, -1)), asOf, ...periods.map((p) => p.to)]).map((p) => [p.date, p.totalInr]));
    out.push(["period".padEnd(11), ..."pay,interest,dividends,tax,otherIn,out,saved,invested,leftBank,notCounted,gains,netWorth".split(",").map((h) => h.padStart(12))].join(""));
    const line = (label: string, from: string, to: string) => {
      const t = cashFlowTotals(cf.entries, from, to);
      const pct = (x: typeof t.savingsRate) => (x === null ? "n/a" : `${x.times(100).toFixed(1)}%`);
      out.push(label.padEnd(11) + [t.pay, t.interest, t.dividends, t.tax, t.otherIn, t.out, t.saved, t.invested, t.leftInBank, t.notCounted, gainsOf(t, nw.get(addDays(from, -1)) ?? ZERO, nw.get(to) ?? ZERO), nw.get(to) ?? ZERO].map(k).join("") + `  saved ${pct(t.savingsRate)} invested ${pct(t.investedRate)}`);
    };
    for (const p of periods) line(p.label, p.from, p.to);
    line("ALL", periods[0]!.from, asOf);
    // left in bank + what never counted on the money side = what the banks hold in the end
    const money = new Set(input.accounts.filter((x) => x.type === "bank" || x.type === "credit_card").map((x) => x.id));
    const cash = a.valuedAt(asOf).filter((v) => money.has(v.position.accountId) && v.position.instrumentId === null).reduce((s, v) => s.plus(v.valueInr ?? ZERO), ZERO);
    const byId = new Map(input.transactions.map((t) => [t.id, t]));
    const nc = cf.entries.filter((e) => e.kind === "notCounted" && money.has(byId.get(e.txnId)!.accountId)).reduce((s, e) => s.plus(e.inr), ZERO);
    const all = cashFlowTotals(cf.entries, "0000-01-01", asOf);
    const difference = cash.minus(all.leftInBank).minus(nc);
    // A balance held in another currency is counted row by row at each day's rate and valued at today's: what the rate moved by
    // while it was held is a gain or a loss (Cash flow's Gains), not money that came or went. Taken out, the rest must be nothing.
    const sign: Record<string, number> = { pay: 1, interest: 1, dividends: 1, tax: -1, otherIn: 1, out: -1, invested: -1, notCounted: 1 };
    const foreign = new Set(input.accounts.filter((x) => money.has(x.id) && x.currency !== "INR").map((x) => x.id));
    const held = a.valuedAt(asOf).filter((v) => foreign.has(v.position.accountId) && v.position.instrumentId === null).reduce((s, v) => s.plus(v.valueInr ?? ZERO), ZERO);
    const counted = cf.entries.filter((e) => e.date <= asOf && foreign.has(byId.get(e.txnId)!.accountId)).reduce((s, e) => s.plus(e.inr.times(sign[e.kind]!)), ZERO);
    const rates = held.minus(counted);
    out.push(`banks hold ${k(cash)}; left in bank ${k(all.leftInBank)} + not counted there ${k(nc)}; difference ${difference.toFixed(2)}, of it exchange rates on ${foreign.size} account(s) held in another currency ${rates.toFixed(2)}, unexplained ${difference.minus(rates).toFixed(2)}`);
    out.push("payers counted, or with 50,000+ not counted (P<n>, why, rows, sum, months):");
    cf.payers.map((p) => ({ p, sum: p.txns.reduce((s, t) => s.plus(t.amount), D(0)) })).filter((x) => x.p.counts !== "other" || x.sum.gte(50_000)).sort((x, y) => y.sum.cmp(x.sum)).forEach(({ p, sum }, i) =>
      out.push(`  P${i + 1}${process.env.NAMES ? ` ${p.name.replace(/\d{6,}/g, "######")}` : ""} ${p.counts} ${p.why ?? "-"} ${p.txns.length} ${k(sum)} ${p.txns[0]!.tradeDate.slice(0, 7)}…${p.txns[p.txns.length - 1]!.tradeDate.slice(0, 7)} forms ${p.keys.length}`));
    console.log(out.join("\n"));
    exec.close();
  }, 100_000);
});
