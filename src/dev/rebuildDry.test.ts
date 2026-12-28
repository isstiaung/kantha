// Opt-in dry run of Settings → Rebuild from statements on a fresh in-memory database: load a saved setup, plan the statements
// folder and run it as the app does (no price fetches). Never touches the live database. Prints a summary, digit runs masked.
//   SETUP=~/Documents/statements/setup-….json (or SETUP_FROM_DB=/path/copy.sqlite) STATEMENTS=~/Documents/statements [SKIP_DIRS=dumps] [PAN=…] \
//   [OUT_DB=/path/out.sqlite] npx vitest run src/dev/rebuildDry.test.ts --reporter=verbose
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createDb } from "@/core/db/drizzle";
import { runMigrations } from "@/core/db/migrate";
import { loadMigrationsFromDisk, sqliteExecutor } from "@/core/db/testing";
import { loadSetup, parseSetup, serialiseSetup } from "@/core/decisions";
import { setupStatus } from "@/core/decisions/journal";
import { planFolder, runFolderPlan, RunPasswords } from "@/core/importers/folder";
import { withLedgerLock } from "@/core/ledgerLock";

// the depository CAS as a separate run of casParse.test.ts read it (the password never reaches this run)
vi.mock("@/core/importers/cas/nsdlCdsl", async (orig) => {
  const real = await orig<typeof import("@/core/importers/cas/nsdlCdsl")>();
  const saved = process.env.CAS_PARSED;
  if (!saved) return real;
  const { readFileSync: read } = await import("node:fs");
  const { decodeParsed } = await import("./parsedFile");
  const text = read(saved.replace(/^~/, process.env.HOME ?? ""), "utf8");
  // the statement claims its own file (a depository CAS is named …_TXN.pdf) and reads as that run read it
  const isCas = (filename: string) => /_TXN\.pdf$/i.test(filename);
  // read once per account it could go to (the reader keeps that account's holdings); keyed "institution|name|type", "" for none
  const byAccount = JSON.parse(text) as Record<string, string>;
  const parse = async (_input: unknown, opts: { account?: { institution: string; name: string; type: string } }) => {
    const key = opts.account ? `${opts.account.institution}|${opts.account.name}|${opts.account.type}` : "";
    const saved = byAccount[key];
    if (saved === undefined) throw new Error(`no saved read of the CAS for ${key}`);
    return decodeParsed(saved);
  };
  return { ...real, nsdlCdslCas: { ...real.nsdlCdslCas, detect: async (input: { filename: string }) => (isCas(input.filename) ? 1 : 0), parse } };
});
// the protected PDF opens as blank pages under the stand-in password, so nothing asks for the real one
vi.mock("@/core/importers/pdf/extract", async (orig) => {
  const real = await orig<typeof import("@/core/importers/pdf/extract")>();
  if (!process.env.CAS_PARSED) return real;
  return { ...real, extractPdfPages: async (bytes: Uint8Array, opts: { password?: string } = {}) => (opts.password === "saved-read" ? [] : real.extractPdfPages(bytes, opts as never)) };
});

const home = (p: string) => p.replace(/^~/, process.env.HOME ?? "");
const setupFile = process.env.SETUP ? home(process.env.SETUP) : undefined;
// or the setup as Rebuild saves it in its step 2, from a COPY of the live database
const setupDb = process.env.SETUP_FROM_DB ? home(process.env.SETUP_FROM_DB) : undefined;
const root = process.env.STATEMENTS ? home(process.env.STATEMENTS) : undefined;
const skip = new Set((process.env.SKIP_DIRS ?? "").split(",").filter(Boolean));
const mask = (s: string) => s.replace(/\d{6,}/g, "#");

function walk(dir: string): string[] {
  const out: string[] = [];
  for (const n of readdirSync(dir)) {
    if (n.startsWith(".")) continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) {
      if (!skip.has(relative(root!, p))) out.push(...walk(p));
    } else out.push(p);
  }
  return out;
}

describe.skipIf((!setupFile && !setupDb) || !root)("rebuild dry run", () => {
  it("loads the setup and imports the folder", async () => {
    // a fresh file (OUT_DB, which must not exist) to look at afterwards, or memory
    const exec = sqliteExecutor(process.env.OUT_DB ? home(process.env.OUT_DB) : undefined);
    await runMigrations(exec, loadMigrationsFromDisk());
    const db = createDb(exec);
    const out: string[] = [];
    let text: string;
    if (setupDb) {
      const from = sqliteExecutor(setupDb);
      await runMigrations(from, loadMigrationsFromDisk());
      text = await serialiseSetup(createDb(from));
      from.close();
    } else text = readFileSync(setupFile!, "utf8");
    const loaded = await withLedgerLock(db, () => loadSetup(db, parseSetup(text)));
    out.push(`setup: ${loaded.applied} applied, ${loaded.waiting} waiting, ${loaded.failed} failed`);
    const entries = walk(root!).map((p) => ({ path: p, relPath: relative(root!, p) }));
    const read = async (p: string) => new Uint8Array(readFileSync(p));
    // with the CAS read beforehand, any password lets the plan past its prompt (the saved read is used, not the file)
    const passwords = new RunPasswords(async () => process.env.PAN ?? (process.env.CAS_PARSED ? "saved-read" : null));
    const plan = await planFolder(db, entries, { read, passwords });
    for (const l of plan.lines) if (l.status !== "new") out.push(`  plan ${l.status}: ${l.file.relPath} ${l.detail ?? ""}`);
    const r = await runFolderPlan(db, plan.lines, { read, followUpsPerPick: process.env.FOLLOW === "pick" });
    out.push(`run: ${r.done} done, ${r.skipped} skipped, ${r.failed.length} failed${r.stopped ? `, stopped: ${r.stopped}` : ""}`);
    for (const f of r.failed) out.push(`  failed ${f.filename}: ${f.message}`);
    for (const a of r.after) out.push(`  after: ${a}`);
    const st = await setupStatus(db);
    out.push(`decisions: failed ${st.failed.length}, waiting ${st.waiting}, not needed ${st.notNeeded.length}`);
    for (const f of st.failed) out.push(`  failed: ${f.what}: ${f.message}`);
    for (const w of st.waitingFor) out.push(`  waiting for: ${JSON.stringify(w)}`);
    for (const n of st.notNeeded) out.push(`  not needed: ${n.what}`);
    console.log(mask(out.join("\n")));
    exec.close();
    expect(r.failed).toEqual([]);
  }, 1_800_000);
});
