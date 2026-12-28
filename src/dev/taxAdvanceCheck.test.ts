// Opt-in: the year's investment income other than gains, and the advance-tax estimate, on a COPY of the database. Per financial
// year: interest in all and how many payers, dividends by the five periods, TDS by kind, tax payments; each year's interest and
// dividends against Cash flow's, with what makes the difference; and for a day the advance-tax estimate without a slab rate
// and with one. Read-only. Totals and counts only: no payer or account names; digit runs of 6+ are masked.
//   DB_COPY=… npx vitest run src/dev/taxAdvanceCheck.test.ts --silent=false
//   DAY=YYYY-MM-DD the day the estimate is for; SLAB and SURCHARGE a marginal rate and surcharge to try in the second estimate
//   (percent: SLAB=20 SURCHARGE=10)
import { describe, it } from "vitest";
import { buildAnalytics } from "@/core/analytics";
import { indianFy } from "@/core/analytics/periods";
import { cashFlow } from "@/core/cashflow";
import { creditMarks, payerMarks } from "@/core/cashflow/marks";
import { allTransferLinks } from "@/core/credits";
import { createDb } from "@/core/db/drizzle";
import { sqliteExecutor } from "@/core/db/testing";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import { loadEngineInput } from "@/core/reconcile/load";
import { DEFAULT_TAX_SETTINGS, TDS_KINDS, advanceTax, investmentIncome, loadTaxSettings, taxLines, type AdvanceTaxEstimate, type TaxSettings } from "@/core/tax";

const file = process.env.DB_COPY;
const k = (x: { toNumber(): number }) => Math.round(x.toNumber()).toLocaleString("en-IN");
const fyName = (fy: number) => `FY ${fy}-${String((fy + 1) % 100).padStart(2, "0")}`;
const sum = (rows: readonly Dec[]): Dec => rows.reduce((acc, x) => acc.plus(x), ZERO);

