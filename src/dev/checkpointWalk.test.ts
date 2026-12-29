// Opt-in: for one account of a real database (or a copy), print every balance checkpoint next to
// the ledger's own balance on that date, so the first date the two part company stands out.
//   DB_COPY=/path/copy.sqlite ACCOUNT_NAME=… npx vitest run src/dev/checkpointWalk.test.ts --reporter=verbose
import { describe, expect, it } from "vitest";
import { loadMigrationsFromDisk, sqliteExecutor } from "@/core/db/testing";
import { runMigrations } from "@/core/db/migrate";
import { createDb } from "@/core/db/drizzle";
import { buildPositionBook } from "@/core/engine/positions";
import { ledgerBalance, loadEngineInput } from "@/core/reconcile";
import * as repo from "@/core/repo";

const file = process.env.DB_COPY;
const accountName = process.env.ACCOUNT_NAME;
describe.skipIf(!file || !accountName)("checkpoint walk", () => {
  it("prints", async () => {
    const exec = sqliteExecutor(file!);
    await runMigrations(exec, loadMigrationsFromDisk()); // the app does this on open; a copy taken before a migration needs it too
    const db = createDb(exec);
    const account = (await repo.listAccounts(db)).find((a) => a.name === accountName);
    if (!account) throw new Error(`no account named ${accountName}`);
    const input = await loadEngineInput(db);
    const cps = (await repo.allCheckpoints(db)).filter((c) => c.accountId === account.id && c.kind === "balance" && c.value).sort((a, b) => a.date.localeCompare(b.date));
    const symbolOf = new Map(input.instruments.map((i) => [i.id, i.symbol]));
    const out: string[] = [];
    let prevDiff = null as null | ReturnType<typeof ledgerBalance>;
    for (const c of cps) {
      const engine = ledgerBalance(buildPositionBook(input.transactions, c.date), account, c.currency, (id) => symbolOf.get(id));
      const diff = engine.minus(c.value!);
      const step = prevDiff === null ? "" : `  (change ${diff.minus(prevDiff).toFixed(2)})`;
      out.push(`${c.date}  statement ${c.value!.toFixed(2).padStart(14)}  ledger ${engine.toFixed(2).padStart(14)}  diff ${diff.toFixed(2).padStart(14)}${step}`);
      prevDiff = diff;
    }
    console.log(out.join("\n"));
    exec.close();
    expect(cps.length).toBeGreaterThan(0);
  }, 120_000);
});
