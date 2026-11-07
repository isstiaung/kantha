import { drizzle } from "drizzle-orm/sqlite-proxy";
import * as schema from "./schema";
import type { Executor } from "./executor";

export function createDb(exec: Executor) {
  return drizzle(
    async (sql, params, method) => {
      if (method === "run") {
        await exec.execute(sql, params);
        return { rows: [] };
      }
      const rows = await exec.query(sql, params);
      // drizzle checks `!row` for a missing single row, so return undefined, not [].
      if (method === "get") return { rows: rows[0] as unknown[] };
      return { rows };
    },
    // `db.batch([...])`: write statements in one transaction (Executor.batch); they return no rows
    async (queries) => {
      await exec.batch(queries.map((q) => ({ sql: q.sql, params: q.params })));
      return queries.map(() => ({ rows: [] }));
    },
    { schema },
  );
}

export type Db = ReturnType<typeof createDb>;
export { schema };