describe.skipIf(!file)("tax: income and advance tax check", () => {
  it("prints", async () => {
    const exec = sqliteExecutor(file!);
    const db = createDb(exec);
    const input = await loadEngineInput(db);
    const a = buildAnalytics(input);
    const links = await allTransferLinks(db);
    const stored = await loadTaxSettings(db);
    const t0 = Date.now();
    const report = taxLines(a, { fundKinds: stored.fundKinds });
    const income = investmentIncome(a, report, { links });
    const out = [
      `${income.entries.length} interest and dividend rows, ${income.tds.length} TDS rows, ${income.taxPaid.length} tax rows, ${income.unconverted.length} unconverted, ${Date.now() - t0} ms`,
      `settings stored in the copy: slab ${stored.slabRate?.toFixed() ?? "not set"}, surcharge ${stored.surchargeRate.toFixed()}, one instalment ${stored.oneInstalment}, ${Object.keys(stored.fundKinds).length} fund answers, losses as filed for ${Object.keys(stored.openingLosses).length} years`,
    ];

    // -- per financial year
    for (const y of income.years) {
      out.push("", `${fyName(y.fy)}`);
      out.push(`  interest ${k(y.interest.total)} from ${y.interest.payers.length} payers (${y.interest.payers.filter((p) => p.kind === "instrument").length} holdings, ${y.interest.payers.filter((p) => p.kind === "account").length} accounts): at maturity ${k(y.interest.atMaturity)}, booked as received ${k(y.interest.asReceived)}, in another currency ${k(y.interest.foreign)}; kept apart in retirement accounts ${k(y.interest.retirement)}`);
      out.push(`  dividends Indian ${k(y.dividends.indian)} foreign ${k(y.dividends.foreign)} by period [${y.dividends.periods.map((p) => k(p.indian.plus(p.foreign))).join(" | ")}]; withheld abroad ${k(y.dividends.foreignTaxWithheld)}; exempt before 1 Apr 2020 ${k(y.dividends.exemptBefore2020)}; rounding kept ${y.roundingKept.toFixed(2)}`);
      out.push(`  TDS ${k(y.tds.total)}: ${TDS_KINDS.map((kind) => `${kind} ${k(y.tds.byKind[kind])}`).join(", ")}; ${y.tds.byPayer.length} payer lines, ${y.tds.unvalued} not valued`);
      out.push(`  tax paid: ${y.taxPaid.payments.length} income-tax payments ${k(y.taxPaid.incomeTax)}, refunds ${k(y.taxPaid.incomeTaxRefunds)}, GST ${k(y.taxPaid.gst)}; rewards ${y.rewards.rows} rows ${k(y.rewards.amount)}`);
      out.push(`  reasons ${JSON.stringify(y.reasons)}`);
    }

    // -- against Cash flow: the same rows, and what each side has that the other has not
    const cf = cashFlow({ accounts: input.accounts, transactions: input.transactions, links, marks: await payerMarks(db), credits: await creditMarks(db), rate: (c, d) => a.ctx.fx.rate(c, "INR", d) });
    const byId = new Map(input.transactions.map((t) => [t.id, t]));
    const typeOf = new Map(input.accounts.map((x) => [x.id, x.type]));
    out.push("", "against Cash flow, per year (tax figure − Cash flow figure, and what makes it):");
    for (const kind of ["interest", "dividend"] as const) {
      const flowKind = kind === "interest" ? "interest" : "dividends";
      for (const y of income.years) {
        const mine = income.entries.filter((e) => e.fy === y.fy && e.kind === kind);
        const flow = cf.entries.filter((e) => e.kind === flowKind && indianFy(e.date) === y.fy);
        const mineById = new Map(mine.map((e) => [e.txnId, e]));
        const flowIds = new Set(flow.map((e) => e.txnId));
        const taxTotal = sum(mine.filter((e) => e.counted).map((e) => e.amount));
        const flowTotal = sum(flow.map((e) => e.inr));
        if (taxTotal.isZero() && flowTotal.isZero()) continue;
        // rows both have: the tax figure is gross of what was deducted, Cash flow is what arrived
        const both = flow.filter((e) => mineById.has(e.txnId));
        const grossOverNet = sum(both.map((e) => (mineById.get(e.txnId)!.counted ? mineById.get(e.txnId)!.amount : ZERO).minus(e.inr)));
        const apart = both.filter((e) => !mineById.get(e.txnId)!.counted);
        // rows only the tax side has (an FD's maturity; a row Cash flow takes for a move between own accounts or leaves out)
        const onlyMine = mine.filter((e) => e.counted && !flowIds.has(e.txnId));
        const shapesMine = new Map<string, { n: number; total: Dec }>();
        for (const e of onlyMine) {
          const label = e.atMaturity ? "at maturity" : `${byId.get(e.txnId)?.type ?? "?"} in ${typeOf.get(e.accountId) ?? "?"}`;
          const s = shapesMine.get(label) ?? { n: 0, total: ZERO };
          shapesMine.set(label, { n: s.n + 1, total: s.total.plus(e.amount) });
        }
        // rows only Cash flow has (a cash reward counted as interest, a row the tax side has no reading for)
        const shapesFlow = new Map<string, { n: number; total: Dec }>();
        for (const e of flow.filter((x) => !mineById.has(x.txnId))) {
          const label = `${byId.get(e.txnId)?.type ?? "?"} in ${typeOf.get(byId.get(e.txnId)?.accountId ?? "") ?? "?"}`;
          const s = shapesFlow.get(label) ?? { n: 0, total: ZERO };
          shapesFlow.set(label, { n: s.n + 1, total: s.total.plus(e.inr) });
        }
        const shapes = (m: Map<string, { n: number; total: Dec }>) => [...m].map(([label, s]) => `${label}: ${s.n} rows ${k(s.total)}`).join("; ") || "none";
        const explained = grossOverNet.plus(sum(onlyMine.map((e) => e.amount))).minus(sum([...shapesFlow.values()].map((s) => s.total)));
        out.push(
          `  ${fyName(y.fy)} ${kind.padEnd(8)} tax ${k(taxTotal).padStart(12)}  cash flow ${k(flowTotal).padStart(12)}  difference ${k(taxTotal.minus(flowTotal)).padStart(11)} = on ${both.length} shared rows ${k(grossOverNet)} (of it kept apart by tax: ${apart.length} rows ${k(sum(apart.map((e) => e.inr)).neg())}) + only in tax [${shapes(shapesMine)}] − only in Cash flow [${shapes(shapesFlow)}]; unexplained ${taxTotal.minus(flowTotal).minus(explained).toFixed(2)}`,
        );
      }
    }

    // -- the advance-tax estimate for a day
    const day = process.env.DAY ?? "2026-12-25";
    const slab = process.env.SLAB ?? "30";
    const print = (label: string, settings: TaxSettings) => {
      const e: AdvanceTaxEstimate = advanceTax(a, day, settings, { links, report, income });
      out.push("", `advance tax on ${day} (${fyName(e.fy)}, the ${e.act} Act: s.${e.sections.liability}, s.${e.sections.instalments}, s.${e.sections.lateInstalments}), ${label}: scope ${e.scope}, complete ${e.complete}`);
      out.push(`  gains tax ${k(e.gains.tax)} (at slab rates, not taxed here: ${k(e.gains.slabTaxable)}); interest ${k(e.interest.amount)} tax ${e.interest.tax === null ? "(no rate)" : k(e.interest.tax)}; dividends ${k(e.dividends.amount)} tax ${e.dividends.tax === null ? "(no rate)" : k(e.dividends.tax)}`);
      out.push(`  tax so far ${k(e.taxBeforeTds)} − TDS ${k(e.tds.total)} = ${k(e.taxAfterTds)}; threshold ${e.threshold ? `${k(e.threshold.amount)} ${e.threshold.met ? "met" : "not met"}` : "no rule"}; paid in the year ${k(e.paid.total)} in ${e.paid.payments.length} payments; late interest (estimate) ${k(e.lateInterest)}`);
      for (const i of e.instalments) out.push(`  ${i.kind === "year_end" ? "year end  " : "instalment"} ${i.due} ${i.percent.toFixed().padStart(3)}% of ${k(i.taxCounted).padStart(12)}  due ${k(i.amountDue).padStart(12)}  paid ${k(i.paid).padStart(12)}  short ${k(i.shortfall).padStart(12)}  ${i.passed ? `passed, late interest ${i.lateInterest === null ? "-" : k(i.lateInterest)}${i.withinSafeMargin ? " (within the safe margin)" : ""}` : "to come"}`);
      out.push(`  next: ${e.next ? `${e.next.due} (${e.next.kind}) ${k(e.next.amount)}` : "none"}; codes ${JSON.stringify(e.codes)}; income reasons ${JSON.stringify(e.incomeReasons)}`);
    };
    const mine = { fundKinds: stored.fundKinds, openingLosses: stored.openingLosses, oneInstalment: stored.oneInstalment };
    print("no slab rate", { ...DEFAULT_TAX_SETTINGS, ...mine });
    print(`slab ${slab}%, surcharge ${process.env.SURCHARGE ?? "0"}%`, { ...DEFAULT_TAX_SETTINGS, ...mine, slabRate: D(slab), surchargeRate: D(process.env.SURCHARGE ?? "0") });
    console.log(out.join("\n").replace(/\d{6,}/g, "######"));
    exec.close();
  }, 100_000);
});
