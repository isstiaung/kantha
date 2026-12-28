// Opt-in: run the depository CAS reader over a masked dump (scripts/statement-dump.sh) rebuilt into text lines, as if
// importing into the account named, and print what it reads. Long digit runs are masked in the dump, so an ISIN made of
// them (an SGB's) is not read here though it is from the PDF.
//   DUMP_FILE=~/Documents/statements/dumps/x.txt [ACCOUNT=Zerodha|Kite-Coin|broker] npx vitest run src/dev/casDumpParse.test.ts --reporter=verbose
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import type { TextLine } from "@/core/importers/bespoke/helpers";
import { parseLines as parseCamsLines } from "@/core/importers/cas/camsKfintech";
import { emptyResult } from "@/core/importers/bespoke/helpers";
import { parseDepositoryCas } from "@/core/importers/cas/nsdlCdsl";
import type { AccountType } from "@/core/model/enums";

const file = process.env.DUMP_FILE?.replace(/^~/, process.env.HOME ?? "");

/** "p7 y=562 22:INE000A01010 | 260:35.000 | …" → a text line with its items. */
export function linesFromDump(text: string): TextLine[] {
  const out: TextLine[] = [];
  for (const raw of text.split("\n")) {
    const m = raw.match(/^p(\d+) y=(-?\d+) (.*)$/);
    if (!m || m[3] === "[masked line]") continue;
    const items = m[3]!.split(" | ").map((part) => {
      const k = part.indexOf(":");
      return { str: part.slice(k + 1), x: Number(part.slice(0, k)), y: Number(m[2]), width: 0, fontSize: 7 };
    });
    out.push({ page: Number(m[1]), y: Number(m[2]), text: items.map((i) => i.str).join(" "), items });
  }
  return out;
}

describe.skipIf(!file || process.env.READER === "cams")("depository CAS reader over a dump", () => {
  it("prints", () => {
    const [institution, name, type] = (process.env.ACCOUNT ?? "Zerodha|Kite-Coin|broker").split("|");
    const r = parseDepositoryCas(linesFromDump(readFileSync(file!, "utf8")), { accountCurrency: "INR", account: { institution: institution!, name: name!, type: type as AccountType } });
    const out = [
      `checkpoints ${r.checkpoints.length}; complete as of ${r.completeHoldings ?? "-"}`,
      ...r.checkpoints.map((c) => `  ${c.date} ${c.instrumentRef?.isin} qty=${c.quantity?.toFixed()} value=${c.value?.toFixed(2) ?? "-"} ${c.note ?? ""} :: ${c.instrumentRef?.name ?? ""}`),
      `warnings:`,
      ...r.warnings.map((w) => `  ${w}`),
      `kinds: ${r.instrumentsSeen.filter((s) => s.kind).map((s) => `${s.isin}=${s.kind}`).join(", ")}`,
    ];
    console.log(out.join("\n"));
    expect(r).toBeDefined();
  });
});

