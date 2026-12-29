import { useMemo } from "react";
import ReactECharts from "echarts-for-react";
import type { EChartsOption } from "echarts";
import type { NetWorthPoint } from "@/core/engine/networth";
import type { AssetClass } from "@/core/model/enums";
import { D } from "@/core/model/decimal";
import { fmtDate, fmtInrCompact, fmtMoney } from "@/ui/format";
import { ASSET_CLASS_LABELS } from "@/ui/labels";
import { t } from "@/strings";
import { ASSET_CLASS_COLORS, classColour, INK, STACK_ORDER, SURFACE, usePrefersDark } from "./palette";

export function NetWorthChart({ points }: { points: NetWorthPoint[] }) {
  const dark = usePrefersDark();
  const mode = dark ? "dark" : "light";

  const option = useMemo<EChartsOption>(() => {
    const ink = INK[mode];
    const surface = SURFACE[mode];
    const present = STACK_ORDER.filter((c) => points.some((p) => !(p.byAssetClass[c] ?? D(0)).isZero()));
    const hasLiabilities = points.some((p) => !p.liabilitiesInr.isZero());
    const toTs = (iso: string) => new Date(iso + "T00:00:00Z").getTime();
    const netWorth = t("terms.netWorth");

    const series: NonNullable<EChartsOption["series"]> = present.map((c) => ({
      name: ASSET_CLASS_LABELS[c],
      type: "line",
      stack: "assets",
      symbol: "none",
      smooth: false,
      // 2px surface-coloured edge = the gap between stacked fills
      lineStyle: { width: 2, color: surface },
      areaStyle: { color: classColour(c)[mode], opacity: 0.9 },
      itemStyle: { color: classColour(c)[mode] },
      emphasis: { focus: "series" },
      data: points.map((p) => [toTs(p.date), (p.byAssetClass[c] ?? D(0)).toNumber()]),
    }));
    if (hasLiabilities) {
      series.push({
        name: t("dashboard.tiles.cardsOwe"),
        type: "line",
        stack: "liabilities",
        symbol: "none",
        lineStyle: { width: 2, color: surface },
        areaStyle: { color: ASSET_CLASS_COLORS.liability[mode], opacity: 0.9 },
        itemStyle: { color: ASSET_CLASS_COLORS.liability[mode] },
        data: points.map((p) => [toTs(p.date), p.liabilitiesInr.toNumber()]),
      });
      series.push({
        name: netWorth,
        type: "line",
        symbol: "none",
        lineStyle: { width: 2, color: ink.primary },
        itemStyle: { color: ink.primary },
        data: points.map((p) => [toTs(p.date), p.totalInr.toNumber()]),
        z: 10,
      });
    }

    return {
      backgroundColor: "transparent",
      animation: false,
      textStyle: { color: ink.secondary, fontFamily: "inherit" },
      grid: { left: 8, right: 16, top: 36, bottom: 8, containLabel: true },
      legend: { type: "scroll", top: 0, left: 0, icon: "roundRect", itemWidth: 10, itemHeight: 10, textStyle: { color: ink.secondary } },
      tooltip: {
        trigger: "axis",
        // the pointer's own labels: the day and the rupees as the app writes them, never the chart's raw figures
        axisPointer: {
          type: "cross",
          label: { backgroundColor: ink.secondary, formatter: (p) => (p.axisDimension === "x" ? fmtDate(new Date(Number(p.value)).toISOString().slice(0, 10)) : fmtInrCompact(D(Number(p.value)))) },
        },
        backgroundColor: surface,
        borderColor: ink.grid,
        textStyle: { color: ink.primary, fontSize: 12 },
        formatter: (params: unknown) => {
          const arr = params as { axisValue: number; seriesName: string; value: [number, number]; marker: string }[];
          const first = arr[0];
          if (!first) return "";
          const date = fmtDate(new Date(first.axisValue).toISOString().slice(0, 10));
          const total = points.find((p) => toTs(p.date) === first.axisValue)?.totalInr;
          const lines = arr
            .filter((s) => s.seriesName !== netWorth)
            .map((s) => `${s.marker} ${s.seriesName}<span style="float:right;margin-left:16px;font-variant-numeric:tabular-nums">${fmtMoney(D(s.value[1]), "INR", 0)}</span>`);
          return `<div style="font-weight:600;margin-bottom:4px">${date}</div>${lines.join("<br/>")}<div style="border-top:1px solid ${ink.grid};margin-top:4px;padding-top:4px;font-weight:600">${netWorth}<span style="float:right;margin-left:16px;font-variant-numeric:tabular-nums">${fmtMoney(total ?? D(0), "INR", 0)}</span></div>`;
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
        axisLabel: { color: ink.secondary, formatter: (v: number) => fmtInrCompact(D(v)) },
        splitLine: { lineStyle: { color: ink.grid } },
        axisLine: { show: false },
      },
      series,
    };
  }, [points, mode]);

  return <ReactECharts option={option} notMerge style={{ height: 340, width: "100%" }} />;
}

export type { AssetClass };
