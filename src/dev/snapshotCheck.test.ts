// Opt-in rebuild check over a COPY of a real database. Never point it at the live database.
//   Save:    DB_COPY=/path/copy.sqlite OUT=/path/results-snapshot.json [AS_OF=YYYY-MM-DD] npx vitest run src/dev/snapshotCheck.test.ts
//   Compare: DB_COPY=/path/copy.sqlite COMPARE=/path/results-snapshot.json npx vitest run src/dev/snapshotCheck.test.ts
// Save is as of the last complete day (`lastCompleteDay`: the latest every price feed has closed, 00:30 UTC the day after)
// unless AS_OF is given: prices dated after it can still change, as in the app.
// Compare rebuilds the snapshot as of the saved file's own date and prints every difference, long digit runs masked. The saved
// file itself is written unmasked: it stays on the user's disk.
import { readFileSync, writeFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { loadMigrationsFromDisk, sqliteExecutor } from "@/core/db/testing";
import { runMigrations } from "@/core/db/migrate";
import { createDb } from "@/core/db/drizzle";
import { SECTION_IDS, SECTION_LABELS, buildSnapshot, diffSnapshots, groupDifferences, lastCompleteDay, lineCount, parseSnapshot, sectionsNotCompared, serializeSnapshot, type SnapshotRecord, type SnapshotValue } from "@/core/snapshot";

const file = process.env.DB_COPY;
const out = process.env.OUT;
const compareWith = process.env.COMPARE;
const mask = (s: string) => s.replace(/\d{6,}/g, "#");
const show = (v: SnapshotValue | SnapshotRecord): string => (v !== null && typeof v === "object" ? JSON.stringify(v) : String(v));

describe.skipIf(!file || (!out && !compareWith))("rebuild check on a db copy", () => {
  it(compareWith ? "compares with the saved snapshot" : "writes a snapshot", async () => {
    if (/Application Support/i.test(file!)) throw new Error("DB_COPY points into Application Support: copy the database first and pass the copy.");
    const exec = sqliteExecutor(file!);
    await runMigrations(exec, loadMigrationsFromDisk());
    const db = createDb(exec);
    const started = Date.now();
    const lines: string[] = [];
    if (compareWith) {
      const saved = parseSnapshot(readFileSync(compareWith, "utf8"));
      const now = await buildSnapshot(db, saved.asOf);
      const diffs = diffSnapshots(saved, now);
      lines.push(`as of ${saved.asOf}; saved ${saved.createdAt}; rebuilt in ${Date.now() - started} ms; ${diffs.length} difference(s)`);
      for (const g of groupDifferences(diffs)) {
        lines.push(`--- ${SECTION_LABELS[g.section]} (${g.differences.length})`);
        for (const d of g.differences) lines.push(`  ${d.change.padEnd(7)} ${d.key}${d.field ? ` | ${d.field}` : ""}: ${show(d.before)} → ${show(d.after)}`);
      }
      const skipped = sectionsNotCompared(saved, now);
      if (skipped.length > 0) lines.push(`not compared (only one side has them): ${skipped.map((s) => SECTION_LABELS[s]).join(", ")}`);
      if (diffs.length === 0) lines.push("no differences");
    } else {
      const asOf = process.env.AS_OF ?? lastCompleteDay();
      const snapshot = await buildSnapshot(db, asOf);
      writeFileSync(out!, serializeSnapshot(snapshot));
      lines.push(`as of ${asOf}; built in ${Date.now() - started} ms; ${lineCount(snapshot)} lines written to ${out}`);
      for (const id of SECTION_IDS) lines.push(`  ${SECTION_LABELS[id].padEnd(34)} ${Object.keys(snapshot.sections[id] ?? {}).length}`);
    }
    console.log(mask(lines.join("\n")));
    exec.close();
    expect(lines.length).toBeGreaterThan(0);
  }, 900_000);
});
