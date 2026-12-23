import { useMemo } from "react";
import ReactECharts from "echarts-for-react";
import type { EChartsOption } from "echarts";
import { ASSET_CLASS_COLORS, INK, SURFACE, usePrefersDark } from "@/features/dashboard/palette";
import { D, type Dec } from "@/core/model/decimal";
import { fmtInrCompact, fmtMoney } from "@/ui/format";
import { t } from "@/strings";

export interface MonthBar {
  /** YYYY-MM. */
  month: string;
  label: string;
  inr: Dec;
}

/** What was spent each month; the month most was spent in stands out. */
export function SpendingChart({ bars }: { bars: MonthBar[] }) {
  const mode = usePrefersDark() ? "dark" : "light";
  const option = useMemo<EChartsOption>(() => {
    const ink = INK[mode];
    const top = bars.reduce<MonthBar | null>((best, b) => (best === null || b.inr.gt(best.inr) ? b : best), null);
    return {
      backgroundColor: "transparent",
      animation: false,
      textStyle: { color: ink.secondary, fontFamily: "inherit" },
      grid: { left: 8, right: 16, top: 24, bottom: 8, containLabel: true },
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "shadow" },
        backgroundColor: SURFACE[mode],
        borderColor: ink.grid,
        textStyle: { color: ink.primary, fontSize: 12 },
        formatter: (params: unknown) => {
          const i = (params as { dataIndex: number }[])[0]?.dataIndex;
          const b = i === undefined ? undefined : bars[i];
          if (!b) return "";
          return `<div style="font-weight:600;margin-bottom:4px">${b.label}</div>${t("spending.spent")}<span style="float:right;margin-left:16px;font-variant-numeric:tabular-nums">${fmtMoney(b.inr, "INR", 0)}</span>${b === top && bars.length > 1 ? `<br/>${t("spending.when.mostInMonths")}` : ""}`;
        },
      },
      xAxis: { type: "category", data: bars.map((b) => b.label), axisLine: { lineStyle: { color: ink.grid } }, axisTick: { show: false }, axisLabel: { color: ink.secondary, hideOverlap: true } },
      yAxis: { type: "value", axisLabel: { color: ink.secondary, formatter: (v: number) => fmtInrCompact(D(v)) }, splitLine: { lineStyle: { color: ink.grid } }, axisLine: { show: false } },
      series: [
        {
          name: t("spending.spent"),
          type: "bar",
          barMaxWidth: 36,
          label: { show: bars.length <= 12, position: "top", color: ink.primary, fontSize: 11, formatter: (p) => (bars[p.dataIndex] ? fmtInrCompact(bars[p.dataIndex]!.inr) : "") },
          data: bars.map((b) => ({
            value: b.inr.toNumber(),
            itemStyle: { color: b === top && bars.length > 1 ? ASSET_CLASS_COLORS.real_estate[mode] : ASSET_CLASS_COLORS.equity[mode], borderRadius: b.inr.lt(0) ? [0, 0, 3, 3] : [3, 3, 0, 0] },
          })),
        },
      ],
    };
  }, [bars, mode]);
  return <ReactECharts option={option} notMerge style={{ height: 260, width: "100%" }} />;
}
