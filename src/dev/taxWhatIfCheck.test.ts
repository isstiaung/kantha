// Opt-in: harvesting and "what if I sell" on a COPY of the database, for one day: the unused yearly exemption, how many gain
// suggestions and what the best combination comes to, how many loss suggestions with their loss and tax saved, how long it
// took, and a what-if on the three largest holdings (selling half). Read-only. Totals and counts only: no instrument or
// account names; digit runs of 6+ are masked.
//   DB_COPY=… npx vitest run src/dev/taxWhatIfCheck.test.ts --silent=false
//   DAY=2026-12-25 (default: today); SLAB and SURCHARGE give a marginal rate and surcharge to work the tax out at (percent: SLAB=5 SURCHARGE=0)
import { describe, it } from "vitest";
import { buildAnalytics } from "@/core/analytics";
import { createDb } from "@/core/db/drizzle";
import { sqliteExecutor } from "@/core/db/testing";
import { today } from "@/core/model/dates";
import { loadEngineInput } from "@/core/reconcile/load";
import { capitalGains, harvest, whatIfSell, type HarvestSale } from "@/core/tax";
import { ledgerOn, saleLines, taxBase, yearWith } from "@/core/tax/whatIf";

const file = process.env.DB_COPY;
const k = (x: { toNumber(): number }) => Math.round(x.toNumber()).toLocaleString("en-IN");
const count = <T,>(items: readonly T[], of: (x: T) => readonly string[]): string => {
  const n = new Map<string, number>();
  for (const x of items) for (const key of of(x)) n.set(key, (n.get(key) ?? 0) + 1);
  return JSON.stringify(Object.fromEntries([...n].sort()));
};
describe.skipIf(!file)("tax what-if and harvest check", () => {
  it("prints", async () => {
    const exec = sqliteExecutor(file!);
    const input = await loadEngineInput(createDb(exec));
    const a = buildAnalytics(input);
    const day = process.env.DAY ?? today();
    const options = { slabRate: process.env.SLAB || null, surchargeRate: process.env.SURCHARGE || null };
    const out = [`day ${day}; slab rate ${options.slabRate ?? "not given"}; surcharge ${options.surchargeRate ?? "0"}`];

    // -- harvest, timed twice (the first run pays for the JIT), against one full capitalGains ---------------------------------
    let t0 = Date.now();
    const h = harvest(a, day, options);
    const cold = Date.now() - t0;
    t0 = Date.now();
    harvest(a, day, options);
    const warm = Date.now() - t0;
    t0 = Date.now();
    capitalGains(a, options);
    const one = Date.now() - t0;
    const candidates = h.gains.length + h.combination.picks.length + h.losses.length;
    out.push(`harvest: ${cold} ms the first time, ${warm} ms again; one full capitalGains ${one} ms, so a full replay for each of the ${candidates} suggestions (with and without) would be about ${candidates * one} ms`);
    out.push(`FY ${h.fy}-${String((h.fy + 1) % 100).padStart(2, "0")}: ${h.holdings} capital holdings looked at; left out: ${h.leftOut.notCapital} not capital assets, ${h.leftOut.lossSetsOffNothing} whose loss sets off nothing, ${h.leftOut.unpriced.length} unpriced ${count(h.leftOut.unpriced, (u) => [u.code])}; ${h.rowsAfterDay} rows after the day`);
    const zero = h.exemption.used.minus(h.exemption.used);
    out.push(`year as it stands: estimate ${k(h.year.estimate.total)}${h.year.estimate.complete ? "" : ` and ${k(h.year.estimate.slabTaxable)} at slab rates not taxed`}; losses brought forward ${k(h.year.losses.carriedIn.reduce((s, l) => s.plus(l.shortTerm).plus(l.longTerm), zero))}`);
    out.push(`yearly exemption: limit ${h.exemption.limit === null ? "none" : k(h.exemption.limit)}, used ${k(h.exemption.used)}, unused ${k(h.exemption.unused)}${h.exemption.sure ? "" : " (not sure)"}`);

    const shape = (list: readonly HarvestSale[]) => `by class ${count(list, (s) => [s.taxClass])}; caveats ${count(list, (s) => s.caveats)}; not sure ${list.filter((s) => !s.sure).length} ${count(list, (s) => s.reasons)}`;
    out.push("", `gain suggestions (each alone): ${h.gains.length}; stopped by ${count(h.gains, (g) => [g.stoppedBy])}; ${shape(h.gains)}`);
    if (h.gains.length > 0) out.push(`  the largest alone: exemption used ${k(h.gains[0]!.exemptionUsed)}, future tax saved ${k(h.gains[0]!.futureTaxSaved)}, sold ${k(h.gains[0]!.proceeds)}, tax added now ${k(h.gains[0]!.taxAdded)}`);
    const c = h.combination;
    out.push(`best combination (${c.rule}): ${c.picks.length} holdings, sold ${k(c.proceeds)}, gain ${k(c.gain)}, exemption used ${k(c.exemptionUsed)}, unused after ${k(c.unusedAfter)}, losses used up ${k(c.lossesUsedUp)}, future tax saved ${k(c.futureTaxSaved)}, tax added now ${k(c.taxAdded)}`);
    out.push("", `loss suggestions (each alone): ${h.losses.length}; ${shape(h.losses)}`);
    out.push(`  alone, added up: loss ${k(h.losses.reduce((s, l) => s.plus(l.loss), zero))} (short-term ${k(h.losses.reduce((s, l) => s.minus(l.shortTerm), zero))}, long-term ${k(h.losses.reduce((s, l) => s.minus(l.longTerm), zero))}), tax saved ${k(h.losses.reduce((s, l) => s.plus(l.taxSaved), zero))}; saving nothing this year ${h.losses.filter((l) => l.taxSaved.isZero()).length}, of them flagged as covered by the exemption ${h.losses.filter((l) => l.coveredByExemption).length}; not whole for want of a slab rate ${h.losses.filter((l) => !l.complete).length}`);
    const t = h.lossesTogether;
    out.push(`  all booked together: loss ${k(t.loss)}, tax saved ${k(t.taxSaved)}${t.complete ? "" : " (slab-rate gains left out)"}, carried forward short-term ${k(t.lossCarried.shortTerm)} long-term ${k(t.lossCarried.longTerm)}, exemption put out of use ${k(t.exemptionGivenUp)}`);

    // -- what if: half of each of the three largest holdings that can be sold ---------------------------------------------------
    const largest = a
      .valuedAt(day)
      .filter((v) => v.position.instrumentId !== null && !v.accountLevel && v.valueInr !== null && v.valueInr.gt(0))
      .sort((x, y) => y.valueInr!.cmp(x.valueInr!));
    const ledger = ledgerOn(a, day);
    const base = taxBase(ledger, options, h.fy);
    const passed: string[] = [];
    let done = 0;
    out.push("", "what if half of each of the three largest holdings were sold:");
    for (const v of largest) {
      if (done === 3) break;
      t0 = Date.now();
      const r = whatIfSell(a, { accountId: v.position.accountId, instrumentId: v.position.instrumentId!, amountInr: v.valueInr!.div(2), day }, options);
      const ms = Date.now() - t0;
      if (!r.ok) {
        passed.push(`${r.code}${r.instead ? ` (${r.instead})` : ""}`);
        continue;
      }
      done++;
      // the cheaper route (the instrument's own rows, the one year) against the full replay the answer came from
      const sale = { id: "hypothetical:check", accountId: r.accountId, instrumentId: r.instrumentId, day, units: r.units, amount: r.units.times(r.price.perUnit), currency: r.price.currency, rateToInr: r.price.rateToInr };
      const cheap = yearWith(base, r.fy, saleLines(ledger, [sale], options).lines.get(sale.id) ?? []);
      const gap = cheap.estimate.total.minus(r.settlement.with.estimate.total).abs();
      out.push(
        `  ${done}. ${r.taxClass}: sold ${k(r.proceeds)} from ${r.lots.length} lots (price of ${r.price.date ?? "given"}${r.price.stale ? ", old" : ""}); gain for tax ${k(r.gains.forTax)} (short ${k(r.gains.shortTerm)}, long ${k(r.gains.longTerm)}); step-up ${r.stepUp ? `${r.stepUp.lots} lots raised by ${k(r.stepUp.costRaisedBy)}, ${r.stepUp.missing} missing` : "none"}`,
        `     tax added ${k(r.tax.added)}${r.tax.complete ? "" : ` and ${k(r.tax.slabTaxableAdded)} more at slab rates not taxed`}; exemption used ${k(r.exemption.usedWithout)} -> ${k(r.exemption.usedWith)}; leaves ${k(r.leaves)}; notes ${JSON.stringify(r.notes)}; not sure ${JSON.stringify(r.reasons)}`,
        `     waiting: ${r.waiting.length === 0 ? "nothing in the window" : r.waiting.map((w) => `${w.why} in ${w.daysToWait} days (${w.lots} lots) tax added ${k(w.taxAdded)}, saves ${k(w.saves)}${w.complete ? "" : " (not whole)"}`).join("; ")}`,
        `     ${ms} ms; the cheaper route gives the same year: ${gap.lt("0.000001") ? "yes" : `NO, off by ${gap.toFixed(6)}`}`,
      );
    }
    if (passed.length > 0) out.push(`  larger holdings passed over: ${count(passed, (p) => [p])}`);
    console.log(out.join("\n").replace(/\d{6,}/g, "######"));
    exec.close();
  }, 100_000);
});
