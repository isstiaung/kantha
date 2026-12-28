// Opt-in: how long the app's heaviest steps take on made-up data of a given size, so a speed change is measured and not
// guessed. Nothing real is read.
//   SPEED=1 [FUNDS=90] [YEARS=10] [TXNS=12000] npx vitest run src/dev/speedCheck.test.ts --silent=false
import { describe, it } from "vitest";
import { buildAnalytics, returnsReport, periodRange } from "@/core/analytics";
import { testDb } from "@/core/db/testing";
import { netWorthAt, netWorthSeries } from "@/core/engine/networth";
import { buildValuationContext } from "@/core/engine/valuation";
import { addDays, eachMonthEnd } from "@/core/model/dates";
import { loadEngineInput } from "@/core/reconcile/load";
import { dataHealth, reconcileAccounts } from "@/core/reconcile";
import { settleList } from "@/core/settle";
import * as repo from "@/core/repo";

const FUNDS = Number(process.env.FUNDS ?? 90);
const YEARS = Number(process.env.YEARS ?? 10);
const TXNS = Number(process.env.TXNS ?? 12_000);

describe.skipIf(!process.env.SPEED)("speed check", () => {
  it("prints", { timeout: 600_000 }, async () => {
    const { exec, db } = await testDb();
    const asOf = "2026-06-30";
    const start = addDays(asOf, -365 * YEARS);
    const now = "2026-06-30T00:00:00.000Z";
    const accounts: string[] = [];
    for (let i = 0; i < 12; i++)
      accounts.push((await repo.createAccount(db, { name: `A${i}`, institution: `Bank ${i}`, type: i < 6 ? "bank" : "mf_folio", currency: "INR", country: "IN" } as repo.AccountInput)).id);
    const funds: string[] = [];
    for (let i = 0; i < FUNDS; i++)
      funds.push((await repo.createInstrument(db, { kind: "mutual_fund", name: `Fund ${i}`, currency: "INR", assetClass: "equity", geography: "india" } as unknown as repo.InstrumentInput)).id);
    const statements: { sql: string; params: unknown[] }[] = [];
    let priceRows = 0;
    for (const [i, f] of funds.entries())
      for (let d = 0; d < 365 * YEARS; d++) {
        const date = addDays(start, d);
        const wd = new Date(date).getUTCDay();
        if (wd === 0 || wd === 6) continue;
        priceRows++;
        statements.push({ sql: "INSERT INTO prices (instrument_id,date,price,currency,source) VALUES (?,?,?,?,?)", params: [f, date, (50 + i + d * 0.03).toFixed(4), "INR", "mfapi"] });
      }
    for (let k = 0; k < TXNS; k++) {
      const date = addDays(start, Math.floor((k / TXNS) * 365 * YEARS));
      const buy = k % 6 === 0;
      const acc = buy ? accounts[6 + (k % 36) / 6]! : accounts[k % 6]!;
      statements.push({
        sql: "INSERT INTO transactions (id,account_id,instrument_id,type,trade_date,quantity,price,amount,fees,taxes,currency,narration,created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        params: [`t${k}`, acc, buy ? funds[k % FUNDS]! : null, buy ? "BUY" : k % 3 === 0 ? "DEPOSIT" : "WITHDRAWAL", date, buy ? "10" : null, buy ? "60" : null, buy ? "600" : k % 3 === 0 ? "900" : "250", "0", "0", "INR", `row ${k}`, now],
      });
    }
    await exec.batch(statements);
    const out: string[] = [`prices ${priceRows}, transactions ${TXNS}`];
    const time = async <T>(name: string, fn: () => T | Promise<T>): Promise<T> => {
      const t0 = performance.now();
      const r = await fn();
      out.push(`${String(Math.round(performance.now() - t0)).padStart(7)} ms  ${name}`);
      return r;
    };
    await time("every price", () => repo.allPrices(db));
    const input = await time("the rest of what the engine needs", () => loadEngineInput(db));
    await time("the prices a row each, for comparison", () => exec.query("select instrument_id,date,price,currency,source from prices order by instrument_id,date", []));
    const raw = await exec.query("select instrument_id,date,price,currency,source from prices", []);
    const text = await time("JSON write of the prices (bridge)", () => JSON.stringify(raw));
    await time(`JSON read of the prices (${(text.length / 1e6).toFixed(0)} MB)`, () => JSON.parse(text) as unknown);
    await time("build the indexes", () => buildValuationContext(input));
    await time("net worth today", () => netWorthAt(input, asOf));
    await time("net worth line, month ends", () => netWorthSeries(input, eachMonthEnd(start, asOf)));
    const a = await time("analytics indexes", () => buildAnalytics(input));
    await time("returns, all time", () => { const r = periodRange("ALL", asOf, start); return returnsReport(a, r.from, r.to); });
    await time("returns, the same period again", () => { const r = periodRange("ALL", asOf, start); return returnsReport(a, r.from, r.to); });
    await time("To settle", () => settleList(db, asOf));
    await time("Reconcile accounts", () => reconcileAccounts(db, asOf));
    await time("Data health", () => dataHealth(db, asOf));
    await time("To settle, asked again with nothing written", () => settleList(db, asOf));
    console.log(out.join("\n"));
  });
});
