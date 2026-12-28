// Node-only test harness: better-sqlite3 behind the same Executor contract the app uses.
import Database from "better-sqlite3";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Executor, Statement } from "./executor";
import { createDb, type Db } from "./drizzle";
import { runMigrations, type Migration } from "./migrate";
import { freezeKeptReads, noteWrite } from "./once";

freezeKeptReads(true);

export function sqliteExecutor(path = ":memory:"): Executor & { close(): void } {
  const db = new Database(path);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  const run = (sql: string, params: unknown[] = []) => {
    const stmt = db.prepare(sql);
    if (stmt.reader) {
      stmt.raw(true);
      return { rows: stmt.all(...params) as unknown[][], changes: 0, lastInsertRowid: 0 };
    }
    const info = stmt.run(...params);
    return { rows: [], changes: info.changes, lastInsertRowid: Number(info.lastInsertRowid) };
  };
  return {
    async query(sql, params) {
      return run(sql, params).rows;
    },
    async execute(sql, params) {
      noteWrite(); // a test may write past drizzle
      const r = run(sql, params);
      return { changes: r.changes, lastInsertRowid: r.lastInsertRowid };
    },
    async batch(statements: Statement[]) {
      noteWrite();
      db.transaction(() => {
        for (const s of statements) run(s.sql, s.params);
      })();
    },
    close: () => db.close(),
  };
}

export function loadMigrationsFromDisk(dir = join(process.cwd(), "drizzle")): Migration[] {
  const journal = JSON.parse(readFileSync(join(dir, "meta", "_journal.json"), "utf8")) as {
    entries: { tag: string }[];
  };
  return journal.entries.map((e) => ({ tag: e.tag, sql: readFileSync(join(dir, `${e.tag}.sql`), "utf8") }));
}

/** Fresh in-memory DB with all migrations applied. */
export async function testDb() {
  const exec = sqliteExecutor();
  await runMigrations(exec, loadMigrationsFromDisk());
  return { exec, db: createDb(exec), close: exec.close };
}

/** The same database until its `n`th write from now; after that every call waits for ever, as when the app is force quit. */
export function closingAt(exec: Executor, n: number): { db: Db; closed: Promise<void>; writes: () => number } {
  let left = n;
  let made = 0;
  let close!: () => void;
  const closed = new Promise<void>((r) => (close = r));
  const never = new Promise<never>(() => undefined);
  const alive = () => left > 0;
  const gone = () => (close(), never);
  const write = <T>(run: () => Promise<T>): Promise<T> => {
    if (!alive()) return gone();
    left -= 1;
    made += 1;
    return run();
  };
  const reads = (sql: string) => /^\s*(select|with|pragma)/i.test(sql);
  const db = createDb({
    query: (sql, params) => (!alive() ? gone() : reads(sql) ? exec.query(sql, params) : write(() => exec.query(sql, params))),
    execute: (sql, params) => write(() => exec.execute(sql, params)),
    batch: (statements) => write(() => exec.batch(statements)),
  });
  return { db, closed, writes: () => made };
}
