import { useEffect, useState } from "react";
import type { AssetClass } from "@/core/model/enums";

/**
 * Asset class → fixed categorical slot (reference dataviz palette; validated light + dark).
 * Color follows the entity: a class keeps its hue whether or not others are present.
 */
export const ASSET_CLASS_COLORS: Record<AssetClass, { light: string; dark: string; label: string }> = {
  equity: { light: "#2a78d6", dark: "#3987e5", label: "Equity" },
  debt: { light: "#eb6834", dark: "#d95926", label: "Debt" },
  gold: { light: "#eda100", dark: "#c98500", label: "Gold & silver" },
  real_estate: { light: "#8a6a4a", dark: "#b08d68", label: "Real estate" },
  cash: { light: "#008300", dark: "#008300", label: "Cash" },
  liability: { light: "#e34948", dark: "#e66767", label: "Liabilities" },
  projected: { light: "#6250d6", dark: "#9085e9", label: "Projected" },
};

/** Stack order bottom→top. Liabilities stack below zero; projected is not stacked. */
export const STACK_ORDER: AssetClass[] = ["equity", "debt", "gold", "real_estate", "cash"];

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
