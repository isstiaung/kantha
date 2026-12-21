import { useMemo, useState } from "react";
import { allocation, rebalanceMoves, type Allocation, type AllocationRow } from "@/core/analytics";
import { OUTSIDE_PART_LABELS, outsidePortfolio } from "@/core/analytics/networthSplit";
import { D, type Dec } from "@/core/model/decimal";
import { today } from "@/core/model/dates";
import { ASSET_CLASSES, GEOGRAPHIES, TARGET_DIMENSIONS, type AssetClass, type TargetDimension } from "@/core/model/enums";
import { perform } from "@/core/decisions";
import { useDbMutation } from "@/app/queries";
import { Badge, Button, Card, EmptyState, ErrorText, Input, loadGate, PageHeader, Table, Td, Th } from "@/ui/primitives";
import { fmtInrCompact, fmtMoney, fmtPct } from "@/ui/format";
import { ASSET_CLASS_LABELS, GEO_LABELS } from "@/ui/labels";
import { ASSET_CLASS_COLORS, INK, usePrefersDark } from "@/features/dashboard/palette";
import { useAnalytics } from "@/features/returns/useAnalytics";
import { useTargets } from "./hooks";

const DIM_LABELS: Record<TargetDimension, string> = { asset_class: "Asset class", geography: "Geography", currency: "Currency" };

/** Keys the editor always offers for a dimension, before anything the ledger or targets add. */
function baseKeys(dimension: TargetDimension): string[] {
  switch (dimension) {
    case "asset_class":
      return ASSET_CLASSES.filter((c) => c !== "projected" && c !== "liability");
    case "geography":
      return [...GEOGRAPHIES];
    case "currency":
      return ["INR", "USD"];
  }
}

function keyLabel(dimension: TargetDimension, key: string): string {
  if (dimension === "asset_class") return ASSET_CLASS_LABELS[key as AssetClass] ?? key;
  if (dimension === "geography") return GEO_LABELS[key as keyof typeof GEO_LABELS] ?? key;
  return key;
}

