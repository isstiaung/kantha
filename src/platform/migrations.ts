import type { Migration } from "@/core/db/migrate";
import journal from "../../drizzle/meta/_journal.json";

/** Every drizzle-kit migration file, bundled as raw SQL at build time. */
const files = import.meta.glob<string>("/drizzle/*.sql", {
  query: "?raw",
  import: "default",
  eager: true,
});

/**
 * Migrations in the order drizzle-kit recorded them in `drizzle/meta/_journal.json`.
 * Feed the result to `runMigrations(exec, loadMigrations())`.
 */
export function loadMigrations(): Migration[] {
  return [...journal.entries]
    .sort((a, b) => a.idx - b.idx)
    .map(({ tag }) => {
      const sql = files[`/drizzle/${tag}.sql`];
      if (sql === undefined) {
        throw new Error(`Migration "${tag}" is in the journal but drizzle/${tag}.sql is missing (bundled: ${Object.keys(files).join(", ") || "none"})`);
      }
      return { tag, sql };
    });
}
