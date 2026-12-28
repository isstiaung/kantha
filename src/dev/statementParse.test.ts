// Opt-in: run bespoke detection + parse on one real file and print what came out (digits in
// narrations masked unless STATEMENT_UNMASK=1).
//   STATEMENT_FILE=~/x.xlsx [STATEMENT_TYPE=broker] [STATEMENT_CURRENCY=INR] npx vitest run src/dev/statementParse.test.ts --reporter=verbose
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { detectAll, loadGrid } from "@/core/importers";
import { headerSignatures } from "@/core/importers/presets/builtin";

const file = process.env.STATEMENT_FILE;
describe.skipIf(!file)("statement parse", () => {
  it("prints", async () => {
    const path = file!.replace(/^~/, process.env.HOME ?? "");
    const name = path.split("/").pop()!;
    const bytes = new Uint8Array(readFileSync(path));
    const accountType = (process.env.STATEMENT_TYPE ?? "bank") as "bank" | "credit_card";
    const mask = (s: string) => (process.env.STATEMENT_UNMASK ? s : s.replace(/\d/g, "#"));
    const { grid } = await loadGrid(bytes, name, { pdf: { preferHeaders: headerSignatures(accountType) } });
    const dets = await detectAll({ filename: name, bytes, grid });
    const out: string[] = [`detections: ${dets.map((d) => `${d.parser.id}=${d.confidence.toFixed(2)}`).join(", ") || "none"}`];
    const best = dets[0];
    if (best) {
      const r = await best.parser.parse({ filename: name, bytes, grid }, { accountCurrency: process.env.STATEMENT_CURRENCY ?? "INR" });
      out.push(`period: ${r.period ? `${r.period.from} → ${r.period.to}` : "-"}`);
      out.push(`rows: ${r.rows.length}`);
      for (const x of r.rows) out.push(`  ${x.tradeDate} ${x.type.padEnd(10)} ${x.amount.toFixed().padStart(12)}  ${mask(x.narration ?? "")}`);
      out.push(`checkpoints: ${r.checkpoints.map((c) => `${c.date} ${c.kind} ${c.instrumentRef?.symbol ?? ""} ${c.quantity?.toFixed() ?? ""} ${c.value?.toFixed() ?? ""}`).join(" | ")}`);
      const inc = r.reportedIncome ?? [];
      const sum = (k: string) => inc.filter((i) => i.kind === k).reduce((a, i) => a.plus(i.amount), inc[0]?.amount.minus(inc[0].amount) ?? (0 as never));
      out.push(`reported income: ${inc.filter((i) => i.kind === "DIVIDEND").length} dividends (${inc.some((i) => i.kind === "DIVIDEND") ? sum("DIVIDEND").toFixed() : 0}), ${inc.filter((i) => i.kind === "INTEREST").length} interest (${inc.some((i) => i.kind === "INTEREST") ? sum("INTEREST").toFixed() : 0})`);
      for (const i of inc.slice(0, Number(process.env.STATEMENT_INCOME_ROWS ?? 6))) out.push(`  ${i.date} ${i.kind.padEnd(9)} ${i.instrumentRef.symbol ?? ""} ${i.instrumentRef.isin ?? ""} qty=${i.quantity?.toFixed() ?? "-"} per=${i.perUnit?.toFixed() ?? "-"} amt=${i.amount.toFixed()}`);
      out.push(`instruments seen: ${r.instrumentsSeen.length}; warnings: ${r.warnings.length}`);
      for (const w of r.warnings) out.push(`  warn: ${w}`);
    }
    console.log(out.join("\n"));
    expect(bytes.length).toBeGreaterThan(0);
  }, 120_000);
});
