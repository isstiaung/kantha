// A decision that writes in several steps, each needing what the last one wrote, is applied whole or not at all. One batch is one
// transaction, but a transaction cannot be held open over the steps, so each row the decision writes is noted as it was, in the
// same transaction as the write (`decision_undo`). A step that fails has the notes taken back, last first; an app that
// closed in the middle has them on the disk, and takes them back on the next open.
//
// Only the decision's own writes are noted: triggers of this connection do it, and only within a batch that names the decision
// (`undoing`). A price refresh writes a few tables beside it, and what it writes stays.

import { is } from "drizzle-orm";
import { getTableConfig, SQLiteTable } from "drizzle-orm/sqlite-core";
import { t } from "@/strings";
import { createDb, executorOf, type Db } from "./drizzle";
import type { Executor, Statement } from "./executor";
import { noteWrite, onlyReads } from "./once";
import * as schema from "./schema";

type Cells = Record<string, string | number | null>;

const UNDO = getTableConfig(schema.decisionUndo).name;
const TABLES: readonly { name: string; columns: string[]; key: string[] }[] = Object.values(schema as Record<string, unknown>)
  .flatMap((x) => (is(x, SQLiteTable) ? [getTableConfig(x)] : []))
  .filter((c) => c.name !== UNDO)
  .map((c) => ({ name: c.name, columns: c.columns.map((x) => x.name), key: [...c.columns.filter((x) => x.primary), ...c.primaryKeys.flatMap((k) => k.columns)].map((x) => x.name) }));
const keyOf = new Map(TABLES.map((x) => [x.name, x.key]));

const q = (name: string): string => `"${name}"`;
const cells = (row: "old" | "new", columns: readonly string[]): string => `json_object(${columns.map((c) => `'${c}', ${row}.${q(c)}`).join(", ")})`;

/** Of this connection alone (TEMP): the data file has none of it, and an app that opens again starts with no decision under way. */
const NOTING: readonly Statement[] = [
  "create temp table if not exists undoing (decision text not null)",
  ...TABLES.flatMap(({ name, columns, key }) => {
    const note = (when: "insert" | "update" | "delete", was: string, now: string) =>
      `create temp trigger if not exists ${q(`undo_${when}_${name}`)} after ${when} on main.${q(name)} when exists (select 1 from undoing) begin ` +
      `insert into ${UNDO} (decision_id, kind, table_name, was, now) select decision, '${when}', '${name}', was, now from (select decision, ${was} as was, ${now} as now from undoing) where was is not now; end`;
    return [note("insert", "null", cells("new", key)), note("update", cells("old", columns), cells("new", columns)), note("delete", cells("old", columns), "null")];
  }),
].map((sql) => ({ sql }));

async function noteWrites(exec: Executor): Promise<void> {
  const [row] = await exec.query("select count(*) from sqlite_temp_master where name like 'undo%'");
  if (Number(row?.[0]) < NOTING.length) await exec.batch([...NOTING]);
}

/** A database whose every write is noted as the decision's. */
function noting(exec: Executor, decisionId: string): Db {
  const batch = (statements: readonly Statement[]) => exec.batch([{ sql: "insert into undoing (decision) values (?)", params: [decisionId] }, ...statements, { sql: "delete from undoing" }]);
  return createDb({
    async query(sql, params) {
      if (!onlyReads(sql)) throw new Error("a decision's write returns no rows");
      return exec.query(sql, params);
    },
    async execute(sql, params) {
      await batch([{ sql, params }]);
      return { changes: 0, lastInsertRowid: 0 };
    },
    batch,
  });
}

const where = (key: readonly string[]): string => key.map((k) => `${q(k)} = ?`).join(" and ");

/** What puts one row back as it was. */
function putBack(kind: string, table: string, was: Cells | null, now: Cells | null): Statement[] {
  const key = keyOf.get(table)!;
  if (kind === "insert") {
    const row = { sql: `delete from ${q(table)} where ${where(key)}`, params: key.map((k) => now![k]) };
    // a price or a split stored for a holding that is not to be goes with it, whoever stored it
    return table === "instruments" ? [...["prices", "corporate_actions"].map((about) => ({ sql: `delete from ${q(about)} where "instrument_id" = ?`, params: [now!.id] })), row] : [row];
  }
  if (kind === "update") {
    // only what this write changed: a price refresh may have set something else on the row since
    const changed = Object.keys(was!).filter((c) => was![c] !== now![c]);
    return [{ sql: `update ${q(table)} set ${changed.map((c) => `${q(c)} = ?`).join(", ")} where ${where(key)}`, params: [...changed.map((c) => was![c]), ...key.map((k) => now![k])] }];
  }
  const columns = Object.keys(was!);
  const sets = columns.filter((c) => !key.includes(c)).map((c) => `${q(c)} = excluded.${q(c)}`);
  return [{ sql: `insert into ${q(table)} (${columns.map(q).join(", ")}) values (${columns.map(() => "?").join(", ")}) on conflict (${key.map(q).join(", ")}) do ${sets.length ? `update set ${sets.join(", ")}` : "nothing"}`, params: columns.map((c) => was![c]) }];
}

