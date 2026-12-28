// Opt-in: run the real market refresh (live HTTP) against a COPY of a real database for some
// instruments and print the report. Mutates the copy only; never point it at the live file.
//   DB_COPY=/path/copy.sqlite [INSTRUMENT_KIND=mf] [INSTRUMENT_LIMIT=5] npx vitest run src/dev/marketRefresh.test.ts --reporter=verbose
import { describe, expect, it } from "vitest";
import { loadMigrationsFromDisk, sqliteExecutor } from "@/core/db/testing";
import { runMigrations } from "@/core/db/migrate";
import { createDb } from "@/core/db/drizzle";
import type { HttpGet } from "@/core/market/http";
import { refreshMarketData } from "@/core/market/refresh";
import * as repo from "@/core/repo";

const file = process.env.DB_COPY;
const nodeHttp: HttpGet = async (url, init) => {
  const res = await fetch(url, { method: "GET", headers: init?.headers ?? {} });
  // as the app's client does (src/platform/http.ts): the body once, as text and as bytes
  const body = new Uint8Array(await res.arrayBuffer());
  const text = new TextDecoder().decode(body);
  return { status: res.status, text: async () => text, bytes: async () => body, json: async () => JSON.parse(text) as unknown, headers: { get: (k: string) => res.headers.get(k) } } as unknown as Awaited<ReturnType<HttpGet>>;
};

describe.skipIf(!file)("market refresh on a db copy", () => {
  it("prices the chosen instruments", async () => {
    const exec = sqliteExecutor(file!);
    await runMigrations(exec, loadMigrationsFromDisk()); // the app does this on open; a copy taken before a migration needs it too
    const db = createDb(exec);
    const kind = process.env.INSTRUMENT_KIND;
    const limit = Number(process.env.INSTRUMENT_LIMIT ?? 1000);
    const kinds = kind ? new Set(kind.split(",")) : null;
    const ids = (await repo.listInstruments(db)).filter((i) => !kinds || kinds.has(i.kind)).slice(0, limit).map((i) => i.id);
    const report = await refreshMarketData(db, nodeHttp, { instrumentIds: ids, fx: false, delayMs: 300 });
    const out: string[] = [];
    for (const n of report.notes) out.push(`note: ${n.slice(0, 300)}`);
    for (const r of report.instruments) out.push(`${r.name.slice(0, 50).padEnd(50)} ${r.source ?? "-"} fetched=${r.fetched} from=${r.from} splits=${r.splitsStored ?? 0} ${r.skipped ?? ""} ${r.error ? `ERROR ${r.error.slice(0, 120)}` : ""}`);
    console.log(out.join("\n"));
    exec.close();
    expect(ids.length).toBeGreaterThan(0);
  }, 600_000);
});
