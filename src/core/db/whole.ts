// Work that writes in several steps, each needing what the last one wrote, done whole or not at all. One batch is one
// transaction, but a transaction cannot be held open over the steps, so what each table held is read before the work's first write to
// it, and written back in one transaction when a step fails.
//
// Only the work's own writes are taken back. The caller holds what keeps every other writer of the ledger out; a price refresh
// is not kept out, and writes a few tables beside it (`SHARED`, prices): there, only the rows this work named in a write to that
// table are put back.

import { is } from "drizzle-orm";
import { getTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import { createDb, executorOf, type Db } from "./drizzle";
import type { Executor, Statement } from "./executor";
import { noteWrite, onlyReads } from "./once";
import * as schema from "./schema";

type Cell = string | number | null;
type Row = Cell[];
interface Table {
  name: string;
  columns: string[];
  /** Where the key's columns are among `columns`. */
  key: number[];
  /** Where the instrument it is about is, if it is about one. */
  instrument: number;
  /** Tables a delete here changes by itself (a foreign key "on delete set null"). */
  follows: string[];
}

const TABLES: ReadonlyMap<string, Table> = (() => {
  const configs = Object.values(schema as Record<string, unknown>).flatMap((t) => (is(t, SQLiteTable) ? [getTableConfig(t)] : []));
  return new Map(
    configs.map((c): [string, Table] => {
      const columns = c.columns.map((x) => x.name);
      const key = [...c.columns.filter((x) => x.primary), ...c.primaryKeys.flatMap((k) => k.columns)].map((x) => columns.indexOf(x.name));
      const follows = configs.flatMap((o) => (o.foreignKeys.some((f) => f.onDelete !== undefined && f.onDelete !== "no action" && getTableConfig(f.reference().foreignTable).name === c.name) ? [o.name] : []));
      return [c.name, { name: c.name, columns, key, instrument: columns.indexOf("instrument_id"), follows }];
    }),
  );
})();
const PRICES = TABLES.get("prices")!;
const SHARED: ReadonlySet<string> = new Set(["instruments", "settings", "corporate_actions", "fx_rates"]);

const q = (name: string): string => `"${name}"`;
const list = (names: readonly string[]): string => names.map(q).join(", ");
const keyOf = (t: Table, r: Row): string => JSON.stringify(t.key.map((i) => r[i]));
/** SQLite takes at most 999 values in a statement in its older builds. */
const MAX_VALUES = 900;

function writtenTable(sql: string): Table | undefined {
  const m = /^\s*(?:insert(?:\s+or\s+\w+)?\s+into|replace\s+into|update|delete\s+from)\s+"?(\w+)"?/i.exec(sql);
  return m ? TABLES.get(m[1]!) : undefined;
}

/** What the tables held before the work wrote to them, and the values its writes to each named. */
class Before {
  readonly tables = new Map<string, Promise<Row[]>>();
  readonly prices = new Map<string, Promise<Row[]>>();
  private readonly named = new Map<string, Set<unknown>>();
  private instrumentIds: Promise<Set<unknown>> | null = null;

  constructor(private readonly exec: Executor) {}

  rowsOf(t: Table): Promise<Row[]> {
    return this.exec.query(`select ${list(t.columns)} from ${q(t.name)}`) as Promise<Row[]>;
  }

  pricesOf(instrumentId: string): Promise<Row[]> {
    return this.exec.query(`select ${list(PRICES.columns)} from "prices" where "instrument_id" = ?`, [instrumentId]) as Promise<Row[]>;
  }

  names(t: Table, value: unknown): boolean {
    return this.named.get(t.name)?.has(value) === true;
  }

  /** Called before the statements run: every statement of the work waits here for what its table held to be read. */
  async writing(statements: readonly Statement[]): Promise<void> {
    for (const { sql, params = [] } of statements) {
      const t = writtenTable(sql);
      if (!t) continue;
      const named = this.named.get(t.name) ?? new Set();
      this.named.set(t.name, named);
      for (const p of params) named.add(p);
      if (t === PRICES) {
        // by instrument: there are too many prices to read them all. A new instrument has none to put back
        this.instrumentIds ??= this.exec.query(`select "id" from "instruments"`).then((rows) => new Set(rows.map((r) => r[0])));
        const ids = await this.instrumentIds;
        for (const p of new Set(params)) if (typeof p === "string" && ids.has(p) && !this.prices.has(p)) this.prices.set(p, this.pricesOf(p));
        continue;
      }
      for (const name of [t.name, ...t.follows]) if (!this.tables.has(name)) this.tables.set(name, this.rowsOf(TABLES.get(name)!));
    }
    await Promise.all([...this.tables.values(), ...this.prices.values()]);
  }
}

function* parts<T>(all: readonly T[], size: number): Generator<T[]> {
  for (let i = 0; i < all.length; i += size) yield all.slice(i, i + size);
}

function deletes(t: Table, rows: readonly Row[]): Statement[] {
  const one = `(${t.key.map((i) => `${q(t.columns[i]!)} = ?`).join(" and ")})`;
  return [...parts(rows, Math.floor(MAX_VALUES / t.key.length))].map((some) => ({ sql: `delete from ${q(t.name)} where ${some.map(() => one).join(" or ")}`, params: some.flatMap((r) => t.key.map((i) => r[i])) }));
}

function writes(t: Table, rows: readonly Row[]): Statement[] {
  const rest = t.columns.filter((_, i) => !t.key.includes(i));
  const one = `(${t.columns.map(() => "?").join(", ")})`;
  const sets = rest.map((c) => `${q(c)} = excluded.${q(c)}`).join(", ");
  return [...parts(rows, Math.floor(MAX_VALUES / t.columns.length))].map((some) => ({
    sql: `insert into ${q(t.name)} (${list(t.columns)}) values ${some.map(() => one).join(", ")} on conflict (${list(t.key.map((i) => t.columns[i]!))}) do ${sets ? `update set ${sets}` : "nothing"}`,
    params: some.flat(),
  }));
}

/** The rows that are new, those that are changed or gone (as they were), and what the changed ones are now. */
function difference(t: Table, was: readonly Row[], now: readonly Row[]): { fresh: Row[]; gone: Row[]; changed: { was: Row; now: Row }[] } {
  const by = new Map(now.map((r) => [keyOf(t, r), r]));
  const known = new Set(was.map((r) => keyOf(t, r)));
  const out = { fresh: now.filter((r) => !known.has(keyOf(t, r))), gone: [] as Row[], changed: [] as { was: Row; now: Row }[] };
  for (const r of was) {
    const n = by.get(keyOf(t, r));
    if (!n) out.gone.push(r);
    else if (JSON.stringify(n) !== JSON.stringify(r)) out.changed.push({ was: r, now: n });
  }
  return out;
}

async function putBack(exec: Executor, before: Before): Promise<void> {
  const taken: Statement[] = [];
  const back: Statement[] = [];
  for (const [name, reading] of before.tables) {
    const t = TABLES.get(name)!;
    const own = (r: Row): boolean => !SHARED.has(name) || t.key.every((i) => before.names(t, r[i])) || (t.instrument >= 0 && before.names(t, r[t.instrument]));
    const { fresh, gone, changed } = difference(t, await reading, await before.rowsOf(t));
    const mine = fresh.filter(own);
    if (name === "instruments") {
      // a price or a split stored for a holding that is not to be goes with it, whoever stored it
      const ids = mine.map((r) => r[t.key[0]!]);
      for (const some of parts(ids, MAX_VALUES)) for (const about of ["prices", "corporate_actions"]) taken.push({ sql: `delete from ${q(about)} where "instrument_id" in (${some.map(() => "?").join(", ")})`, params: some });
    }
    taken.push(...deletes(t, mine));
    back.push(...writes(t, [...gone, ...changed.map((c) => c.was)].filter(own)));
  }
  const [date, source] = [PRICES.columns.indexOf("date"), PRICES.columns.indexOf("source")];
  const priced = (r: Row): boolean => before.names(PRICES, r[date]) && before.names(PRICES, r[source]);
  for (const [id, reading] of before.prices) {
    const { fresh, gone, changed } = difference(PRICES, await reading, await before.pricesOf(id));
    taken.push(...deletes(PRICES, fresh.filter(priced)));
    back.push(...writes(PRICES, [...gone, ...changed.filter((c) => priced(c.now)).map((c) => c.was)]));
  }
  if (taken.length + back.length === 0) return;
  // the rows name each other: checked once all of them are back
  await exec.batch([{ sql: "PRAGMA defer_foreign_keys = ON" }, ...taken, ...back]);
  noteWrite();
}

/** Runs `work` with a database whose writes are taken back when it throws; what it threw is thrown on. */
export async function wholeOrNothing<T>(db: Db, work: (db: Db) => Promise<T>): Promise<T> {
  const exec = executorOf(db);
  const before = new Before(exec);
  const noted = createDb({
    async query(sql, params) {
      if (!onlyReads(sql)) await before.writing([{ sql, params }]);
      return exec.query(sql, params);
    },
    async execute(sql, params) {
      await before.writing([{ sql, params }]);
      return exec.execute(sql, params);
    },
    async batch(statements) {
      await before.writing(statements);
      return exec.batch(statements);
    },
  });
  try {
    return await work(noted);
  } catch (e) {
    // the first failure is the one to tell
    await putBack(exec, before).catch(() => undefined);
    throw e;
  }
}
