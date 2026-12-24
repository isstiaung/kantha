import { useMemo } from "react";
import ReactECharts from "echarts-for-react";
import type { EChartsOption } from "echarts";
import type { IsoDate } from "@/core/model/dates";
import { INK, SURFACE, usePrefersDark } from "@/features/dashboard/palette";
import { fmtDate, fmtPct } from "@/ui/format";
import { t } from "@/strings";

export interface GrowthLine {
  name: string;
  color: { light: string; dark: string };
  /** Growth-of-one index per date; null where the series cannot be valued (benchmark price gap). */
  values: (number | null)[];
  dashed?: boolean;
}

/** Growth of 100 over the period, portfolio vs benchmarks, in the dashboard's chart style. Gaps stay gaps. */
export function BenchmarkChart({ dates, lines }: { dates: IsoDate[]; lines: GrowthLine[] }) {
  const dark = usePrefersDark();
  const mode = dark ? "dark" : "light";

  const option = useMemo<EChartsOption>(() => {
    const ink = INK[mode];
    const surface = SURFACE[mode];
    const toTs = (iso: string) => new Date(iso + "T00:00:00Z").getTime();
    const series: NonNullable<EChartsOption["series"]> = lines.map((l) => ({
      name: l.name,
      type: "line",
      symbol: "none",
      smooth: false,
      connectNulls: false,
      lineStyle: { width: 2, color: l.color[mode], type: l.dashed ? "dashed" : "solid" },
      itemStyle: { color: l.color[mode] },
      emphasis: { focus: "series" },
      data: dates.map((d, i) => {
        const v = l.values[i];
        return [toTs(d), v === null || v === undefined ? null : v * 100];
      }),
    }));
    return {
      backgroundColor: "transparent",
      animation: false,
      textStyle: { color: ink.secondary, fontFamily: "inherit" },
      grid: { left: 8, right: 16, top: 36, bottom: 8, containLabel: true },
      legend: { top: 0, left: 0, icon: "roundRect", itemWidth: 10, itemHeight: 10, textStyle: { color: ink.secondary } },
      tooltip: {
        trigger: "axis",
        axisPointer: { type: "cross", label: { backgroundColor: ink.secondary } },
        backgroundColor: surface,
        borderColor: ink.grid,
        textStyle: { color: ink.primary, fontSize: 12 },
        formatter: (params: unknown) => {
          const arr = params as { axisValue: number; seriesName: string; value: [number, number | null]; marker: string }[];
          const first = arr[0];
          if (!first) return "";
          const date = new Date(first.axisValue).toISOString().slice(0, 10);
          const rows = arr.map((s) => {
            const v = s.value[1];
            const txt = v === null || v === undefined ? t("returns.chart.noPrice") : `${v.toFixed(1)} (${fmtPct(v - 100)})`;
            return `${s.marker} ${s.seriesName}<span style="float:right;margin-left:16px;font-variant-numeric:tabular-nums">${txt}</span>`;
          });
          return `<div style="font-weight:600;margin-bottom:4px">${fmtDate(date)}</div>${rows.join("<br/>")}`;
        },
      },
      xAxis: {
        type: "time",
        axisLine: { lineStyle: { color: ink.grid } },
        axisTick: { show: false },
        axisLabel: { color: ink.secondary, hideOverlap: true },
        splitLine: { show: false },
      },
      yAxis: {
        type: "value",
        scale: true,
        axisLabel: { color: ink.secondary, formatter: (v: number) => v.toFixed(0) },
        splitLine: { lineStyle: { color: ink.grid } },
        axisLine: { show: false },
      },
      series,
    };
  }, [dates, lines, mode]);

  return <ReactECharts option={option} notMerge style={{ height: 320, width: "100%" }} />;
}
