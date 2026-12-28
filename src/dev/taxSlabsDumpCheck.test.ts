// Opt-in: the slab tables (src/core/tax/slabs.ts) against every filed return among the masked tax-document dumps. For each
// return, read through the readers as the folder import reads it: the tax at slab rates on the return's own slab-rate income
// (`PartB-TI.AggregateIncome`; a return of the flat layout states no such figure and its total income is taken) under its own
// regime, beside the tax at normal rates the return itself states (`PartB-TTI.TaxAtNormalRatesOnAggrInc`; the flat layout
// states only the tax on total income). A return that does not say its regime is tried under both. Then what the Tax page
// would propose from the returns that stand (src/core/taxdocs/suggest.ts), in shape only.
// Prints per return: the year, the form, the filing, the regime, and "agrees" or the difference in tax. No income figure,
// no band, no name, no line of a file.
//   DUMP_DIR=~/Documents/statements/dumps/tax npx vitest run src/dev/taxSlabsDumpCheck.test.ts --silent=false
import { readdirSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { describe, expect, it } from "vitest";
import { isUnreadNote } from "@/core/importers/folder";
import { ZERO, type Dec } from "@/core/model/decimal";
import { DEFAULT_TAX_SETTINGS } from "@/core/tax";
import { AGE_BANDS, marginalSlabRate, slabRowFor, surchargeRate, taxAtSlabRates, type TaxRegime } from "@/core/tax/slabs";
import { taxDocReaderFor } from "@/core/taxdocs/registry";
import { suggestFromReturn } from "@/core/taxdocs/suggest";
import { fyLabel, type TaxDoc } from "@/core/taxdocs/types";

const dir = process.env.DUMP_DIR?.replace(/^~/, process.env.HOME ?? "");

function dataFilesUnder(root: string): string[] {
  return readdirSync(root)
    .sort()
    .flatMap((n) => {
      const p = join(root, n);
      if (statSync(p).isDirectory()) return dataFilesUnder(p);
      return /\.masked\.(json|xml)$/.test(n) ? [p] : [];
    });
}

const total = (doc: TaxDoc, code: string): Dec | null => doc.entries.find((e) => e.code === code)?.amount ?? null;
/** Two figures of tax agree when they are within a rupee: a return states whole rupees. */
const agrees = (x: Dec, y: Dec) => x.minus(y).abs().lte(1);

describe.skipIf(!dir)("the slab tables against the filed returns among the masked dumps", () => {
  it("the tax at slab rates on each return's slab-rate income is the tax at normal rates the return states", async () => {
    const out: string[] = [];
    const docs: (TaxDoc & { id: string })[] = [];
    for (const [i, path] of dataFilesUnder(dir!).entries()) {
      const input = { filename: basename(path).replace(".masked", ""), bytes: new Uint8Array(readFileSync(path)) };
      const reader = await taxDocReaderFor(input);
      if (!reader || reader.kind !== "itr") continue;
      const doc = await reader.read(input);
      docs.push({ ...doc, id: String(i) });
    }
    docs.sort((x, y) => x.fy - y.fy || (x.asOf ?? "").localeCompare(y.asOf ?? ""));
    const verified = new Map<string, number>();
    let differing = 0;
    for (const doc of docs) {
      const held = doc.warnings.filter(isUnreadNote).length;
      const head = `#${doc.id} FY ${fyLabel(doc.fy)} ${doc.form ?? "-"} ${doc.filing ?? "-"} regime ${doc.regime ?? "not said"}${held ? ` HELD ${held}` : ""}`;
      const aggregate = total(doc, "PartB-TI.AggregateIncome");
      const income = aggregate ?? total(doc, "PartB-TI.TotalIncome");
      if (income === null) {
        out.push(`${head}: no slab-rate income and no total income kept`);
        continue;
      }
      const normal = total(doc, "PartB-TTI.TaxAtNormalRatesOnAggrInc");
      // the flat layout (ITR-1, ITR-4) states the tax on total income only; the schedule layout keeps the tax at normal rates
      // when it is not nil, so with a slab-rate income and no such entry the return's tax at normal rates is nil
      const stated = normal ?? (aggregate !== null ? ZERO : total(doc, "PartB-TTI.TaxPayableOnTotInc"));
      const basis = `${aggregate !== null ? "slab-rate income" : "total income (no slab-rate income stated)"} against ${normal !== null ? "tax at normal rates" : aggregate !== null ? "tax at normal rates (none stated: nil)" : "tax on total income"}`;
      if (stated === null) {
        out.push(`${head}: ${basis}: the return states no tax figure to compare`);
        continue;
      }
      const regimes: TaxRegime[] = doc.regime ? [doc.regime] : ["old", "new"];
      const tried: string[] = [];
      let fits = false;
      for (const regime of regimes) {
        if (!slabRowFor(doc.fy, regime)) {
          tried.push(`${regime}: year not in the table`);
          continue;
        }
        const ages = regime === "old" ? AGE_BANDS : (["under60"] as const);
        const results = ages.map((age) => ({ age, tax: taxAtSlabRates(doc.fy, regime, income, age)!.tax.toDecimalPlaces(0) }));
        const fit = results.find((r) => agrees(r.tax, stated));
        if (fit) {
          fits = true;
          const key = `${regime} FY ${fyLabel(doc.fy)}`;
          verified.set(key, (verified.get(key) ?? 0) + 1);
          tried.push(`${regime}${regime === "old" && fit.age !== "under60" ? " (a senior table)" : ""}: agrees`);
        } else {
          tried.push(`${regime}: differs by ${results[0]!.tax.minus(stated).toFixed()} (table less return)`);
        }
      }
      if (!fits) differing += 1;
      const marginal = doc.regime ? marginalSlabRate(doc.fy, doc.regime, income) : null;
      const totalIncome = total(doc, "PartB-TI.TotalIncome");
      const surchargeStated = total(doc, "PartB-TTI.TotalSurcharge");
      const band = doc.regime && totalIncome ? surchargeRate(doc.fy, doc.regime, totalIncome) : null;
      const surcharge = !band ? "not tried" : !band.ok ? band.why : (band.percent !== "0") === (surchargeStated !== null && surchargeStated.gt(0)) ? "band and return agree" : "band and return DISAGREE";
      out.push(`${head}: ${basis}: ${tried.join("; ")} | marginal rate ${marginal === null ? "not tried" : marginal.ok ? "found" : marginal.why} | surcharge ${surcharge}`);
    }
    out.push("", "rows a real return agrees with to the rupee:");
    for (const [key, n] of [...verified].sort()) out.push(`  ${key}: ${n} return(s)`);
    out.push("", "what the Tax page would propose from the returns that stand:");
    // a document on record has no note that holds it; one read just now may
    const s = suggestFromReturn(
      docs.map((d) => ({ ...d, warnings: d.warnings.filter(isUnreadNote) })),
      DEFAULT_TAX_SETTINGS,
    );
    out.push(`  return: ${s.fy === null ? "none" : `FY ${fyLabel(s.fy)} ${s.regime ?? "regime not said"}`}`);
    out.push(`  slab rate: ${s.slab.ok ? `a proposal${s.slab.sure ? "" : " (table row not sure)"}${s.slab.rebate ? ", rebate noted" : ""}` : `none: ${s.slab.why}`}`);
    out.push(`  surcharge: ${s.surcharge.ok ? `a proposal (${s.surcharge.percent === "0" ? "none" : "a rate"})` : `none: ${s.surcharge.why}`}`);
    out.push(`  losses: ${s.losses.ok ? `a proposal into FY ${fyLabel(s.losses.openFy)} with ${s.losses.losses.length} year(s)` : `none: ${s.losses.why}`}`);
    out.push("", `${docs.length} returns, ${differing} that no table fits`);
    console.log(out.join("\n"));
    expect(docs.length).toBeGreaterThan(0);
  });
});
