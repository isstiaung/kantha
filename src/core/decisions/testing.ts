// Test helper (Node only): import a fixture file through the core commit path, as the import page does: parse (a built-in
// preset or a bespoke parser), resolve its instruments, hash and drop rows already on the ledger, commit.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Db } from "@/core/db/drizzle";
import { parserById } from "@/core/importers/bespoke/registry";
import { commitImport, sha256HexBytes, type CommitImportResult } from "@/core/importers/commit";
import { applyMapping } from "@/core/importers/generic/mapping";
import { parseFile } from "@/core/importers/generic/parseFile";
import { hashRows, partitionByHash } from "@/core/importers/hash";
import { findBuiltinPreset, toColumnMapping } from "@/core/importers/presets";
import { instrumentIdLookup, resolveInstruments } from "@/core/importers/resolve";
import { checkpointFromRows, type InstrumentRef } from "@/core/importers/toTransactions";
import type { CanonicalRow } from "@/core/importers/types";
import * as repo from "@/core/repo";

/** A file under fixtures/, read with a built-in preset (bank and card CSVs) or a bespoke parser. */
export type FixtureFile = { file: string; preset: string } | { file: string; parser: string };

export function fixtureFileBytes(file: string): Uint8Array {
  return new Uint8Array(readFileSync(join(process.cwd(), "fixtures", file)));
}

export async function fixtureSha(file: string): Promise<string> {
  return sha256HexBytes(fixtureFileBytes(file));
}

export async function importFixture(db: Db, accountId: string, f: FixtureFile): Promise<CommitImportResult> {
  const bytes = fixtureFileBytes(f.file);
  const filename = f.file.split("/").pop()!;
  const account = await repo.getAccount(db, accountId);
  if (!account) throw new Error("No such account");
  let rows: CanonicalRow[];
  let source: string;
  let checkpoint: { date: string; balance: import("@/core/model/decimal").Dec } | null = null;
  let instrumentIdFor: ((ref: InstrumentRef) => string | null) | undefined;
  if ("preset" in f) {
    const grid = parseFile(bytes, filename);
    const mapped = applyMapping(grid, toColumnMapping(findBuiltinPreset(f.preset)!, grid, account.currency), { accountType: account.type });
    if (mapped.errors.length > 0) throw new Error(`${f.file}: ${JSON.stringify(mapped.errors)}`);
    rows = mapped.rows;
    source = "generic";
    checkpoint = checkpointFromRows(rows);
  } else {
    const parser = parserById(f.parser);
    if (!parser) throw new Error(`No parser ${f.parser}`);
    const parsed = await parser.parse({ filename, bytes }, { accountCurrency: account.currency });
    rows = parsed.rows;
    source = parser.id;
    instrumentIdFor = instrumentIdLookup(await resolveInstruments(db, parsed.instrumentsSeen, parser.id));
  }
  const hashes = await hashRows(source, accountId, rows);
  const { fresh } = partitionByHash(rows, hashes, await repo.existingHashes(db, hashes));
  return commitImport(db, { source, accountId, currency: account.currency, filename, sha256: await sha256HexBytes(bytes), storedPath: null, params: {}, fresh, checkpoint, instrumentIdFor });
}