/** Takes back all the decision wrote, last first, and does `then` in the same transaction. */
async function takeBack(exec: Executor, decisionId: string, then: readonly Statement[]): Promise<void> {
  const rows = await exec.query(`select kind, table_name, was, now from ${UNDO} where decision_id = ? and table_name is not null order by id desc`, [decisionId]);
  const read = (v: unknown) => (v === null ? null : (JSON.parse(String(v)) as Cells));
  await exec.batch([
    // the rows name each other: checked once all of them are back
    { sql: "PRAGMA defer_foreign_keys = ON" },
    ...rows.flatMap(([kind, table, was, now]) => putBack(String(kind), String(table), read(was), read(now))),
    { sql: `delete from ${UNDO} where decision_id = ? and table_name is not null`, params: [decisionId] },
    ...then,
  ]);
  noteWrite();
}

/** What this run of the app knows of its decisions. */
interface Known {
  /** Being applied now: what they wrote is not left over. */
  underWay: Set<string>;
  /** Failed, and not taken back yet: what ends each in the journal once it is. */
  ends: Map<string, readonly Statement[]>;
  turn: Promise<unknown>;
}
const known = new WeakMap<Executor, Known>();
const knownOf = (exec: Executor): Known => known.get(exec) ?? known.set(exec, { underWay: new Set(), ends: new Map(), turn: Promise.resolve() }).get(exec)!;

/**
 * Takes back what is left of the decisions that were cut short: the app closed in the middle, or their step failed and so did
 * taking it back (a full disk). One that failed in this run of the app ends as it would have then; any other is as when it began, to be
 * applied. Called before anything else writes the ledger: a half-made decision is never written over.
 */
export function takeBackCutShort(db: Db, which: (decisionId: string) => boolean = () => true): Promise<void> {
  const exec = executorOf(db);
  const mine = knownOf(exec);
  const run = async () => {
    const left = await exec.query(`select decision_id from ${UNDO} group by decision_id having count(table_name) > 0 order by max(id) desc`);
    for (const id of new Set([...left.map(([x]) => String(x)), ...mine.ends.keys()])) {
      if (mine.underWay.has(id) || !which(id)) continue;
      await takeBack(exec, id, mine.ends.get(id) ?? []);
      mine.ends.delete(id);
    }
  };
  // one at a time: taken back twice, a row would be put over what came after
  const turn = mine.turn.then(run).catch((e: unknown) => {
    throw new NotTakenBack(e);
  });
  mine.turn = turn.catch(() => undefined);
  return turn;
}

/**
 * A step failed, and what the steps before it wrote could not be taken back either. It is still noted: the next save takes it back,
 * and an app that is closed first finishes the decision when it opens.
 */
export class NotTakenBack extends Error {
  constructor(cause: unknown) {
    super(t("core.journal.notTakenBack", { reason: cause instanceof Error ? cause.message : String(cause) }), { cause });
  }
}

type Query = { toSQL(): { sql: string; params: unknown[] } };
const statements = (queries: readonly Query[]): Statement[] => queries.map((x) => x.toSQL());

/**
 * Applies a decision that has begun (`repo.beginDecision`) with a database that notes its writes. What ends it in the journal goes
 * in the last transaction: `done` once every step is written, `failed` with everything taken back; what was thrown is thrown on.
 */
export async function wholeOrNothing<T>(db: Db, decisionId: string, work: (db: Db) => Promise<T>, end: { done: () => readonly Query[]; failed: (e: unknown) => readonly Query[] }): Promise<T> {
  const exec = executorOf(db);
  const { underWay, ends } = knownOf(exec);
  underWay.add(decisionId);
  try {
    await noteWrites(exec);
    const result = await work(noting(exec, decisionId));
    await exec.batch(statements(end.done()));
    noteWrite();
    return result;
  } catch (e) {
    const ended = statements(end.failed(e));
    await takeBack(exec, decisionId, ended).catch((why: unknown) => {
      ends.set(decisionId, ended);
      throw new NotTakenBack(why);
    });
    throw e;
  } finally {
    underWay.delete(decisionId);
  }
}
