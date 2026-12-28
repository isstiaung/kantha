// Opt-in, network: read IBJA's live site the way the market refresh does and print the rates it parses.
//   IBJA=1 npx vitest run src/dev/ibjaCheck.test.ts --reporter=verbose
import { describe, expect, it } from "vitest";
import type { HttpGet } from "@/core/market/http";
import { fetchIbjaRates } from "@/core/market/sources/ibja";
import { today } from "@/core/model/dates";

const nodeHttp: HttpGet = async (url, init) => {
  const res = await fetch(url, { method: "GET", headers: { "User-Agent": "Mozilla/5.0", ...(init?.headers ?? {}) } });
  const body = new Uint8Array(await res.arrayBuffer());
  return { status: res.status, text: async () => new TextDecoder().decode(body), bytes: async () => body };
};

describe.skipIf(!process.env.IBJA)("IBJA live", () => {
  it("parses the site", async () => {
    const { rates, skipped } = await fetchIbjaRates(nodeHttp, today());
    if (skipped.length > 0) console.log(`skipped: ${skipped.join("; ")}`);
    const rows = [...rates].sort((a, b) => b[0].localeCompare(a[0])).map(([d, r]) => `${d} 999=${r["999"]?.toFixed()} 916=${r["916"]?.toFixed()} 750=${r["750"]?.toFixed()}`);
    console.log(rows.join("\n"));
    expect(rates.size).toBeGreaterThan(10);
  }, 120_000);
});
