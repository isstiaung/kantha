// Browser-preview Executor: sql.js (SQLite compiled to wasm), in-memory, lost on reload.
// Exists so the UI can be developed and screenshot-tested outside Tauri.
import initSqlJs, { type Database, type SqlValue } from "sql.js";
import wasmUrl from "sql.js/dist/sql-wasm.wasm?url";
import type { ExecResult, Executor, Statement } from "@/core/db/executor";

function toParam(v: unknown): SqlValue {
  if (v === undefined || v === null) return null;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "number" || typeof v === "string") return v;
  if (typeof v === "bigint") return Number(v);
  if (v instanceof Uint8Array) return v;
  if (v instanceof Date) return v.toISOString();
  return JSON.stringify(v);
}

export async function createBrowserExecutor(): Promise<Executor> {
  const SQL = await initSqlJs({ locateFile: () => wasmUrl });
  const db: Database = new SQL.Database();
  db.run("PRAGMA foreign_keys = ON");

  const query = (sql: string, params?: unknown[]): unknown[][] => {
    const res = db.exec(sql, (params ?? []).map(toParam));
    return res[0]?.values ?? [];
  };
  const execute = (sql: string, params?: unknown[]): ExecResult => {
    db.run(sql, (params ?? []).map(toParam));
    const changes = db.getRowsModified();
    const last = db.exec("SELECT last_insert_rowid()")[0]?.values[0]?.[0];
    return { changes, lastInsertRowid: typeof last === "number" ? last : 0 };
  };

  return {
    async query(sql, params) {
      return query(sql, params);
    },
    async execute(sql, params) {
      return execute(sql, params);
    },
    async batch(statements: Statement[]) {
      db.run("BEGIN");
      try {
        for (const s of statements) execute(s.sql, s.params);
        db.run("COMMIT");
      } catch (e) {
        db.run("ROLLBACK");
        throw e;
      }
    },
  };
}
