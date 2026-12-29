// Opt-in: on a COPY of a real database, rebuild the holdings reconstruction of one account
// (ACCOUNT_NAME) or of every account the feed's stored splits touch, then print what was booked and
// what the account holds now, each holding at its latest stored price. Mutates the copy only.
//   DB_COPY=/path/copy.sqlite [ACCOUNT_NAME=…] [MAINTAIN=1] npx vitest run src/dev/reconstructCheck.test.ts --reporter=verbose
// MAINTAIN=1 first runs what the app runs on every open (runMaintenance: settlements, redemptions, disproved mirrors, …),
// then prints each account's cash against its statement balances and the net worth by kind.
import { describe, expect, it } from "vitest";
import { loadMigrationsFromDisk, sqliteExecutor } from "@/core/db/testing";
import { runMigrations } from "@/core/db/migrate";
import { createDb } from "@/core/db/drizzle";
import { buildPositionBook } from "@/core/engine/positions";
import { reconstructAfterSplits, reconstructHoldings } from "@/core/holdings/reconstruct";
import { ZERO, type Dec } from "@/core/model/decimal";
import { today } from "@/core/model/dates";
import { netWorthAt } from "@/core/engine/networth";
import { loadEngineInput } from "@/core/reconcile/load";
import { fundRailFloat, ledgerBalance } from "@/core/reconcile/balance";
import { runMaintenance } from "@/core/maintenance";
import * as repo from "@/core/repo";

const file = process.env.DB_COPY;
const accountName = process.env.ACCOUNT_NAME;
const mask = (s: string) => s.replace(/\d{5,}/g, "#");

describe.skipIf(!file)("holdings reconstruction on a db copy", () => {
  it("rebuilds and prints the holdings", async () => {
    const exec = sqliteExecutor(file!);
    await runMigrations(exec, loadMigrationsFromDisk());
    const db = createDb(exec);
    const out: string[] = [];
    if (process.env.MAINTAIN) out.push(`maintenance: ${(await runMaintenance(db)).join(", ") || "(every-open tasks only)"}`);
    const accounts = await repo.listAccounts(db);
    const targets = accountName ? accounts.filter((a) => a.name === accountName) : [];
    if (accountName && targets.length === 0) throw new Error(`no account named ${accountName}`);
    const results = accountName ? await Promise.all(targets.map((a) => reconstructHoldings(db, a.id))) : await reconstructAfterSplits(db);
    for (const r of results) {
      out.push(`reconstructed ${r.created} rows (${r.fromSplits} from splits, ${r.fromLots} from sold lots, ${r.fromIncome} from income quantities)`);
      for (const l of r.lines) out.push(`  ${mask(l)}`);
    }
    const instruments = new Map((await repo.listInstruments(db)).map((i) => [i.id, i]));
    const book = buildPositionBook(await repo.allTransactions(db));
    for (const a of accountName ? targets : accounts) {
      const positions = book.positions().filter((p) => p.accountId === a.id && p.instrumentId && p.quantity.abs().gt("0.000001"));
      if (positions.length === 0) continue;
      out.push(`${a.institution} · ${a.name}: ${positions.length} holdings`);
      let total = ZERO;
      for (const p of positions.sort((x, y) => (instruments.get(x.instrumentId!)?.symbol ?? "").localeCompare(instruments.get(y.instrumentId!)?.symbol ?? ""))) {
        const inst = instruments.get(p.instrumentId!);
        const prices = await repo.pricesFor(db, p.instrumentId!);
        const last = prices.sort((x, y) => x.date.localeCompare(y.date)).at(-1);
        const value = last ? p.quantity.times(last.price) : null;
        if (value) total = total.plus(value);
        out.push(`  ${(inst?.symbol ?? inst?.name ?? "?").padEnd(16)} ${(inst?.kind ?? "").padEnd(7)} qty=${p.quantity.toFixed().padStart(12)} ${last ? `@ ${last.price.toFixed(2)} (${last.date}) = ${value!.toFixed(0)}` : "unpriced"}`);
      }
      out.push(`  priced total ${total.toFixed(0)}`);
    }
    // cash against every statement balance, and net worth by kind at the latest prices
    const all = await repo.allTransactions(db);
    const instr = new Map((await repo.listInstruments(db)).map((i) => [i.id, i]));
    for (const a of accounts) {
      const cps = (await repo.allCheckpoints(db)).filter((c) => c.accountId === a.id && c.kind === "balance" && c.value !== null).sort((x, y) => x.date.localeCompare(y.date));
      // as Reconcile compares it: a broker's statement balance is its trading ledger, without money in the fund rails
      const byId = new Map(all.map((t) => [t.id, t]));
      const own = all.filter((t) => t.accountId === a.id);
      const off = cps
        .map((c) => {
          const cash = ledgerBalance(buildPositionBook(own, c.date), a, a.currency, (id) => instr.get(id)?.symbol);
          const float = a.type === "broker" ? fundRailFloat(own, c.date, (id) => byId.get(id)?.narration, (id) => instr.get(id)?.kind === "mf") : ZERO;
          return { c, v: cash.minus(float) };
        })
        .filter(({ c, v }) => !v.minus(c.value!).abs().lt("0.01"));
      out.push(`${a.institution} · ${a.name}: ${cps.length} statement balances, ${off.length} off${off.length ? ": " + off.slice(-6).map(({ c, v }) => `${c.date} ${v.minus(c.value!).toFixed(2)}`).join("; ") : ""}`);
    }
    const nw = netWorthAt(await loadEngineInput(db), today());
    const byKind = new Map<string, Dec>();
    for (const v of nw.valued) {
      const k = v.position.instrumentId ? (instr.get(v.position.instrumentId)?.kind ?? "?") : "cash";
      byKind.set(k, (byKind.get(k) ?? ZERO).plus(v.valueInr ?? ZERO));
    }
    out.push(`net worth ${nw.point.totalInr.toFixed(0)}: ${[...byKind].map(([k, v]) => `${k} ${v.toFixed(0)}`).join(", ")}`);
    console.log(out.join("\n"));
    exec.close();
    expect(results.length).toBeGreaterThanOrEqual(0);
  }, 600_000);
});
