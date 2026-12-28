// Audit: a row's dedupe hash is made of what the reader made of the line (date, direction, amount, narration,
// balance). When a reader changes what it makes of a line, the rows already imported keep the old hash, and the same line in
// a later, overlapping statement is a new row. One such change: a fund redemption "less STT" used to be
// a SELL at the printed (net) amount with a TAX row under it; it is now a SELL at the gross with the tax inside it.
// An invented statement from fixtures/.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { testDb } from "@/core/db/testing";
import { D, ZERO } from "@/core/model/decimal";
import * as repo from "@/core/repo";
import { parserById } from "./bespoke/registry";
import { commitImport } from "./commit";
import { hashRows } from "./hash";
import { commitStatement, readStatement, type Reader } from "./statementImport";
import type { CanonicalRow } from "./types";

describe("audit: a redemption imported before the reader put its STT inside the sale", () => {
  it("is the same redemption when a later statement prints it again: one sale, not two", async () => {
    const { db, close } = await testDb();
    const folios = await repo.createAccount(db, { name: "Folios", institution: "CAMS KFintech", type: "mf_folio_set", currency: "INR", country: "IN" });
    const parser = parserById("cams_cas")!;
    const reader: Reader = { kind: "parser", id: parser.id, label: parser.label, parser };
    const bytes = new Uint8Array(readFileSync(join(process.cwd(), "fixtures/cas/cams_cas_like.pdf")));
    const read = await readStatement({ filename: "cas-later.pdf", bytes, sha256: "b".repeat(64) }, reader, folios);
    const sale = read.rows.find((r) => r.type === "SELL" && typeof r.raw.stt === "string");
    expect(sale).toBeDefined();
    // the row as the reader made it before 20 Dec 2026: the printed amount, no tax inside
    const { stt, ...rawBefore } = sale!.raw;
    const before: CanonicalRow = { ...sale!, amount: sale!.amount.minus(D(stt!)), taxes: ZERO, raw: rawBefore };
    const [hash] = await hashRows("cams_cas", folios.id, [before]);
    await commitImport(db, { source: "cams_cas", accountId: folios.id, currency: "INR", filename: "cas-earlier.pdf", sha256: "a".repeat(64), storedPath: null, params: { parser: "cams_cas" }, fresh: [{ row: before, hash: hash! }], checkpoint: null });
    // a statement downloaded since, covering the same redemption
    await commitStatement(db, folios, read);
    const sales = (await repo.allTransactions(db)).filter((t) => t.type === "SELL" && t.tradeDate === sale!.tradeDate && t.narration === (sale!.narration ?? null));
    expect(sales.map((t) => `${t.tradeDate} SELL ${t.quantity?.toFixed()} units`)).toEqual([`${sale!.tradeDate} SELL ${sale!.quantity?.toFixed()} units`]);
    close();
  }, 60_000);
});
