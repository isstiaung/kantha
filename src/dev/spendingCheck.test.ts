// Opt-in: the Spending page's figures on a COPY of the database, and the check that they add up to Cash flow's Spending.
// Read-only. Digit runs of 6+ are masked; names of people are not printed unless NAMES is set.
//   DB_COPY=… [FROM=2026-04-01] [CAT=other] npx vitest run src/dev/spendingCheck.test.ts --silent=false
import { describe, expect, it } from "vitest";
import { buildAnalytics } from "@/core/analytics";
import { cashFlow, cashFlowTotals } from "@/core/cashflow";
import { creditMarks, payerMarks } from "@/core/cashflow/marks";
import { allTransferLinks } from "@/core/credits";
import { createDb } from "@/core/db/drizzle";
import { sqliteExecutor } from "@/core/db/testing";
import { loadEngineInput } from "@/core/reconcile/load";
import { biggest, byCategory, byMonth, byParty, CATEGORY_LABEL, spending, spendTotal, type SpendCategory } from "@/core/spending";
import { merchantMarks } from "@/core/spending/marks";

const file = process.env.DB_COPY;
const k = (x: { toNumber(): number }) => Math.round(x.toNumber()).toLocaleString("en-IN").padStart(12);
const mask = (s: string) => s.replace(/\d{6,}/g, "######");
describe.skipIf(!file)("spending check", () => {
  it("prints", async () => {
    const exec = sqliteExecutor(file!);
    const db = createDb(exec);
    const input = await loadEngineInput(db);
    const a = buildAnalytics(input);
    const asOf = process.env.AS_OF ?? new Date().toISOString().slice(0, 10);
    const from = process.env.FROM ?? "0000-01-01";
    const links = await allTransferLinks(db);
    const cf = cashFlow({ accounts: input.accounts, transactions: input.transactions, links, marks: await payerMarks(db), credits: await creditMarks(db), rate: (c, d) => a.ctx.fx.rate(c, "INR", d) });
    const t0 = Date.now();
    const s = spending({ accounts: input.accounts, transactions: input.transactions, links, entries: cf.entries, marks: await merchantMarks(db) });
    const out = [`${s.items.length} items, ${s.parties.size} parties, ${Date.now() - t0} ms`];
    const total = spendTotal(s.items, from, asOf);
    expect(total.toFixed(2)).toBe(cashFlowTotals(cf.entries, from, asOf).spending.toFixed(2));
    out.push(`spent ${k(total)} = cash flow's spending`);
    const people = new Set(s.items.filter((i) => i.category === "people").map((i) => i.party));
    const show = (key: string, name: string) => (people.has(key) && !process.env.NAMES ? "(a person)" : mask(name));
    for (const c of byCategory(s.items, from, asOf)) out.push(`${CATEGORY_LABEL[c.category].padEnd(40)}${k(c.inr)} ${String(c.count).padStart(6)}  ${(c.inr.div(total).times(100)).toFixed(1)}%`);
    const cat = process.env.CAT as SpendCategory | undefined;
    out.push(`top parties${cat ? ` in ${cat}` : ""}:`);
    for (const p of byParty(s, from, asOf, cat).slice(0, Number(process.env.TOP ?? 60))) out.push(`  ${show(p.party.key, p.party.name).slice(0, 44).padEnd(45)}${k(p.inr)} ${String(p.count).padStart(5)} ${p.category.padEnd(10)} ${p.first.slice(0, 7)}…${p.last.slice(0, 7)} forms ${p.party.keys.length}`);
    out.push("biggest months:");
    for (const m of [...byMonth(s.items, from, asOf)].sort((x, y) => y.inr.cmp(x.inr)).slice(0, 8)) out.push(`  ${m.month}${k(m.inr)}`);
    out.push("biggest single spends:");
    for (const i of biggest(s.items, from, asOf, 15)) out.push(`  ${i.date} ${k(i.inr)} ${i.category.padEnd(10)} ${show(i.party, s.parties.get(i.party)!.name).slice(0, 40)}`);
    console.log(out.join("\n"));
    exec.close();
  }, 100_000);
});
