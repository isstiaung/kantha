// Opt-in: net worth per account (and per holding when HOLDINGS=1) at given month ends, and the external money in and out of the
// user's accounts in each month, so a jump not explained by a movement stands out.
//   DB_COPY=… DATES=YYYY-MM-DD,… [HOLDINGS=1] [ALL=1] [MAINTAIN=1] npx vitest run src/dev/nwByAccount.test.ts --reporter=verbose
import { describe, it } from "vitest";
import { createDb } from "@/core/db/drizzle";
import { sqliteExecutor } from "@/core/db/testing";
import { PositionBook, sortTransactions } from "@/core/engine/positions";
import { ValuationMemo, buildValuationContext, valuePositions } from "@/core/engine/valuation";
import { ZERO } from "@/core/model/decimal";
import { loadEngineInput } from "@/core/reconcile/load";
import { runMaintenance } from "@/core/maintenance";
import { setStoredFileReader } from "@/core/importers/recorded";
import { readFile } from "node:fs/promises";
import * as repo from "@/core/repo";
const file = process.env.DB_COPY;
describe.skipIf(!file)("net worth by account", () => {
  it("prints", async () => {
    const exec = sqliteExecutor(file!);
    const db = createDb(exec);
    const dates = (process.env.DATES ?? "").split(",").filter(Boolean).sort();
    // MAINTAIN=1: first what the app does on every open (the copy is changed)
    if (process.env.MAINTAIN) {
      // as the app does at open: kept copies are read from disk (importers/recorded.ts)
      setStoredFileReader(async (path) => new Uint8Array(await readFile(path)));
      const ran = await runMaintenance(db);
      console.log(`maintenance ran: ${ran.join(", ") || "(nothing)"}`);
      const failed = (await repo.getSetting(db, "maintenance.failed")) ?? {};
      console.log(`maintenance failed: ${JSON.stringify(failed)}`);
    }
    const input = await loadEngineInput(db);
    const ctx = buildValuationContext(input);
    ctx.memo = new ValuationMemo();
    const accounts = new Map((await repo.listAccounts(db)).map((a) => [a.id, `${a.institution} · ${a.name}`]));
    const inst = new Map((await repo.listInstruments(db)).map((i) => [i.id, i.symbol ?? i.name]));
    const sorted = sortTransactions(input.transactions);
    const book = new PositionBook();
    let i = 0;
    const rows = new Map<string, string[]>();
    for (const [k, date] of dates.entries()) {
      while (i < sorted.length && sorted[i]!.tradeDate <= date) book.apply(sorted[i++]!);
      const by = new Map<string, typeof ZERO>();
      for (const v of valuePositions(book.positions(), date, ctx)) {
        if (v.assetClass === "projected" || !v.valueInr) continue;
        const key = `${accounts.get(v.position.accountId)}${process.env.HOLDINGS && v.position.instrumentId ? ` | ${inst.get(v.position.instrumentId)}` : ""}`;
        by.set(key, (by.get(key) ?? ZERO).plus(v.valueInr));
      }
      for (const [key, val] of by) {
        const r = rows.get(key) ?? dates.map(() => "0");
        r[k] = val.toFixed(0);
        rows.set(key, r);
      }
    }
    console.log(["account", ...dates].join("\t"));
    for (const [key, r] of [...rows].sort()) {
      const nums = r.map(Number);
      // ALL=1: every line, changed or not (to compare two copies of the database)
      if (process.env.ALL) {
        console.log([key, ...r].join("\t"));
        continue;
      }
      if (nums.every((x) => x === nums[0])) continue;
      const delta = nums.slice(1).map((x, j) => x - nums[j]!);
      if (delta.every((d) => Math.abs(d) < Number(process.env.MIN ?? 20000))) continue;
      console.log([key, ...r, "Δ", ...delta.map((d) => (d >= 0 ? "+" : "") + d)].join("\t"));
    }
    exec.close();
  });
});
