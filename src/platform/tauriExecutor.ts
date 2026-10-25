import { invoke } from "@tauri-apps/api/core";
import type { ExecResult, Executor } from "@/core/db/executor";

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);

/**
 * Normalise a JS value into something `invoke` can serialise and the Rust side
 * maps sensibly (see `to_sql` in src-tauri/src/db.rs):
 * null -> NULL, boolean -> 0/1, integer -> INTEGER, other number -> REAL,
 * string -> TEXT, array/object -> TEXT (JSON).
 */
function toParam(value: unknown): unknown {
  if (value === undefined) return null;
  if (typeof value === "bigint") {
    return value >= MIN_SAFE && value <= MAX_SAFE ? Number(value) : value.toString();
  }
  if (value instanceof Date) return value.toISOString();
  return value;
}

function toParams(params: readonly unknown[] | undefined): unknown[] {
  return (params ?? []).map(toParam);
}

/** `Executor` backed by the rusqlite commands in src-tauri/src/db.rs. */
export const tauriExecutor: Executor = {
  query(sql, params) {
    return invoke<unknown[][]>("db_query", { sql, params: toParams(params) });
  },
  execute(sql, params) {
    return invoke<ExecResult>("db_execute", { sql, params: toParams(params) });
  },
  batch(statements) {
    return invoke<void>("db_batch", {
      statements: statements.map((s) => ({ sql: s.sql, params: toParams(s.params) })),
    });
  },
};