export function AllocationPage() {
  const { analytics, isLoading, error: analyticsError } = useAnalytics();
  const targets = useTargets();
  const dark = usePrefersDark();
  const [dimension, setDimension] = useState<TargetDimension>("asset_class");
  const [universe, setUniverse] = useState<"portfolio" | "networth">("networth");
  const [draft, setDraft] = useState<Record<string, string> | null>(null);
  const save = useDbMutation((db, rows: { key: string; targetPct: Dec }[]) => perform(db, "targets.replace", { dimension, rows }));

  const asOf = today();
  const valued = useMemo(() => (analytics ? analytics.valuedAt(asOf) : []), [analytics, asOf]);
  const alloc = useMemo<Allocation | null>(() => (targets.data ? allocation(valued, targets.data, dimension, { universe }) : null), [valued, targets.data, dimension, universe]);
  const outside = useMemo(() => (universe === "portfolio" ? outsidePortfolio(valued) : null), [valued, universe]);
  const moves = useMemo(() => (alloc ? rebalanceMoves(alloc) : []), [alloc]);

  if (analyticsError || targets.error) return loadGate([{ isPending: false, error: analyticsError ?? targets.error }], "the allocation");
  if (isLoading || targets.isLoading) return <div className="text-sm text-neutral-500">Loading…</div>;
  if (!analytics || !alloc) return <EmptyState title="No data yet" hint="Add accounts and transactions first." />;

  const rowByKey = new Map(alloc.rows.map((r) => [r.key, r]));
  const keys = [...new Set([...baseKeys(dimension), ...alloc.rows.map((r) => r.key)])];
  const editing = draft !== null;
  const draftTotal = editing ? keys.reduce((acc, k) => acc + (parseFloat(draft[k] ?? "") || 0), 0) : alloc.targetTotalPct.toNumber();
  const hasTargets = alloc.rows.some((r) => r.targetPct !== null);

  const startEdit = () => {
    const d: Record<string, string> = {};
    for (const k of keys) {
      const t = rowByKey.get(k)?.targetPct;
      d[k] = t ? t.toFixed() : "";
    }
    setDraft(d);
  };
  const commit = () => {
    if (!draft) return;
    const rows = Object.entries(draft)
      .filter(([, v]) => v.trim() !== "" && !Number.isNaN(parseFloat(v)))
      // a target is a share of the whole: anything outside 0..100 is a typo
      .map(([key, v]) => ({ key, targetPct: D(Math.min(100, Math.max(0, parseFloat(v.trim())))) }));
    save.mutate(rows, { onSuccess: () => setDraft(null) });
  };

  return (
    <>
      <PageHeader
        title="Allocation"
        subtitle={`${alloc.universe === "portfolio" ? "Portfolio (investment accounts)" : "Net worth (everything)"} · ${fmtMoney(alloc.totalInr, "INR", 0)}${alloc.unpricedCount ? ` · ${alloc.unpricedCount} unpriced` : ""}`}
        actions={
          <div className="flex items-center gap-3">
            <div className="flex gap-1">
              {TARGET_DIMENSIONS.map((d) => (
                <Button key={d} size="sm" variant={dimension === d ? "primary" : "secondary"} disabled={editing} onClick={() => setDimension(d)}>
                  {DIM_LABELS[d]}
                </Button>
              ))}
            </div>
            <div className="flex gap-1">
              <Button size="sm" variant={universe === "portfolio" ? "primary" : "ghost"} onClick={() => setUniverse("portfolio")}>
                Portfolio
              </Button>
              <Button size="sm" variant={universe === "networth" ? "primary" : "ghost"} onClick={() => setUniverse("networth")}>
                Net worth
              </Button>
            </div>
          </div>
        }
      />

      {outside && outside.parts.length > 0 && (
        <p className="mb-3 text-xs text-neutral-500">
          Investments only. Not in here: {outside.parts.map((p) => `${OUTSIDE_PART_LABELS[p.part]} ${fmtMoney(p.valueInr, "INR", 0)}`).join(", ")}. Net worth includes everything.
        </p>
      )}
      <div className="mb-4 grid grid-cols-3 gap-4">
        <Card className="col-span-2 p-4">
          <div className="mb-3 flex items-center justify-between">
            <div className="text-xs font-medium text-neutral-600 dark:text-neutral-400">Targets and drift by {DIM_LABELS[dimension].toLowerCase()}</div>
            <div className="flex items-center gap-2">
              {hasTargets && !editing && (
                <Badge tone={Math.abs(alloc.targetTotalPct.toNumber() - 100) < 0.01 ? "green" : "amber"}>targets sum to {fmtPct(alloc.targetTotalPct.toNumber(), 1)}</Badge>
              )}
              {editing && <Badge tone={Math.abs(draftTotal - 100) < 0.01 ? "green" : "amber"}>draft sums to {fmtPct(draftTotal, 1)}</Badge>}
              {editing ? (
                <>
                  <Button size="sm" onClick={() => setDraft(null)}>
                    Cancel
                  </Button>
                  <Button size="sm" variant="primary" disabled={save.isPending} onClick={commit}>
                    Save targets
                  </Button>
                </>
              ) : (
                <Button size="sm" onClick={startEdit}>
                  Edit targets
                </Button>
              )}
            </div>
          </div>
          {save.error && <div className="mb-2"><ErrorText error={save.error} /></div>}
          <Table>
            <thead>
              <tr>
                <Th>{DIM_LABELS[dimension]}</Th>
                <Th right>Value</Th>
                <Th right>Actual</Th>
                <Th right>Target</Th>
                <Th right>Drift</Th>
                <Th className="w-1/3">Actual vs target</Th>
              </tr>
            </thead>
            <tbody>
              {keys.map((key) => {
                const r: AllocationRow = rowByKey.get(key) ?? { key, targetPct: null, actualPct: D(0), valueInr: D(0), gapInr: null, gapPct: null };
                const color = dimension === "asset_class" ? ASSET_CLASS_COLORS[key as AssetClass]?.[dark ? "dark" : "light"] : undefined;
                return (
                  <tr key={key}>
                    <Td className="whitespace-nowrap">
                      {color && <span className="mr-2 inline-block h-2.5 w-2.5 rounded-sm align-middle" style={{ background: color }} />}
                      {keyLabel(dimension, key)}
                    </Td>
                    <Td right className="whitespace-nowrap">{fmtMoney(r.valueInr, "INR", 0)}</Td>
                    <Td right>{fmtPct(r.actualPct.toNumber())}</Td>
                    <Td right className="whitespace-nowrap">
                      {editing ? (
                        <Input
                          type="number"
                          step="0.5"
                          min={0}
                          max={100}
                          className="num w-20 py-0.5 text-right"
                          value={draft[key] ?? ""}
                          placeholder="—"
                          onChange={(e) => setDraft((d) => ({ ...(d ?? {}), [key]: e.target.value }))}
                        />
                      ) : (
                        <span className={r.targetPct === null ? "text-neutral-400" : ""}>{r.targetPct === null ? "—" : fmtPct(r.targetPct.toNumber())}</span>
                      )}
                    </Td>
                    <Td right className="whitespace-nowrap">
                      {r.gapInr === null ? (
                        <span className="text-neutral-400">—</span>
                      ) : (
                        <span className={r.gapInr.gt(0) ? "text-emerald-700 dark:text-emerald-400" : r.gapInr.lt(0) ? "text-red-700 dark:text-red-400" : ""} title={fmtMoney(r.gapInr, "INR")}>
                          {r.gapInr.gt(0) ? "+" : ""}
                          {fmtInrCompact(r.gapInr)} ({r.gapPct!.gt(0) ? "+" : ""}
                          {fmtPct(r.gapPct!.toNumber())})
                        </span>
                      )}
                    </Td>
                    <Td>
                      <DriftBar actual={r.actualPct.toNumber()} target={r.targetPct?.toNumber() ?? null} color={color ?? (dark ? INK.dark.secondary : INK.light.secondary)} />
                    </Td>
                  </tr>
                );
              })}
            </tbody>
          </Table>
        </Card>

        <Card className="p-4">
          <div className="mb-2 text-xs font-medium text-neutral-600 dark:text-neutral-400">To rebalance</div>
          {!hasTargets ? (
            <div className="text-sm text-neutral-500">Set targets to see what to move.</div>
          ) : moves.length === 0 ? (
            <div className="text-sm text-neutral-500">Within tolerance. Nothing worth moving.</div>
          ) : (
            <ul className="flex flex-col gap-2 text-sm">
              {moves.map((m, i) => (
                <li key={i} className="rounded-md border border-neutral-200 px-3 py-2 dark:border-neutral-800">
                  Move <span className="num font-semibold">{fmtMoney(m.amountInr, "INR", 0)}</span>
                  <div className="mt-0.5 text-xs text-neutral-500">
                    from <span className="font-medium text-neutral-700 dark:text-neutral-300">{keyLabel(dimension, m.fromKey)}</span> to{" "}
                    <span className="font-medium text-neutral-700 dark:text-neutral-300">{keyLabel(dimension, m.toKey)}</span>
                  </div>
                </li>
              ))}
            </ul>
          )}
          <p className="mt-3 text-[11px] text-neutral-500">Moves under ₹1,000 are hidden. Keys without a target are left as they are.</p>
        </Card>
      </div>
    </>
  );
}

/** Two thin bars on a 0-100% track: filled = actual, outlined marker = target. */
function DriftBar({ actual, target, color }: { actual: number; target: number | null; color: string }) {
  const clamp = (v: number) => Math.max(0, Math.min(100, v));
  return (
    <div className="relative h-4 w-full rounded-sm bg-neutral-100 dark:bg-neutral-800" title={target === null ? fmtPct(actual) : `actual ${fmtPct(actual)} · target ${fmtPct(target)}`}>
      <div className="absolute inset-y-1 left-0 rounded-sm" style={{ width: `${clamp(actual)}%`, background: color, opacity: 0.85 }} />
      {target !== null && <div className="absolute inset-y-0 w-0.5 bg-neutral-900 dark:bg-neutral-100" style={{ left: `calc(${clamp(target)}% - 1px)` }} />}
    </div>
  );
}
