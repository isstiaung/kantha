import { drizzle } from "drizzle-orm/sqlite-proxy";
import * as schema from "./schema";
import type { Executor } from "./executor";
import { noteWrite, onlyReads } from "./once";

/** A write: what was kept is forgotten as it starts, and again once it is done, for a read that ran beside it (`once`). */
async function written<T>(write: () => Promise<T>): Promise<T> {
  noteWrite();
  try {
    return await write();
  } finally {
    noteWrite();
  }
}

const executors = new WeakMap<object, Executor>();

/** What a database made by `createDb` runs its SQL with. */
export function executorOf(db: Db): Executor {
  const exec = executors.get(db);
  if (!exec) throw new Error("a database not made by createDb");
  return exec;
}

export function createDb(exec: Executor) {
  const db = drizzle(
    async (sql, params, method) => {
      if (method === "run") {
        await written(() => exec.execute(sql, params));
        return { rows: [] };
      }
      const rows = await (onlyReads(sql) ? exec.query(sql, params) : written(() => exec.query(sql, params)));
      // drizzle checks `!row` for a missing single row, so return undefined, not [].
      if (method === "get") return { rows: rows[0] as unknown[] };
      return { rows };
    },
    // `db.batch([...])`: write statements in one transaction (Executor.batch); they return no rows
    async (queries) => {
      await written(() => exec.batch(queries.map((q) => ({ sql: q.sql, params: q.params }))));
      return queries.map(() => ({ rows: [] }));
    },
    { schema },
  );
  executors.set(db, exec);
  return db;
}

export type Db = ReturnType<typeof createDb>;
export { schema };
