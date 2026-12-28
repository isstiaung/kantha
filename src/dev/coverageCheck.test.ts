// Opt-in: print each account's statement coverage spans. DB_COPY=… [ACCOUNT_NAME=…] npx vitest run src/dev/coverageCheck.test.ts --reporter=verbose
import { describe, it } from "vitest";
import { createDb } from "@/core/db/drizzle";
import { sqliteExecutor } from "@/core/db/testing";
import * as repo from "@/core/repo";
import { loadStatementCoverage } from "@/core/transfers";
const file = process.env.DB_COPY;
describe.skipIf(!file)("coverage", () => {
  it("prints", async () => {
    const exec = sqliteExecutor(file!);
    const db = createDb(exec);
    const cov = await loadStatementCoverage(db);
    for (const a of await repo.listAccounts(db)) if (!process.env.ACCOUNT_NAME || a.name === process.env.ACCOUNT_NAME) console.log(`${a.institution} · ${a.name}: ${(cov.get(a.id) ?? []).map((s) => `${s.from}..${s.to}`).join(", ")}`);
    exec.close();
  });
});
