import { useMemo } from "react";
import ReactECharts from "echarts-for-react";
import type { EChartsOption } from "echarts";
import { ACCENT, ASSET_CLASS_COLORS, INK, SURFACE, usePrefersDark } from "@/features/dashboard/palette";
import { D, type Dec } from "@/core/model/decimal";
import { fmtInrCompact, fmtMoney } from "@/ui/format";
import { t } from "@/strings";

export interface MonthBar {
  /** YYYY-MM. */
  month: string;
  label: string;
  inr: Dec;
  /** Beside it, what is to be reimbursed of the month's spending; drawn on top of the bar, lighter. */
  claim?: Dec;
}

/**
 * What was spent each month; the month most was spent in stands out. `own`: the bars are the owner's own spending, and what is
 * to be reimbursed stands on top of each, lighter, so that both are seen and only the first is counted.
 */
export function SpendingChart({ bars, own = false }: { bars: MonthBar[]; own?: boolean }) {
  const mode = usePrefersDark() ? "dark" : "light";
  const option = useMemo<EChartsOption>(() => {
    const ink = INK[mode];
    const top = bars.reduce<MonthBar | null>((best, b) => (best === null || b.inr.gt(best.inr) ? b : best), null);
    const claimed = own && bars.some((b) => b.claim?.gt(0));
    const row = (name: string, amount: Dec) => `${name}<span style="float:right;margin-left:16px;font-variant-numeric:tabular-nums">${fmtMoney(amount, "INR", 0)}</span>`;
    return {
      backgroundColor: "transparent",
      animation: false,
      textStyle: { color: ink.secondary, fontFamily: "inherit" },
      grid: { left: 8, right: 16, top: claimed ? 36 : 24, bottom: 8, containLabel: true },
      legend: claimed ? { top: 0, right: 8, itemWidth: 12, itemHeight: 8, textStyle: { color: ink.secondary, fontSize: 11 }, data: [t("spending.whose.own"), t("spending.claim.chart")] } : undefined,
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
          const lines = [row(own ? t("spending.whose.own") : t("spending.spent"), b.inr), ...(claimed ? [row(t("spending.claim.chart"), b.claim ?? D(0))] : [])];
          return `<div style="font-weight:600;margin-bottom:4px">${b.label}</div>${lines.join("<br/>")}${b === top && bars.length > 1 ? `<br/>${t("spending.when.mostInMonths")}` : ""}`;
        },
      },
      xAxis: { type: "category", data: bars.map((b) => b.label), axisLine: { lineStyle: { color: ink.grid } }, axisTick: { show: false }, axisLabel: { color: ink.secondary, hideOverlap: true } },
      yAxis: { type: "value", axisLabel: { color: ink.secondary, formatter: (v: number) => fmtInrCompact(D(v)) }, splitLine: { lineStyle: { color: ink.grid } }, axisLine: { show: false } },
      series: [
        {
          name: own ? t("spending.whose.own") : t("spending.spent"),
          type: "bar",
          stack: "month",
          barMaxWidth: 36,
          itemStyle: { color: ASSET_CLASS_COLORS.equity[mode] },
          label: { show: bars.length <= 12, position: "top", color: ink.primary, fontSize: 11, formatter: (p) => (bars[p.dataIndex] ? fmtInrCompact(bars[p.dataIndex]!.inr) : "") },
          data: bars.map((b) => ({
            value: b.inr.toNumber(),
            itemStyle: { color: b === top && bars.length > 1 ? ACCENT[mode] : ASSET_CLASS_COLORS.equity[mode], borderRadius: b.inr.lt(0) ? [0, 0, 3, 3] : [3, 3, 0, 0] },
          })),
        },
        ...(claimed
          ? [
              {
                name: t("spending.claim.chart"),
                type: "bar" as const,
                stack: "month",
                barMaxWidth: 36,
                itemStyle: { color: ASSET_CLASS_COLORS.gold[mode], opacity: 0.45, borderRadius: [3, 3, 0, 0] as [number, number, number, number] },
                data: bars.map((b) => Math.max(0, b.claim?.toNumber() ?? 0)),
              },
            ]
          : []),
      ],
    };
  }, [bars, mode, own]);
  return <ReactECharts option={option} notMerge style={{ height: 260, width: "100%" }} />;
}
