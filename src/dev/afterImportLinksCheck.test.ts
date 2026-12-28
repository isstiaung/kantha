// Opt-in: run the after-import transfer step (as Import a folder does after its files) on a COPY of a real database, then print
// the links, suggestions and other sides touching an institution. Mutates the copy only.
//   DB_COPY=/path/copy.sqlite INSTITUTION=… npx vitest run src/dev/afterImportLinksCheck.test.ts --silent=false
import { describe, it } from "vitest";
import { createDb } from "@/core/db/drizzle";
import { runMigrations } from "@/core/db/migrate";
import { loadMigrationsFromDisk, sqliteExecutor } from "@/core/db/testing";
import { afterImport } from "@/core/importers/afterImport";
import * as repo from "@/core/repo";
import { listTransferLinks, suggestMirrors, suggestTransfers } from "@/core/transfers";
import { settleRemittances } from "@/core/transfers/remittances";

const file = process.env.DB_COPY;
const institution = process.env.INSTITUTION ?? "";
describe.skipIf(!file)("after-import transfer step on a copy", () => {
  it("prints", async () => {
    const exec = sqliteExecutor(file!);
    await runMigrations(exec, loadMigrationsFromDisk());
    const db = createDb(exec);
    const accounts = await repo.listAccounts(db);
    const name = new Map(accounts.map((a) => [a.id, `${a.institution} · ${a.name}`]));
    const touches = (...ids: string[]) => ids.some((id) => accounts.find((a) => a.id === id)?.institution.startsWith(institution));
    const out: string[] = [];
    out.push(...(await settleRemittances(db)).lines);
    const any = accounts.find((a) => a.institution.startsWith(institution)) ?? accounts[0]!;
    const r = await afterImport(db, { accountId: any.id });
    out.push(`afterImport: linked ${r.linked}, created ${r.created}, pairs left ${r.pairsLeft}`);
    for (const l of await listTransferLinks(db)) if (touches(l.out.accountId, l.in.accountId)) out.push(`link ${l.out.tradeDate} ${name.get(l.out.accountId)} ${l.out.amount.toFixed()} ${l.out.currency} "${l.out.narration}" → ${l.in.tradeDate} ${name.get(l.in.accountId)} ${l.in.amount.toFixed()} ${l.in.currency} (${l.link.confidence})`);
    for (const s of await suggestTransfers(db)) if (touches(s.from.accountId, s.to.accountId)) out.push(`suggest ${s.from.tradeDate} ${name.get(s.from.accountId)} ${s.from.amount.toFixed()} → ${s.to.tradeDate} ${name.get(s.to.accountId)} ${s.to.amount.toFixed()} ${s.to.currency} ${s.confidence}`);
    for (const m of await suggestMirrors(db)) if (touches(m.toAccount.id)) out.push(`mirror offered ${m.leg.tradeDate} ${m.leg.amount.toFixed()} → ${name.get(m.toAccount.id)}`);
    const mirrors = (await repo.allTransactions(db)).filter((t) => touches(t.accountId) && (t.raw as Record<string, unknown> | null)?.mirrorOf);
    for (const t of mirrors) out.push(`app-written other side ${t.tradeDate} ${name.get(t.accountId)} ${t.amount.toFixed()} ${t.currency}`);
    console.log(out.join("\n"));
    exec.close();
  }, 600_000);
});
