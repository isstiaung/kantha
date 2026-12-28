// Opt-in, run by the user in their own terminal (the password is typed there and never saved): read the depository CAS with the
// app's parser once for each account it could be imported into (the reader keeps only that account's holdings), and save what it
// read (holdings, dates, ISINs; no password, no name, no page text) for the rebuild dry run to use.
//   read -s "PAN?CAS password: " && CAS_FILE=… CAS_OUT=… DB_COPY=… PAN=$PAN npx vitest run src/dev/casParse.test.ts; unset PAN
import { readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
import { describe, expect, it } from "vitest";
import { createDb } from "@/core/db/drizzle";
import { sqliteExecutor } from "@/core/db/testing";
import { nsdlCdslCas } from "@/core/importers/cas/nsdlCdsl";
import * as repo from "@/core/repo";
import { encodeParsed } from "./parsedFile";

const file = process.env.CAS_FILE;
describe.skipIf(!file || !process.env.CAS_OUT || !process.env.PAN || !process.env.DB_COPY)("parse the CAS once", () => {
  it("saves what the parser read, per account", async () => {
    const bytes = new Uint8Array(readFileSync(file!));
    const exec = sqliteExecutor(process.env.DB_COPY!);
    const accounts = await repo.listAccounts(createDb(exec));
    exec.close();
    const out: Record<string, string> = {};
    for (const a of [undefined, ...accounts]) {
      const account = a ? { institution: a.institution, name: a.name, type: a.type } : undefined;
      const r = await nsdlCdslCas.parse({ filename: basename(file!), bytes, password: process.env.PAN! }, { accountCurrency: "INR", ...(account ? { account } : {}) });
      out[a ? `${a.institution}|${a.name}|${a.type}` : ""] = encodeParsed(r);
      console.log(`${a ? `${a.institution} · ${a.name}` : "(no account)"}: ${r.checkpoints.length} holdings`);
    }
    writeFileSync(process.env.CAS_OUT!, JSON.stringify(out));
    expect(Object.keys(out).length).toBeGreaterThan(1);
  }, 300_000);
});
