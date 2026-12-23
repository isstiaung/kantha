import { useMemo } from "react";
import ReactECharts from "echarts-for-react";
import type { EChartsOption } from "echarts";
import type { CashFlowTotals } from "@/core/cashflow";
import { ASSET_CLASS_COLORS, INK, SURFACE, usePrefersDark } from "@/features/dashboard/palette";
import { fmtInrCompact } from "@/ui/format";
import { D } from "@/core/model/decimal";
import { t } from "@/strings";

export interface SavingsBar {
  label: string;
  totals: CashFlowTotals;
  /** The savings rate as the table shows it. */
  rate: string;
}

/** Income beside what was saved of it, per period; the savings rate is written over the saved bar. */
export function SavingsChart({ bars }: { bars: SavingsBar[] }) {
  const mode = usePrefersDark() ? "dark" : "light";
  const option = useMemo<EChartsOption>(() => {
    const ink = INK[mode];
    const labelled = bars.length <= 24;
    return {
      backgroundColor: "transparent",
      animation: false,
      textStyle: { color: ink.secondary, fontFamily: "inherit" },
      grid: { left: 8, right: 16, top: 40, bottom: 8, containLabel: true },
      legend: { top: 0, left: 0, icon: "roundRect", itemWidth: 10, itemHeight: 10, textStyle: { color: ink.secondary } },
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
          const row = (k: string, v: string) => `${k}<span style="float:right;margin-left:16px;font-variant-numeric:tabular-nums">${v}</span>`;
          return `<div style="font-weight:600;margin-bottom:4px">${b.label}</div>${[
            row(t("terms.income"), fmtInrCompact(b.totals.income)),
            row(t("terms.spending"), fmtInrCompact(b.totals.spending)),
            row(t("terms.saved"), fmtInrCompact(b.totals.saved)),
            row(t("terms.savingsRate"), b.rate),
            row(t("terms.netInvested"), fmtInrCompact(b.totals.invested)),
          ].join("<br/>")}`;
        },
      },
      xAxis: { type: "category", data: bars.map((b) => b.label), axisLine: { lineStyle: { color: ink.grid } }, axisTick: { show: false }, axisLabel: { color: ink.secondary, hideOverlap: true } },
      yAxis: { type: "value", axisLabel: { color: ink.secondary, formatter: (v: number) => fmtInrCompact(D(v)) }, splitLine: { lineStyle: { color: ink.grid } }, axisLine: { show: false } },
      series: [
        { name: t("terms.income"), type: "bar", barGap: "10%", itemStyle: { color: ASSET_CLASS_COLORS.equity[mode], borderRadius: [3, 3, 0, 0] }, data: bars.map((b) => b.totals.income.toNumber()) },
        {
          name: t("terms.saved"),
          type: "bar",
          itemStyle: { color: ASSET_CLASS_COLORS.real_estate[mode], borderRadius: [3, 3, 0, 0] },
          label: { show: labelled, position: "top", color: ink.primary, fontSize: 11, formatter: (p) => bars[p.dataIndex]?.rate ?? "" },
          data: bars.map((b) => b.totals.saved.toNumber()),
        },
      ],
    };
  }, [bars, mode]);
  return <ReactECharts option={option} notMerge style={{ height: 300, width: "100%" }} />;
}
