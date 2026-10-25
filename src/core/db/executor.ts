/**
 * The only thing the core needs from the host: run SQL.
 * Rows come back as arrays in column order (what drizzle's sqlite-proxy expects).
 * Implemented by the Tauri bridge (rusqlite) in the app and by better-sqlite3 in tests.
 */
export interface Executor {
  query(sql: string, params?: unknown[]): Promise<unknown[][]>;
  execute(sql: string, params?: unknown[]): Promise<ExecResult>;
  /** Run statements atomically in one transaction. */
  batch(statements: Statement[]): Promise<void>;
}

export interface Statement {
  sql: string;
  params?: unknown[];
}

export interface ExecResult {
  changes: number;
  lastInsertRowid: number;
}
