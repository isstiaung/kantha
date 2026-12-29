// Opt-in: for every account of a COPY of a real database, compare every balance checkpoint a statement printed with the
// ledger's own balance on that date, and print one line an account (how many agree, the worst, the first and last that differ).
//   DB_COPY=/path/copy.sqlite npx vitest run src/dev/balanceAudit.test.ts --silent=false
import { describe, expect, it } from "vitest";
import { loadMigrationsFromDisk, sqliteExecutor } from "@/core/db/testing";
import { runMigrations } from "@/core/db/migrate";
import { createDb } from "@/core/db/drizzle";
import { buildPositionBook } from "@/core/engine/positions";
import { ledgerBalance, loadEngineInput } from "@/core/reconcile";
import * as repo from "@/core/repo";

const file = process.env.DB_COPY;
describe.skipIf(!file)("balance audit", () => {
  it("prints", async () => {
    const exec = sqliteExecutor(file!);
    await runMigrations(exec, loadMigrationsFromDisk());
    const db = createDb(exec);
    const input = await loadEngineInput(db);
    const symbolOf = new Map(input.instruments.map((i) => [i.id, i.symbol]));
    const all = await repo.allCheckpoints(db);
    const out: string[] = [];
    for (const account of await repo.listAccounts(db)) {
      const cps = all.filter((c) => c.accountId === account.id && c.kind === "balance" && c.value).sort((a, b) => a.date.localeCompare(b.date));
      if (cps.length === 0) {
        out.push(`${account.institution} · ${account.name} (${account.type}): no printed balance`);
        continue;
      }
      const off: { date: string; diff: string; source: string }[] = [];
      for (const c of cps) {
        const engine = ledgerBalance(buildPositionBook(input.transactions, c.date), account, c.currency, (id) => symbolOf.get(id));
        const diff = engine.minus(c.value!);
        if (diff.abs().gte("0.01")) off.push({ date: c.date, diff: diff.toFixed(2), source: c.source });
      }
      out.push(`${account.institution} · ${account.name} (${account.type}): ${cps.length} printed balances ${cps[0]!.date} to ${cps.at(-1)!.date}, ${cps.length - off.length} agree, ${off.length} differ`);
      for (const o of off.slice(0, 12)) out.push(`    ${o.date} ledger − statement = ${o.diff} (${o.source})`);
      if (off.length > 12) out.push(`    … and ${off.length - 12} more, last ${off.at(-1)!.date} ${off.at(-1)!.diff}`);
    }
    console.log(out.join("\n"));
    exec.close();
    expect(out.length).toBeGreaterThan(0);
  }, 600_000);
});
