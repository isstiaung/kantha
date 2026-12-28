// Opt-in: run the steps that follow every import (link, create other sides, drop disproved ones) on a COPY of the database
// and say what they would do. The copy is changed; the real database is never opened.
//   DB_COPY=/path/copy.sqlite ACCOUNT="Institution · Account" [AFTER_OUT=/path/out.txt] npx vitest run src/dev/afterImportCheck.test.ts
import { writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createDb } from "@/core/db/drizzle";
import { sqliteExecutor } from "@/core/db/testing";
import { afterImport } from "@/core/importers/afterImport";
import * as repo from "@/core/repo";
import { dropMirrorsDisprovedByStatements, suggestMirrors } from "@/core/transfers";

const copy = process.env.DB_COPY;

describe.skipIf(!copy || !process.env.ACCOUNT)("what the steps after an import would do", () => {
  it("runs them on the copy", async () => {
    const exec = sqliteExecutor(copy);
    const db = createDb(exec);
    const account = (await repo.listAccounts(db)).find((a) => `${a.institution} · ${a.name}` === process.env.ACCOUNT);
    expect(account).toBeDefined();
    const line = (m: Awaited<ReturnType<typeof suggestMirrors>>[number]) => `${m.leg.tradeDate} ${m.leg.amount.toFixed()} ${m.fromAccount.institution} -> ${m.toAccount.institution}${m.paysForFunds ? " (pays for funds)" : ""}`;
    const out = [`other sides to create: ${(await suggestMirrors(db)).map(line).join("; ") || "none"}`];
    out.push(`dropped as disproved: ${await dropMirrorsDisprovedByStatements(db)}`);
    const r = await afterImport(db, { accountId: account!.id });
    out.push(`after import: ${r.lines.join(" | ") || "nothing"}`);
    out.push(`dropped as disproved afterwards: ${await dropMirrorsDisprovedByStatements(db)}`);
    out.push(`still to create: ${(await suggestMirrors(db)).map(line).join("; ") || "none"}`);
    const marked = (await repo.allTransactions(db)).filter((t) => (t.raw as Record<string, unknown> | null)?.paysForFunds === true);
    out.push(`marked as paying for funds: ${marked.map((t) => `${t.tradeDate} ${t.amount.toFixed()}`).sort().join("; ") || "none"}`);
    exec.close();
    const text = out.join("\n") + "\n";
    if (process.env.AFTER_OUT) writeFileSync(process.env.AFTER_OUT, text);
    else console.log(text);
  }, 600_000);
});
