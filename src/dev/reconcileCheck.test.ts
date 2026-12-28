// Opt-in: run the Reconcile page's checks over a COPY of a real database and print what they flag (digits masked).
//   DB_COPY=/path/to/copy.sqlite [AS_OF=YYYY-MM-DD] npx vitest run src/dev/reconcileCheck.test.ts --reporter=verbose
import { describe, expect, it } from "vitest";
import { sqliteExecutor } from "@/core/db/testing";
import { createDb } from "@/core/db/drizzle";
import { buildPositionBook } from "@/core/engine/positions";
import { today } from "@/core/model/dates";
import { dataHealth, reconcileAccounts } from "@/core/reconcile";
import * as repo from "@/core/repo";

const file = process.env.DB_COPY;
const mask = (s: string) => s.replace(/\d{5,}/g, "#");
describe.skipIf(!file)("reconcile on a db copy", () => {
  it("prints accounts, health issues and positions", async () => {
    const exec = sqliteExecutor(file!);
    const db = createDb(exec);
    const asOf = process.env.AS_OF ?? today();
    const out: string[] = [`as of ${asOf}`];
    for (const r of await reconcileAccounts(db, asOf)) {
      const { lines, transactionsAfter, ...rest } = r as unknown as { lines: unknown[]; transactionsAfter: unknown[] };
      out.push(mask(`account ${JSON.stringify(rest)} txnsAfter=${transactionsAfter?.length ?? 0}`));
      for (const l of lines ?? []) out.push(mask(`    ${JSON.stringify(l)}`));
    }
    const issues = await dataHealth(db, asOf);
    out.push(`health issues: ${issues.length}`);
    for (const i of issues) out.push(mask(`    [${i.severity}] ${i.kind}: ${i.title}${i.detail ? ` — ${i.detail}` : ""}`));
    const txns = await repo.allTransactions(db);
    const instruments = new Map((await repo.listInstruments(db)).map((i) => [i.id, i]));
    const book = buildPositionBook(txns, asOf);
    out.push("positions:");
    for (const p of book.positions()) {
      if (p.instrumentId === null) out.push(`    cash ${p.currency} ${p.quantity.toFixed(2)}`);
      else {
        const inst = instruments.get(p.instrumentId);
        out.push(mask(`    ${(inst?.name ?? p.instrumentId).padEnd(28)} qty ${p.quantity.toFixed()} cost ${p.costNative.toFixed()} realised ${p.realizedNative.toFixed()} lots ${p.lots.length} terms ${JSON.stringify(inst?.identifiers ?? {})}`));
      }
    }
    for (const w of book.warnings ?? []) out.push(mask(`    warn: ${typeof w === "string" ? w : JSON.stringify(w)}`));
    console.log(out.join("\n"));
    exec.close();
    expect(true).toBe(true);
  });
});
