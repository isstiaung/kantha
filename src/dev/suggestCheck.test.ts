// Opt-in: list transfer suggestions touching an institution on a COPY of a real database.
//   DB_COPY=… INSTITUTION=… npx vitest run src/dev/suggestCheck.test.ts --silent=false
import { describe, it } from "vitest";
import { createDb } from "@/core/db/drizzle";
import { sqliteExecutor } from "@/core/db/testing";
import { suggestTransfers } from "@/core/transfers";

const file = process.env.DB_COPY;
describe.skipIf(!file)("suggestions on a copy", () => {
  it("prints", async () => {
    const db = createDb(sqliteExecutor(file!));
    for (const s of await suggestTransfers(db)) {
      if (![s.fromAccount.institution, s.toAccount.institution].some((n) => n.startsWith(process.env.INSTITUTION ?? ""))) continue;
      console.log("suggest", s.from.tradeDate, `${s.fromAccount.institution} · ${s.fromAccount.name}`, s.from.amount.toFixed(), s.from.currency, "→", s.to.tradeDate, `${s.toAccount.institution} · ${s.toAccount.name}`, s.to.amount.toFixed(), s.to.currency, s.confidence);
    }
  });
});
