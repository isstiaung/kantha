// Opt-in: list the transfers naming several of the user's accounts that no row places. DB_COPY=… npx vitest run src/dev/unplacedCheck.test.ts --reporter=verbose
import { describe, it } from "vitest";
import { createDb } from "@/core/db/drizzle";
import { sqliteExecutor } from "@/core/db/testing";
import { unplacedTransfers } from "@/core/transfers";
const file = process.env.DB_COPY;
describe.skipIf(!file)("unplaced", () => {
  it("lists", async () => {
    const exec = sqliteExecutor(file!);
    for (const u of await unplacedTransfers(createDb(exec))) console.log(`${u.leg.tradeDate} ${u.leg.type} ${u.leg.amount.toFixed()} ${u.fromAccount.institution} → ${u.candidates.map((c) => `${c.institution} · ${c.name}`).join(" | ")} "${(u.leg.narration ?? "").slice(0, 40).replace(/\d{6,}/g, "#")}"`);
    exec.close();
  });
});
