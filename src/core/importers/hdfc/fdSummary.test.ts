import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { applyPrintedTerms, rebuildAccrualPrices } from "@/core/fixedincome/book";
import { maturityValue } from "@/core/fixedincome/accrual";
import { parseTerms, serialiseTerms, termsOf } from "@/core/fixedincome/terms";
import { D } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { detectAll } from "../bespoke/registry";
import { resolveInstruments } from "../resolve";
import { hdfcFdSummary } from "./fdSummary";

const pdf = new Uint8Array(readFileSync(join(process.cwd(), "fixtures", "hdfc", "hdfc_fd_summary_like.pdf")));
const axisPdf = new Uint8Array(readFileSync(join(process.cwd(), "fixtures", "axis", "axis_relationship_like.pdf")));

describe("hdfc fd summary", () => {
  it("is the parser that claims the file", async () => {
    expect(await hdfcFdSummary.detect({ filename: "FDSummary.pdf", bytes: pdf })).toBeGreaterThanOrEqual(0.9);
    expect(await hdfcFdSummary.detect({ filename: "x.pdf", bytes: axisPdf })).toBe(0);
    const best = (await detectAll({ filename: "FDSummary.pdf", bytes: pdf })).sort((a, b) => b.confidence - a.confidence)[0];
    expect(best?.parser.id).toBe("hdfc_fd_summary");
  });

  it("reads every deposit's printed terms and nothing else", async () => {
    const r = await hdfcFdSummary.parse({ filename: "FDSummary.pdf", bytes: pdf }, { accountCurrency: "INR" });
    expect(r.rows).toEqual([]);
    expect(r.warnings).toEqual([]);
    expect(r.instrumentsSeen.map((s) => s.symbol)).toEqual(["FD-77777", "FD-45678", "FD-99999"]);
    const a = parseTerms(r.instrumentsSeen[0]!.terms!)!;
    expect(a).toMatchObject({ kind: "fd", startDate: "2016-04-01", maturityDate: "2019-04-01", payout: "cumulative", reference: "50300077777777", unit: "deposit" });
    expect(a.principal.toFixed()).toBe("50000");
    expect(a.rate.toFixed()).toBe("7");
    const b = parseTerms(r.instrumentsSeen[1]!.terms!)!;
    expect(b).toMatchObject({ startDate: "2017-06-01", maturityDate: "2021-03-01" });
    expect(b.rate.toFixed()).toBe("6");
  });

  it("keeps the printed maturity amount and term, with the convention that reproduces the amount", async () => {
    const r = await hdfcFdSummary.parse({ filename: "FDSummary.pdf", bytes: pdf }, { accountCurrency: "INR" });
    const [a, b, c] = r.instrumentsSeen.map((s) => parseTerms(s.terms!)!);
    expect(a!.maturityAmount?.toFixed()).toBe("61563");
    expect(a).toMatchObject({ convention: "act_act", rounding: "down", termMonths: 36 });
    expect(maturityValue(a!).toFixed()).toBe("61563");
    expect(b!.maturityAmount?.toFixed()).toBe("31252");
    expect(b).toMatchObject({ convention: "act_act", rounding: "down", termMonths: 45 });
    expect(maturityValue(b!).toFixed()).toBe("31252");
    expect(c).toMatchObject({ termMonths: 24 });
    expect(maturityValue(c!).toFixed()).toBe("85322");
    // the printed rate is the rate (no implied one in its place)
    expect(b!.rate.toFixed()).toBe("6");
  });

  it("re-importing the summary brings the maturity amount to a deposit booked before the parser kept it", async () => {
    const { db, close } = await testDb();
    const r = await hdfcFdSummary.parse({ filename: "FDSummary.pdf", bytes: pdf }, { accountCurrency: "INR" });
    const old = await repo.createInstrument(db, {
      kind: "fd", name: "FD 77777 · HDFC Bank", symbol: "FD-77777", isin: null, exchange: null, currency: "INR", assetClass: "debt", subClass: "FD", geography: "india", liquidity: "locked",
      identifiers: serialiseTerms({ kind: "fd", principal: D(50000), rate: D("7"), startDate: "2016-04-01", maturityDate: "2019-04-01", compounding: "quarterly", payout: "cumulative", issuer: "HDFC Bank", reference: "50300077777777", unit: "deposit" }),
      priceSource: "accrual", manualValued: true, notes: null,
    });
    expect(await applyPrintedTerms(db, old, r.instrumentsSeen[0]!.terms!)).toBe(true);
    const t = termsOf((await repo.getInstrument(db, old.id))!)!;
    expect(t.maturityAmount?.toFixed()).toBe("61563");
    const last = (await repo.pricesFor(db, old.id)).find((p) => p.date === "2019-04-01")!;
    expect(last.price.toFixed()).toBe("61563");
    close();
  });

  it("resolves to the deposit the scanner already booked (by number) and replaces its default terms", async () => {
    const { db, close } = await testDb();
    // what the deposit scanner created from the bank statement, with the dialog's one-year default
    const booked = await repo.createInstrument(db, {
      kind: "fd",
      name: "HDFC Bank FD …777777",
      symbol: "FD-777777",
      isin: null,
      exchange: null,
      currency: "INR",
      assetClass: "debt",
      subClass: "FD",
      geography: "india",
      liquidity: "locked",
      identifiers: serialiseTerms({ kind: "fd", principal: D(50000), rate: D("7"), startDate: "2016-04-01", maturityDate: "2017-04-01", compounding: "quarterly", payout: "cumulative", reference: "50300077777777", unit: "deposit" }),
      priceSource: "accrual",
      manualValued: true,
      notes: null,
    });
    const before = await rebuildAccrualPrices(db, booked);
    const r = await hdfcFdSummary.parse({ filename: "FDSummary.pdf", bytes: pdf }, { accountCurrency: "INR" });
    const resolved = await resolveInstruments(db, r.instrumentsSeen, "hdfc_fd_summary");
    const hit = [...resolved.values()].find((i) => i.id === booked.id);
    expect(hit).toBeDefined();
    expect((await repo.listInstruments(db)).filter((i) => i.kind === "fd")).toHaveLength(3); // the other two deposits are new
    const changed = await applyPrintedTerms(db, hit!, r.instrumentsSeen[0]!.terms!);
    expect(changed).toBe(true);
    const t = termsOf((await repo.getInstrument(db, booked.id))!)!;
    expect(t.maturityDate).toBe("2019-04-01");
    expect(t.reference).toBe("50300077777777");
    const after = await rebuildAccrualPrices(db, (await repo.getInstrument(db, booked.id))!);
    expect(after).toBeGreaterThan(before);
    // the same terms again change nothing
    expect(await applyPrintedTerms(db, (await repo.getInstrument(db, booked.id))!, r.instrumentsSeen[0]!.terms!)).toBe(false);
    close();
  });
});
