// Opt-in: print the Sources page's rows (status, covered-to, due) over a COPY of a real database. Digits masked.
//   DB_COPY=/path/copy.sqlite [AS_OF=YYYY-MM-DD] npx vitest run src/dev/sourcesCheck.test.ts --silent=false
import { describe, expect, it } from "vitest";
import { loadMigrationsFromDisk, sqliteExecutor } from "@/core/db/testing";
import { runMigrations } from "@/core/db/migrate";
import { createDb } from "@/core/db/drizzle";
import { today } from "@/core/model/dates";
import { sourcesOverview } from "@/core/settle/sources";

const file = process.env.DB_COPY;
const mask = (s: string) => s.replace(/\d{6,}/g, "#");
describe.skipIf(!file)("sources on a db copy", () => {
  it("prints", async () => {
    const exec = sqliteExecutor(file!);
    await runMigrations(exec, loadMigrationsFromDisk());
    const db = createDb(exec);
    const o = await sourcesOverview(db, process.env.AS_OF ?? today());
    const out: string[] = [JSON.stringify(o.totals)];
    for (const g of o.groups)
      for (const s of g.sources) {
        const d = s.due;
        out.push(`${s.id} | ${s.status} | files ${s.files.length} | accounts ${s.accounts.map((a) => `${a.from ?? "…"}→${a.to ?? "…"} gaps ${a.gaps.length + a.moreGaps}`).join("; ") || "none"} | due ${d ? `${d.status} covered ${d.lastCovered ?? "-"} next ${d.nextDue ?? "-"} [${d.dueGuides.join(",")}]` : "n/a"}`);
      }
    console.log(mask(out.join("\n")));
    exec.close();
    expect(out.length).toBeGreaterThan(1);
  }, 600_000);
});
