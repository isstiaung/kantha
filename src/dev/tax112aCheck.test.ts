// Opt-in: Schedule 112A on a COPY of the database, per financial year: how many rows scrip-wise and with the later lots
// combined, the totals of columns 6, 13 and 14, the difference to the foundation's net long-term s.112A gain, and how many
// lots lack a 31 Jan 2018 value. Read-only. Totals and counts only: no instrument names, no ISINs; digit runs of 6+ are masked.
//   DB_COPY=… npx vitest run src/dev/tax112aCheck.test.ts --silent=false
//   FETCH=1 also fetches the 31 Jan 2018 values that are needed from the three public files (whole-market files of one day:
//   no request names an instrument, an account or a holding) and prints the figures again with them. Nothing is written.
import { describe, it } from "vitest";
import { buildAnalytics } from "@/core/analytics";
import { createDb } from "@/core/db/drizzle";
import { sqliteExecutor } from "@/core/db/testing";
import type { HttpGet } from "@/core/market/http";
import { loadEngineInput } from "@/core/reconcile/load";
import { capitalGains, fetchFmv2018, fmv2018Wanted, schedule112A, schedule112ACsv, type CapitalGainsReport, type Schedule112A } from "@/core/tax";

const file = process.env.DB_COPY;
const k = (x: { toNumber(): number }) => Math.round(x.toNumber()).toLocaleString("en-IN");
const fyName = (fy: number) => `FY ${fy}-${String((fy + 1) % 100).padStart(2, "0")}`;

const nodeHttp: HttpGet = async (url, init) => {
  const res = await fetch(url, { headers: init?.headers ?? {}, signal: AbortSignal.timeout(60_000) });
  const body = new Uint8Array(await res.arrayBuffer());
  return { status: res.status, text: async () => new TextDecoder().decode(body), bytes: async () => body };
};

describe.skipIf(!file)("Schedule 112A check", () => {
  it("prints", async () => {
    const exec = sqliteExecutor(file!);
    const input = await loadEngineInput(createDb(exec));
    const a = buildAnalytics(input);
    const out: string[] = [];

    const years = (title: string, r: CapitalGainsReport): void => {
      out.push("", title);
      for (const y of r.years) {
        const scrip = schedule112A(y, a.ctx.instruments, { after2018: "scripwise" });
        const combined = schedule112A(y, a.ctx.instruments);
        if (combined.rows.length === 0 && combined.missing.length === 0) continue;
        const one = (s: Schedule112A) => `${String(s.rows.length).padStart(4)} rows (${s.rows.filter((row) => row.acquired === "BE").length} BE)  col 6 ${k(s.totals.saleValue).padStart(14)}  col 13 ${k(s.totals.deductions).padStart(14)}  col 14 ${k(s.totals.balance).padStart(13)}  foundation ${k(s.crossCheck.foundation).padStart(13)}  left out ${k(s.crossCheck.leftOut).padStart(11)}  difference ${s.crossCheck.difference.toFixed(2)} (within ${s.crossCheck.tolerance.toFixed(2)}: ${s.crossCheck.ok ? "yes" : "NO"})`;
        const lots = (s: Schedule112A, kind: string) => s.missing.filter((m) => m.kind === kind).reduce((n, m) => n + m.lots, 0);
        const itr2 = schedule112ACsv(combined, "ITR-2");
        out.push(
          `${fyName(y.fy)}: layout ${combined.layout}; file ${itr2.text === null ? "none" : `${itr2.text.length} characters, ${itr2.rows} rows`}; ${combined.complete ? "complete" : "INCOMPLETE"}${combined.reasons.length ? `; ${combined.reasons.join(", ")}` : ""}`,
          `  scrip-wise ${one(scrip)}`,
          `  combined   ${one(combined)}`,
          `  missing 31 Jan 2018 values: ${combined.missing.length} instruments, ${lots(combined, "fmv_2018")} lots with no value, ${lots(combined, "fmv_2018_restructured")} lots out of another holding`,
        );
      }
    };

    const bare = capitalGains(a);
    years("WITHOUT any 31 Jan 2018 value", bare);

    const wanted = fmv2018Wanted(a, bare);
    const count = (pick: (w: (typeof wanted)[number]) => boolean) => wanted.filter(pick).length;
    out.push(
      "",
      `instruments that need a 31 Jan 2018 value: ${wanted.length} (${count((w) => w.listed)} listed, ${count((w) => !w.listed)} fund units); for sales already made ${count((w) => w.sold.plain + w.sold.restructured > 0)}, for open lots ${count((w) => w.held.plain + w.held.restructured > 0)}; only the owner can value ${count((w) => w.ownerOnly)}; with no ISIN ${count((w) => !w.ownerOnly && w.isin === null)}`,
    );

    if (process.env.FETCH === "1") {
      const t0 = Date.now();
      const got = await fetchFmv2018(wanted, nodeHttp);
      const values = Object.values(got.values);
      const misses = new Map<string, number>();
      for (const code of Object.values(got.notFound)) misses.set(code, (misses.get(code) ?? 0) + 1);
      out.push(
        `fetched in ${Math.round((Date.now() - t0) / 1000)} s over ${got.daysRead.length} day(s) of exchange files: ${values.length} found (${values.filter((v) => v.basis === "exchange_high").length} by exchange high, ${values.filter((v) => v.basis === "nav").length} by NAV; ${values.filter((v) => v.day !== "2018-01-31").length} from an earlier day)`,
        `  the two exchanges differ for ${values.filter((v) => v.reason === "exchanges_differ").length}; on both and equal ${values.filter((v) => v.bse !== null && v.nse !== null && v.reason === null).length}; on one only ${values.filter((v) => v.basis === "exchange_high" && (v.bse === null || v.nse === null)).length}; not sure ${values.filter((v) => !v.sure).length}`,
        `  not found: ${[...misses].map(([code, n]) => `${code} ${n}`).join(", ") || "none"}; errors: ${got.errors.map((e) => `${e.source} ${e.day} ${e.code}${e.status === null ? "" : ` ${e.status}`}`).join("; ") || "none"}`,
      );
      const fmv2018 = Object.fromEntries(Object.entries(got.values).map(([key, v]) => [key, v.perUnit.toFixed()]));
      years("WITH the fetched 31 Jan 2018 values", capitalGains(a, { fmv2018 }));
    }
    console.log(out.join("\n").replace(/\d{6,}/g, "######"));
    exec.close();
  }, 600_000);
});
