// Opt-in: say what one new statement file would add to an account, read as the folder import reads it, against a COPY of the
// database. Nothing is written but the report. For checking a download before it is imported.
//   DB_COPY=/path/copy.sqlite FILE=~/Documents/statements/… ACCOUNT="Institution · Account" [STATEMENT_PASSWORD=…] [PREVIEW_OUT=/path/out.txt] \
//   npx vitest run src/dev/previewImport.test.ts
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { createDb } from "@/core/db/drizzle";
import { sqliteExecutor } from "@/core/db/testing";
import { RunPasswords, scanFile } from "@/core/importers/folder";
import { closingOf, freshRows, readStatement } from "@/core/importers/statementImport";
import * as repo from "@/core/repo";

const home = (p: string) => p.replace(/^~/, process.env.HOME ?? "");
const copy = process.env.DB_COPY ? home(process.env.DB_COPY) : undefined;
const file = process.env.FILE ? home(process.env.FILE) : undefined;

describe.skipIf(!copy || !file)("preview of one import", () => {
  it("reads the file and says what is new", async () => {
    const exec = sqliteExecutor(copy);
    const db = createDb(exec);
    const accounts = await repo.listAccounts(db);
    const account = accounts.find((a) => `${a.institution} · ${a.name}` === process.env.ACCOUNT);
    const out: string[] = [];
    let asked = false;
    const io = {
      read: async (p: string) => new Uint8Array(readFileSync(p)),
      passwords: new RunPasswords(async () => (asked ? null : ((asked = true), process.env.STATEMENT_PASSWORD ?? null))),
    };
    const read = await scanFile({ path: file!, relPath: file!.split("/").slice(-2).join("/") }, io, await repo.listImportPresets(db), accounts);
    out.push(`reader: ${read.scanned.reader ? `${read.scanned.reader.kind} ${read.scanned.reader.id}` : `none (${read.scanned.problem})`}`);
    if (!account) out.push(`no account called "${process.env.ACCOUNT}"`);
    if (read.scanned.reader && account) {
      const r = await readStatement(read.input, read.scanned.reader, account);
      const fresh = await freshRows(db, r, account.id);
      const closing = closingOf(r);
      const span = (rows: readonly { tradeDate: string }[]) => (rows.length ? `${rows.reduce((m, x) => (x.tradeDate < m ? x.tradeDate : m), rows[0]!.tradeDate)} to ${rows.reduce((m, x) => (x.tradeDate > m ? x.tradeDate : m), rows[0]!.tradeDate)}` : "none");
      out.push(`rows read: ${r.rows.length} (${span(r.rows)}); errors: ${r.errors.length}`);
      out.push(`new to the account: ${fresh.length} (${span(fresh)})`);
      const byType = new Map<string, number>();
      for (const x of fresh) byType.set(x.type, (byType.get(x.type) ?? 0) + 1);
      out.push(`new by type: ${[...byType].map(([t, n]) => `${t} ${n}`).join(", ") || "none"}`);
      if (closing) out.push(`closing balance: ${closing.balance.toFixed()} on ${closing.date}`);
      if (r.parsed?.period) out.push(`period printed: ${r.parsed.period.from} to ${r.parsed.period.to}`);
      for (const w of r.parsed?.warnings ?? []) out.push(`warning: ${w.replace(/\d{6,}/g, "#")}`);
      for (const e of r.errors.slice(0, 5)) out.push(`error: ${JSON.stringify(e).replace(/\d{6,}/g, "#").slice(0, 200)}`);
    }
    exec.close();
    const text = out.join("\n") + "\n";
    if (process.env.PREVIEW_OUT) writeFileSync(home(process.env.PREVIEW_OUT), text);
    else console.log(text);
    expect(out.length).toBeGreaterThan(0);
  }, 300_000);
});
