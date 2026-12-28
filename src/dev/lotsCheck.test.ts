// Opt-in: print an account's lots for one symbol on a COPY of a real database.
//   DB_COPY=… INSTITUTION=… SYMBOL=… AS_OF=YYYY-MM-DD npx vitest run src/dev/lotsCheck.test.ts --silent=false
import { describe, it } from "vitest";
import { createDb } from "@/core/db/drizzle";
import { sqliteExecutor } from "@/core/db/testing";
import { buildPositionBook, instrumentKey } from "@/core/engine/positions";
import * as repo from "@/core/repo";

const file = process.env.DB_COPY;
describe.skipIf(!file)("lots on a copy", () => {
  it("prints", async () => {
    const db = createDb(sqliteExecutor(file!));
    const account = (await repo.listAccounts(db)).find((a) => a.institution === process.env.INSTITUTION)!;
    const inst = (await repo.listInstruments(db)).find((i) => i.symbol === process.env.SYMBOL)!;
    const pos = buildPositionBook(await repo.allTransactions(db), process.env.AS_OF).get(instrumentKey(account.id, inst.id));
    for (const l of pos?.lots ?? []) console.log("lot", l.date, l.quantity.toFixed(), l.costNative.toFixed(4), l.costInr?.toFixed(2));
  });
});
