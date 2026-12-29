// Opt-in: an account's cash on given days against what its statements say. DB_COPY=… ACCOUNT_NAME=… CHECK="YYYY-MM-DD=1000.00,…" npx vitest run src/dev/cashWalk.test.ts --reporter=verbose
import { describe, it } from "vitest";
import { createDb } from "@/core/db/drizzle";
import { sqliteExecutor } from "@/core/db/testing";
import { buildPositionBook } from "@/core/engine/positions";
import { D } from "@/core/model/decimal";
import { fundRailFloat, ledgerBalance } from "@/core/reconcile/balance";
import * as repo from "@/core/repo";
const file = process.env.DB_COPY;
describe.skipIf(!file)("cash walk", () => {
  it("prints", async () => {
    const exec = sqliteExecutor(file!);
    const db = createDb(exec);
    const account = (await repo.listAccounts(db)).find((a) => a.name === process.env.ACCOUNT_NAME)!;
    const txns = await repo.allTransactions(db);
    const inst = new Map((await repo.listInstruments(db)).map((i) => [i.id, i]));
    const mine = txns.filter((t) => t.accountId === account.id);
    // a mirror stands for its bank leg: the fund rails' money is told by that leg's narration
    const byId = new Map(txns.map((t) => [t.id, t]));
    const legNarration = (id: string) => {
      const m = (byId.get(id)?.raw as Record<string, unknown> | null)?.mirrorOf;
      return typeof m === "string" ? (byId.get(m)?.narration ?? null) : (byId.get(id)?.narration ?? null);
    };
    let prev = D(0);
    for (const pair of (process.env.CHECK ?? "").split(",")) {
      const [day, stmt] = pair.split("=") as [string, string];
      const cash = ledgerBalance(buildPositionBook(mine, day), account, account.currency, (id) => inst.get(id)?.symbol);
      const rail = fundRailFloat(mine, day, legNarration, (id) => inst.get(id)?.kind === "mf", (id) => ["mf", "etf"].includes(inst.get(id)?.kind ?? ""));
      const diff = cash.minus(rail).minus(D(stmt));
      console.log(`${day} statement ${stmt} app ${cash.toFixed(2)} diff ${diff.toFixed(2)} (change ${diff.minus(prev).toFixed(2)}) rail ${rail.toFixed(2)}`);
      prev = diff;
    }
    exec.close();
  });
});
