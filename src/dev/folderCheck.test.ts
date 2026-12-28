// Opt-in: plan a statements folder on an empty database and print the folder check's warnings.
//   STATEMENTS=~/Documents/statements [SKIP_DIRS=dumps] npx vitest run src/dev/folderCheck.test.ts --reporter=verbose
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { describe, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { planFolder, RunPasswords } from "@/core/importers/folder";
const root = process.env.STATEMENTS?.replace(/^~/, process.env.HOME ?? "");
const skip = new Set((process.env.SKIP_DIRS ?? "").split(",").filter(Boolean));
function walk(dir: string): string[] {
  const out: string[] = [];
  for (const n of readdirSync(dir)) {
    if (n.startsWith(".")) continue;
    const p = join(dir, n);
    if (statSync(p).isDirectory()) { if (!skip.has(relative(root!, p))) out.push(...walk(p)); } else out.push(p);
  }
  return out;
}
describe.skipIf(!root)("folder check", () => {
  it("prints", async () => {
    const { db, close } = await testDb();
    const plan = await planFolder(db, walk(root!).map((p) => ({ path: p, relPath: relative(root!, p) })), { read: async (p) => new Uint8Array(readFileSync(p)), passwords: new RunPasswords(async () => null) });
    const seen = new Set<string>();
    for (const l of plan.lines) if (l.warnings && !seen.has(l.file.sha256)) { seen.add(l.file.sha256); console.log(`${l.file.relPath.replace(/\d{6,}/g, "#")}: ${l.warnings.join(" | ").replace(/\d{6,}/g, "#")}`); }
    console.log(`files ${plan.files.length}, with warnings ${seen.size}`);
    close();
  }, 600_000);
});
