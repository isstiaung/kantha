// Opt-in: plan one folder against a COPY of the database and, with RUN=1, import the plan's new lines into the copy, the way
// the app's "Import a folder" does. Prints each plan line (reader, account, status) and what the run did. Mutates the copy only.
//   DB_COPY=/path/copy.sqlite FOLDER=~/Documents/statements/banks [RUN=1] npx vitest run src/dev/folderDryRun.test.ts --silent=false
// With DUMPS=1 the folder holds masked page dumps (`*.pages.json`, src/dev/dumpInput.ts) in place of the statements: each is read
// as the PDF it was dumped from, so protected statements can be tried without their passwords.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it } from "vitest";
import { createDb } from "@/core/db/drizzle";
import { runMigrations } from "@/core/db/migrate";
import { loadMigrationsFromDisk, sqliteExecutor } from "@/core/db/testing";
import { planFolder, RunPasswords, runFolderPlan } from "@/core/importers/folder";
import { dumpsUnder, inputFromDump } from "./dumpInput";

const home = (p: string) => p.replace(/^~/, process.env.HOME ?? "");
const copy = process.env.DB_COPY ? home(process.env.DB_COPY) : undefined;
const folder = process.env.FOLDER ? home(process.env.FOLDER) : undefined;
const mask = (s: string) => s.replace(/\d{6,}/g, "#");

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const n of readdirSync(dir).sort()) {
    if (n.startsWith(".")) continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) out.push(...walk(p));
    else out.push(p);
  }
  return out;
}

describe.skipIf(!copy || !folder)("folder dry run", () => {
  it("plans the folder and imports it into the copy", async () => {
    const exec = sqliteExecutor(copy);
    await runMigrations(exec, loadMigrationsFromDisk());
    const db = createDb(exec);
    const dumps = process.env.DUMPS === "1";
    const read = async (p: string) => (dumps ? inputFromDump(p).bytes : new Uint8Array(readFileSync(p)));
    // the root is the folder's parent's parent, so a file's place ("banks/jupiter/…") reads as it does from the statements folder
    // (a folder of dumps sits one level down: ".../dumps/cards" reads as "cards/…")
    const root = join(folder!, "..", ...(process.env.DUMPS === "1" ? [] : [".."]));
    const paths = dumps ? dumpsUnder(folder!) : walk(folder!);
    const plan = await planFolder(db, paths.map((p) => ({ path: p, relPath: relative(root, p).replace(/\.pages\.json$/, ".pdf") })), { read, passwords: new RunPasswords(async () => null) });
    const out: string[] = [];
    for (const l of plan.lines) {
      const t = l.target;
      const account = t.kind === "existing" || t.kind === "new" ? `${t.kind} ${t.account.institution} · ${t.account.name} (${t.account.type}; ${t.by})` : t.kind === "none" ? `none: ${t.reason}` : `skip: ${t.by}`;
      out.push(mask(`${l.file.relPath} | reader ${l.file.reader ? `${l.file.reader.kind} ${l.file.reader.id}` : `none (${l.file.problem})`} | ${account} | ${l.status}: ${l.detail}${l.warnings?.length ? ` | warnings: ${l.warnings.join("; ")}` : ""}`));
    }
    if (process.env.RUN) {
      const result = await runFolderPlan(db, plan.lines.filter((l) => l.status === "new"), { read, onLine: (_id, state, text) => { if (state !== "running") out.push(mask(`  ${state}: ${text}`)); } });
      out.push(`done ${result.done}, skipped ${result.skipped}, failed ${result.failed.length}; accounts created: ${result.accountsCreated.join(", ") || "none"}`);
      for (const f of result.failed) out.push(mask(`  failed ${f.filename}: ${f.message}`));
      for (const a of result.after) out.push(mask(`  after: ${a}`));
    }
    console.log(out.join("\n"));
    exec.close();
    expect(plan.files.length).toBeGreaterThan(0);
  }, 600_000);
});
