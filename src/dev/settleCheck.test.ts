// Opt-in: print the open To settle items (accepted ones left out, plan items counted) on a COPY of a real database (FILTER narrows by text).
//   DB_COPY=… [FILTER=…] npx vitest run src/dev/settleCheck.test.ts --silent=false
import { describe, it } from "vitest";
import { createDb } from "@/core/db/drizzle";
import { sqliteExecutor } from "@/core/db/testing";
import { settleList } from "@/core/settle";

const file = process.env.DB_COPY;
describe.skipIf(!file)("To settle on a copy", () => {
  it("prints", async () => {
    const db = createDb(sqliteExecutor(file!));
    const f = (process.env.FILTER ?? "").toLowerCase();
    const list = await settleList(db);
    console.log("accepted", list.accepted.length, "plan", list.plan.length);
    for (const i of list.open) {
      const text = `${i.id} | ${i.title} | ${i.detail ?? ""}`;
      if (!f || text.toLowerCase().includes(f)) console.log("item", text.replace(/\d{9,}/g, "#").slice(0, 400));
    }
  }, 900_000);
});
