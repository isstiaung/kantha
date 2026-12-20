// Opt-in: read every statement file that is already imported again, with the readers as they are now, and compare with what
// the database holds for that import. A reader change that alters how an old file reads shows here as rows that would come in
// as new, or stored rows the file no longer yields. The folder import's plan cannot say this: it knows an imported file by
// its bytes and does not read it again. Works on a COPY of the database; nothing is written anywhere but the report.
//   DB_COPY=/path/copy.sqlite STATEMENTS=~/Documents/statements [STATEMENT_PASSWORDS="one\ntwo"] [REREAD_OUT=/path/report.txt] \
//   npx vitest run src/dev/rereadCheck.test.ts
// `scripts/reread-check.sh` makes the copy, asks for the passwords without echo and prints the report.
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createDb } from "@/core/db/drizzle";
import { transactions } from "@/core/db/schema";
import { sqliteExecutor } from "@/core/db/testing";
import { isStatementPath, RunPasswords, scanFile } from "@/core/importers/folder";
import { hashRows, legacyHashRows } from "@/core/importers/hash";
import { freshRows, readStatement } from "@/core/importers/statementImport";
import * as repo from "@/core/repo";
import { writtenByApp } from "@/core/transfers/coverage";

const home = (p: string) => p.replace(/^~/, process.env.HOME ?? "");
const copy = process.env.DB_COPY ? home(process.env.DB_COPY) : undefined;
const root = process.env.STATEMENTS ? home(process.env.STATEMENTS) : undefined;
const passwords = (process.env.STATEMENT_PASSWORDS ?? "").split("\n").filter((p) => p !== "");
const mask = (s: string) => s.replace(/[A-Za-z]*\d{4,}[A-Za-z0-9]*/g, "#");

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const n of readdirSync(dir)) {
    if (n.startsWith(".")) continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

describe.skipIf(!copy || !root)("re-read check", () => {
  it("reads every imported file again and compares it with the database", async () => {
    const exec = sqliteExecutor(copy);
    const db = createDb(exec);
    const accounts = await repo.listAccounts(db);
    const byId = new Map(accounts.map((a) => [a.id, a]));
    const batches = (await repo.listImportBatches(db)).filter((b) => b.sha256 && b.accountId);
    const saved = await repo.listImportPresets(db);
    // each protected file is tried with every password given, in turn
    const tried = new Map<string, number>();
    const io = {
      read: async (path: string) => new Uint8Array(readFileSync(path)),
      passwords: new RunPasswords(async (filename) => {
        const k = tried.get(filename) ?? 0;
        tried.set(filename, k + 1);
        return passwords[k] ?? null;
      }),
    };
    const out: string[] = [];
    const tally = { same: 0, differs: 0, unread: 0, notImported: 0 };
    const entries = walk(root!).map((path) => ({ path, relPath: relative(root!, path) })).filter((e) => isStatementPath(e.relPath)).sort((a, b) => a.relPath.localeCompare(b.relPath));
    for (const entry of entries) {
      const read = await scanFile(entry, io, saved, accounts);
      const mine = batches.filter((b) => b.sha256 === read.scanned.sha256);
      if (mine.length === 0) {
        tally.notImported++;
        continue;
      }
      if (!read.scanned.reader) {
        tally.unread++;
        out.push(`NOT READ  ${mask(entry.relPath)}: ${mask(read.scanned.problem ?? "no reader")} (imported ${mine.length} time(s), perhaps with the column mapper)`);
        continue;
      }
      for (const batch of mine) {
        const account = byId.get(batch.accountId!);
        if (!account) continue;
        const label = `${mask(entry.relPath)} → ${account.institution} · ${account.name}`;
        try {
          const r = await readStatement(read.input, read.scanned.reader, account);
          const fresh = await freshRows(db, r, account.id);
          const now = new Set([...(await hashRows(r.source, account.id, r.rows)), ...(await legacyHashRows(r.source, account.id, r.rows)).flat()]);
          const stored = (await db.select().from(transactions).where(eq(transactions.importBatchId, batch.id))).filter((t) => t.sourceRowHash && !writtenByApp(t) && t.type !== "OPENING_BALANCE");
          const lost = stored.filter((t) => !now.has(t.sourceRowHash!));
          if (fresh.length === 0 && lost.length === 0) {
            tally.same++;
            out.push(`same      ${label}: ${r.rows.length} rows read, ${stored.length} stored under this import`);
          } else {
            tally.differs++;
            out.push(`DIFFERS   ${label}: ${r.rows.length} rows read, ${fresh.length} would come in as new, ${lost.length} of ${stored.length} stored rows no longer read`);
            for (const x of fresh.slice(0, 4)) out.push(`            new now:  ${x.tradeDate} ${x.amount.toFixed()} ${mask(x.narration ?? "").slice(0, 110)}`);
            for (const t of lost.slice(0, 4)) out.push(`            stored:   ${t.tradeDate} ${t.amount.toFixed()} ${mask(t.narration ?? "").slice(0, 110)}`);
          }
        } catch (e) {
          tally.unread++;
          out.push(`NOT READ  ${label}: ${mask(e instanceof Error ? e.message : String(e))}`);
        }
      }
    }
    exec.close();
    const head = `re-read check: ${tally.same} the same, ${tally.differs} differ, ${tally.unread} not read, ${tally.notImported} files in the folder not imported`;
    const text = [head, ...out].join("\n") + "\n";
    if (process.env.REREAD_OUT) writeFileSync(home(process.env.REREAD_OUT), text);
    else console.log(text);
    expect(entries.length).toBeGreaterThan(0);
  }, 1_800_000);
});
