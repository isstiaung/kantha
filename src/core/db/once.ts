// What is read or worked out from the data is kept until something is written. The heaviest reads (every price, every
// row, the search for transfers) are asked for several times by one page; between two writes the answer cannot differ.
// One counter for every database in the process: a write to any of them forgets what was kept of all, never too little.

let writes = 0;
/** Tests keep what is read frozen, so code that changes a kept answer in place fails there and not in front of the user. */
let frozen = false;

const kept = new WeakMap<object, { writes: number; reads: Map<string, Promise<unknown>> }>();

/** Something was written, or the whole database was replaced: nothing kept so far is used again. */
export function noteWrite(): void {
  writes++;
}

/** How many times the data has changed in this run of the app: the same number later means nothing was written in between. */
export function dataVersion(): number {
  return writes;
}

export function freezeKeptReads(on: boolean): void {
  frozen = on;
}

/** Statements that only read. Anything else counts as a write, an INSERT that returns rows included. */
export function onlyReads(sql: string): boolean {
  return /^\s*select\b/i.test(sql);
}

/**
 * The answer of `read` for this database, asked for once between two writes. `key` names the read and everything it depends on
 * besides the data. A failed read is not kept. Callers share the answer: they must not change it.
 */
export function once<T>(db: object, key: string, read: () => Promise<T>): Promise<T> {
  let mine = kept.get(db);
  if (!mine || mine.writes !== writes) kept.set(db, (mine = { writes, reads: new Map() }));
  const reads = mine.reads;
  const had = reads.get(key);
  if (had) return had as Promise<T>;
  const asked = read().then((r) => (frozen ? freeze(r) : r));
  reads.set(key, asked);
  asked.catch(() => {
    if (reads.get(key) === asked) reads.delete(key);
  });
  return asked;
}

function freeze<T>(value: T): T {
  if (Array.isArray(value)) for (const row of value) if (row !== null && typeof row === "object") Object.freeze(row);
  if (value !== null && typeof value === "object" && !Array.isArray(value)) for (const part of Object.values(value)) if (Array.isArray(part)) freeze(part);
  return Object.freeze(value);
}
