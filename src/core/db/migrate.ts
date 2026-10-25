import type { Executor } from "./executor";

export interface Migration {
  /** drizzle-kit tag, e.g. "0000_initial" — applied in array order. */
  tag: string;
  sql: string;
}

const BREAKPOINT = "--> statement-breakpoint";

/** One in-flight run per executor: two callers at once would both read "pending" and both apply. */
const inFlight = new WeakMap<Executor, Promise<string[]>>();

/** Apply pending drizzle-kit migrations. Idempotent; records applied tags. Concurrent calls share one run. */
export function runMigrations(exec: Executor, migrations: Migration[]): Promise<string[]> {
  const running = inFlight.get(exec);
  if (running) return running;
  const p = applyPending(exec, migrations).finally(() => {
    if (inFlight.get(exec) === p) inFlight.delete(exec);
  });
  inFlight.set(exec, p);
  return p;
}

async function applyPending(exec: Executor, migrations: Migration[]): Promise<string[]> {
  await exec.execute(
    "CREATE TABLE IF NOT EXISTS _migrations (tag TEXT PRIMARY KEY, applied_at TEXT NOT NULL)",
  );
  const done = new Set((await exec.query("SELECT tag FROM _migrations")).map((r) => String(r[0])));
  const applied: string[] = [];
  for (const m of migrations) {
    if (done.has(m.tag)) continue;
    const statements = m.sql
      .split(BREAKPOINT)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((sql) => ({ sql }));
    statements.push({
      sql: "INSERT INTO _migrations (tag, applied_at) VALUES (?, ?)",
      params: [m.tag, new Date().toISOString()],
    } as { sql: string; params?: unknown[] });
    await exec.batch(statements);
    applied.push(m.tag);
  }
  return applied;
}
