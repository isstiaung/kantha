import { describe, it, expect } from "vitest";
import { D } from "@/core/model/decimal";
import { mkInstrument } from "@/core/engine/testutil";
import { createGoldSource, derivedGoldInrPerGram, goldPurityFor, GOLD_PURITY, TROY_OUNCE_GRAMS } from "./gold";
import { fakeHttp } from "../testutil";

describe("gold derivation", () => {
  it("converts USD/oz to INR/gram with purity", () => {
    // 2000 × 83 / 31.1034768 = 5337.0266... per gram of pure gold; × 0.999 = 5331.6896... → 5331.69
    expect(derivedGoldInrPerGram(D(2000), D(83), GOLD_PURITY["24k"]!).toFixed()).toBe("5331.69");
    expect(derivedGoldInrPerGram(D(2000), D(83), GOLD_PURITY["22k"]!).toFixed()).toBe(D(2000).times(83).div(TROY_OUNCE_GRAMS).times("0.916").toDecimalPlaces(2).toFixed());
  });
  it("reads purity from identifiers.gold", () => {
    expect(goldPurityFor(mkInstrument({ identifiers: { gold: "24K" } }))!.toFixed()).toBe("0.999");
    expect(goldPurityFor(mkInstrument({ identifiers: { gold: "18k" } }))!.toFixed()).toBe("0.75");
    expect(goldPurityFor(mkInstrument({ identifiers: { gold: "14k" } }))).toBeNull();
    expect(goldPurityFor(mkInstrument({}))).toBeNull();
  });
  it("prices gold instruments from a memoised GC=F series and carried-forward FX", async () => {
    let gcfCalls = 0;
    const src = createGoldSource({
      usdInr: (date) => (date >= "2024-01-02" ? D(83) : null),
      fetchGcf: async () => {
        gcfCalls++;
        return [
          { date: "2024-01-01", price: D(2040), currency: "USD" }, // no FX yet: skipped
          { date: "2024-01-02", price: D(2050.5), currency: "USD" },
          { date: "2024-01-03", price: D(2062.25), currency: "USD" },
        ];
      },
    });
    const g24 = mkInstrument({ kind: "gold_physical", identifiers: { gold: "24k" } });
    const g22 = mkInstrument({ kind: "gold_physical", identifiers: { gold: "22k" } });
    const http = fakeHttp([]);
    const a = await src.fetchDaily(g24, "2024-01-01", "2024-01-03", http);
    const b = await src.fetchDaily(g22, "2024-01-01", "2024-01-03", http);
    expect(gcfCalls).toBe(1);
    // the Indian rate: landed with the 15% import duty in force in January 2024
    const landed = (usd: string) => derivedGoldInrPerGram(D(usd), D(83), D("0.999")).times("1.15").toDecimalPlaces(2).toFixed();
    expect(a.points.map((p) => [p.date, p.price.toFixed(), p.currency])).toEqual([
      ["2024-01-02", landed("2050.5"), "INR"],
      ["2024-01-03", landed("2062.25"), "INR"],
    ]);
    expect(b.points[0]!.price.lt(a.points[0]!.price)).toBe(true);
  });
  it("explains when FX is missing entirely", async () => {
    const src = createGoldSource({ usdInr: () => null, fetchGcf: async () => [{ date: "2024-01-02", price: D(2050), currency: "USD" }] });
    await expect(src.fetchDaily(mkInstrument({ identifiers: { gold: "24k" } }), "2024-01-01", "2024-01-03", fakeHttp([]))).rejects.toThrow(/USD\/INR/);
  });
});
