// Opt-in one-off: on a db copy, delete the account named ACCOUNT_NAME with its data and recreate it in CURRENCY.
//   DB_COPY=… ACCOUNT_NAME=… CURRENCY=USD npx vitest run src/dev/forexRedo.test.ts
import { describe, expect, it } from "vitest";
import { sqliteExecutor } from "@/core/db/testing";
import { createDb } from "@/core/db/drizzle";
import { deleteAccountWithData } from "@/core/importers/commit";
import * as repo from "@/core/repo";
const file = process.env.DB_COPY;
describe.skipIf(!file || !process.env.ACCOUNT_NAME)("redo an account on a db copy", () => {
  it("deletes and recreates", async () => {
    const exec = sqliteExecutor(file!);
    const db = createDb(exec);
    const a = (await repo.listAccounts(db)).find((x) => x.name === process.env.ACCOUNT_NAME);
    if (!a) throw new Error(`no account named ${process.env.ACCOUNT_NAME}`);
    const r = await deleteAccountWithData(db, a.id);
    const n = await repo.createAccount(db, { name: a.name, institution: a.institution, type: a.type, currency: process.env.CURRENCY ?? a.currency, country: a.country, status: a.status, openedAt: a.openedAt, closedAt: a.closedAt, identifiers: a.identifiers, notes: a.notes });
    console.log(`deleted ${r.imports} imports; recreated ${n.name} in ${n.currency}`);
    exec.close();
    expect(n.id).toBeTruthy();
  });
});