// READER=cams: the CAMS / KFintech statement's reader over a dump. The folio line is masked in a dump (it carries numbers), so
// a masked line just above a scheme heading stands in for it, numbered in order.
//   READER=cams DUMP_FILE=~/Documents/statements/dumps/x.txt npx vitest run src/dev/casDumpParse.test.ts --silent=false
describe.skipIf(!file || process.env.READER !== "cams")("CAMS statement reader over a dump", () => {
  it("prints", () => {
    const raw = readFileSync(file!, "utf8").split("\n");
    let n = 0;
    const withFolios = raw.map((l, i) => (/\[masked line\]$/.test(l) && raw.slice(i + 1, i + 3).some((x) => /\((Non Demat|Demat)\)\s*-\s*ISIN/.test(x)) ? l.replace("[masked line]", `29:Folio No: ${900000 + ++n} / 0`) : l));
    const r = emptyResult();
    parseCamsLines(linesFromDump(withFolios.join("\n")), "INR", r);
    const byScheme = new Map<string, string[]>();
    for (const x of r.rows) {
      const k = `${x.instrumentRef?.isin} ${x.instrumentRef?.name}`;
      byScheme.set(k, [...(byScheme.get(k) ?? []), `    ${x.tradeDate} ${x.type} qty=${x.quantity?.toFixed() ?? "-"} price=${x.price?.toFixed() ?? "-"} amount=${x.amount.toFixed(2)} :: ${(x.narration ?? "").replace(/\d{6,}/g, "#")}`]);
    }
    const out = [
      `rows ${r.rows.length}; checkpoints ${r.checkpoints.length}`,
      ...[...byScheme].flatMap(([k, v]) => [`  ${k}`, ...v]),
      "checkpoints:",
      ...r.checkpoints.map((c) => `  ${c.date} ${c.instrumentRef?.isin} qty=${c.quantity?.toFixed()} value=${c.value?.toFixed(2) ?? "-"} :: ${c.instrumentRef?.name ?? ""}`),
      "warnings:",
      ...r.warnings.map((w) => `  ${w.replace(/\d{6,}/g, "#")}`),
    ];
    console.log(out.join("\n"));
    expect(r).toBeDefined();
  });

  // with DB_COPY and ACCOUNT ("CAMS KFintech · Folios"): the read goes into the COPY as the app's import would put it, the
  // steps after an import run, and the account's rows and the income it reported are printed
  it.skipIf(!process.env.DB_COPY || !process.env.ACCOUNT)("goes into a copy of the database", async () => {
    const { createDb } = await import("@/core/db/drizzle");
    const { loadMigrationsFromDisk, sqliteExecutor } = await import("@/core/db/testing");
    const { runMigrations } = await import("@/core/db/migrate");
    const { camsKfintechCas } = await import("@/core/importers/cas/camsKfintech");
    const { finishResult } = await import("@/core/importers/bespoke/helpers");
    const { afterStatements, changedLedger, commitStatement } = await import("@/core/importers/statementImport");
    const { runMaintenance } = await import("@/core/maintenance");
    const repo = await import("@/core/repo");
    const exec = sqliteExecutor(process.env.DB_COPY!);
    await runMigrations(exec, loadMigrationsFromDisk());
    const db = createDb(exec);
    const account = (await repo.listAccounts(db)).find((a) => `${a.institution} · ${a.name}` === process.env.ACCOUNT);
    expect(account).toBeDefined();
    const raw = readFileSync(file!, "utf8").split("\n");
    let n = 0;
    const withFolios = raw.map((l, i) => (/\[masked line\]$/.test(l) && raw.slice(i + 1, i + 3).some((x) => /\((Non Demat|Demat)\)\s*-\s*ISIN/.test(x)) ? l.replace("[masked line]", `29:Folio No: ${900000 + ++n} / 0`) : l));
    const r = emptyResult();
    parseCamsLines(linesFromDump(withFolios.join("\n")), "INR", r);
    const parsed = finishResult(r);
    const read = { file: { filename: "cams-dump.pdf", bytes: new Uint8Array(), sha256: `dump-${Date.now()}` }, reader: { kind: "parser" as const, id: camsKfintechCas.id, label: camsKfintechCas.label, parser: camsKfintechCas }, source: camsKfintechCas.id, rows: parsed.rows, parsed, mapping: null, errors: [] };
    const o = await commitStatement(db, account!, read);
    const out = [`commit: ${o.commit ? `${o.commit.inserted} rows` : (o.skipped ?? "nothing new")}; instruments created ${o.instrumentsCreated}`];
    const f = await afterStatements(db, account!, { committed: !!o.commit, changed: changedLedger(o) });
    out.push(...f.lines.map((l) => `  after: ${l.replace(/\d{6,}/g, "#")}`));
    if (process.env.MAINTAIN) await runMaintenance(db);
    const accounts = new Map((await repo.listAccounts(db)).map((a) => [a.id, a]));
    const all = await repo.allTransactions(db);
    const byId = new Map(all.map((t) => [t.id, t]));
    const links = await db.all<{ out_txn_id: string; in_txn_id: string }>("select out_txn_id, in_txn_id from transfer_links" as never).catch(() => []);
    const other = new Map<string, string>();
    for (const l of links as { out_txn_id: string; in_txn_id: string }[]) {
      other.set(l.out_txn_id, l.in_txn_id);
      other.set(l.in_txn_id, l.out_txn_id);
    }
    const inst = new Map((await repo.listInstruments(db)).map((x) => [x.id, x]));
    for (const t of all.filter((x) => x.accountId === account!.id).sort((a, b) => a.tradeDate.localeCompare(b.tradeDate))) {
      const o2 = byId.get(other.get(t.id) ?? "");
      const pair = o2 ? ` <-> ${accounts.get(o2.accountId)?.institution} ${o2.tradeDate} ${o2.type} ${o2.amount.toFixed()}` : "";
      out.push(`  ${t.tradeDate} ${t.type} ${t.amount.toFixed()} fees=${t.fees.toFixed()} taxes=${t.taxes.toFixed()} qty=${t.quantity?.toFixed() ?? "-"} ${inst.get(t.instrumentId ?? "")?.symbol ?? ""}${(t.raw as Record<string, unknown> | null)?.cashless ? " [companion]" : ""}${pair}`);
    }
    console.log(out.join("\n"));
    exec.close();
  }, 600_000);
});
