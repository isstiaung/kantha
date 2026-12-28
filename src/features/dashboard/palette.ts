import { useEffect, useState } from "react";
import type { BenchmarkId } from "@/core/analytics/benchmarks";
import type { AssetClass, OwnAssetClass } from "@/core/model/enums";

type Colour = { light: string; dark: string };

/**
 * Asset class → fixed categorical slot (reference dataviz palette; validated light + dark).
 * Color follows the entity: a class keeps its hue whether or not others are present.
 */
export const ASSET_CLASS_COLORS: Readonly<Record<OwnAssetClass, Colour> & Partial<Record<AssetClass, Colour>>> = {
  equity: { light: "#2a78d6", dark: "#3987e5" },
  debt: { light: "#eb6834", dark: "#d95926" },
  gold: { light: "#eda100", dark: "#c98500" },
  real_estate: { light: "#8a6a4a", dark: "#b08d68" },
  cash: { light: "#008300", dark: "#008300" },
  liability: { light: "#e34948", dark: "#e66767" },
  projected: { light: "#6250d6", dark: "#9085e9" },
};

/** Stack order bottom→top. Liabilities stack below zero; projected is not stacked. */
export const STACK_ORDER: readonly AssetClass[] = ["equity", "debt", "gold", "real_estate", "cash"];

/** The colour of a class; one with none of its own has the projected one. */
export const classColour = (c: AssetClass): Colour => ASSET_CLASS_COLORS[c] ?? ASSET_CLASS_COLORS.projected;

/** What stands out beside a chart's main colour: what was saved, the largest bar. */
export const ACCENT: Colour = { light: "#1baf7a", dark: "#199e70" };

export const BENCHMARK_COLORS: Readonly<Partial<Record<BenchmarkId, Colour>>> = {
  nifty50: ASSET_CLASS_COLORS.equity,
  sp500: ASSET_CLASS_COLORS.projected,
};

export const SURFACE = { light: "#fcfcfb", dark: "#1a1a19" };
export const INK = {
  light: { primary: "#0b0b0b", secondary: "#52514e", grid: "rgba(11,11,11,0.08)" },
  dark: { primary: "#f0efec", secondary: "#c3c2b7", grid: "rgba(240,239,236,0.10)" },
};

export function usePrefersDark(): boolean {
  const [dark, setDark] = useState(() => window.matchMedia("(prefers-color-scheme: dark)").matches);
  useEffect(() => {
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const on = (e: MediaQueryListEvent) => setDark(e.matches);
    mq.addEventListener("change", on);
    return () => mq.removeEventListener("change", on);
  }, []);
  return dark;
}
