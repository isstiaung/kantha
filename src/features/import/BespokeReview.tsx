// Review step for files a bespoke parser recognised: which parser, what it read,
// which instruments it touches and which statement checkpoints it carries.

import { useMemo } from "react";
import type { Account, Instrument } from "@/core/db/schema";
import { defaultsForParser, type BespokeParser, type Detection, type InstrumentRef, type ParseResult } from "@/core/importers";
import type { InstrumentSeen } from "@/core/importers/bespoke/types";
import { ACCOUNT_TYPE_LABELS, KIND_LABELS } from "@/ui/labels";
import { fmtDate, fmtMoney, fmtQty } from "@/ui/format";
import { Badge, Card, Table, Td, Th } from "@/ui/primitives";

export interface BespokeFile {
  filename: string;
  path: string;
  result: ParseResult | null;
  error?: string;
}

function refLabel(ref: InstrumentRef): string {
  return ref.name ?? ref.symbol ?? ref.isin ?? "?";
}

function refKey(ref: InstrumentRef): string {
  return `${ref.isin ?? ""}|${ref.symbol ?? ""}|${ref.name ?? ""}`;
}

/** Mirror of the resolver's match order so the preview says what will happen at commit. */
function matchExisting(ref: InstrumentRef, instruments: readonly Instrument[]): Instrument | undefined {
  const isin = ref.isin?.trim().toUpperCase();
  const symbol = ref.symbol?.trim().toUpperCase();
  const name = ref.name?.trim().toLowerCase();
  if (isin) {
    const hit = instruments.find((i) => i.isin?.toUpperCase() === isin);
    if (hit) return hit;
  }
  if (symbol) {
    const hit = instruments.find((i) => i.symbol?.toUpperCase() === symbol);
    if (hit) return hit;
  }
  if (name) return instruments.find((i) => i.name.trim().toLowerCase() === name);
  return undefined;
}

export function BespokeReview({
  parser,
  detections,
  account,
  files,
  instruments,
}: {
  parser: BespokeParser;
  detections: Detection[];
  account: Account;
  files: BespokeFile[];
  instruments: readonly Instrument[];
}) {
  const confidence = detections.find((d) => d.parser.id === parser.id)?.confidence;
  const typeMismatch = !parser.accountTypes.includes(account.type);

  const warnings = useMemo(() => files.flatMap((f) => (f.result?.warnings ?? []).map((w) => ({ file: f.filename, text: w }))), [files]);
  const seen = useMemo(() => {
    const map = new Map<string, { ref: InstrumentRef; existing: Instrument | undefined; kind: string; rows: number }>();
    for (const f of files) {
      if (!f.result) continue;
      const counts = new Map<string, number>();
      for (const r of f.result.rows) if (r.instrumentRef) counts.set(refKey(r.instrumentRef), (counts.get(refKey(r.instrumentRef)) ?? 0) + 1);
      for (const ref of f.result.instrumentsSeen) {
        const key = refKey(ref);
        const cur = map.get(key);
        if (cur) {
          cur.rows += counts.get(key) ?? 0;
          continue;
        }
        const existing = matchExisting(ref, instruments);
        // what the parser said it met (kind, currency, fixed-income terms) shapes the preview exactly as it shapes the import
        const seen = ref as InstrumentSeen;
        const kind = existing
          ? existing.kind
          : defaultsForParser(parser.id, {
              ...(ref.isin ? { isin: ref.isin } : {}),
              ...(ref.symbol ? { symbol: ref.symbol } : {}),
              ...(ref.name ? { name: ref.name } : {}),
              ...(seen.kind ? { kind: seen.kind } : {}),
              ...(seen.currency ? { currency: seen.currency } : {}),
              ...(seen.terms ? { terms: seen.terms } : {}),
            }).kind;
        map.set(key, { ref, existing, kind, rows: counts.get(key) ?? 0 });
      }
    }
    return [...map.values()].sort((a, b) => refLabel(a.ref).localeCompare(refLabel(b.ref)));
  }, [files, instruments, parser.id]);
  const checkpoints = useMemo(() => files.flatMap((f) => (f.result?.checkpoints ?? []).map((c) => ({ file: f.filename, ...c }))), [files]);
  const income = useMemo(() => files.flatMap((f) => f.result?.reportedIncome ?? []), [files]);
  const periods = useMemo(() => files.flatMap((f) => (f.result?.period ? [{ file: f.filename, ...f.result.period }] : [])), [files]);
  const newCount = seen.filter((s) => !s.existing).length;

  return (
    <div className="flex flex-col gap-4">
      <Card className="p-4">
        <div className="flex flex-wrap items-center gap-3 text-sm">
          <span className="font-medium">{parser.label}</span>
          {confidence !== undefined && <Badge tone={confidence >= 0.8 ? "green" : "amber"}>{Math.round(confidence * 100)}% match</Badge>}
          {typeMismatch && (
            <Badge tone="red">
              This file belongs in a {parser.accountTypes.map((t) => ACCOUNT_TYPE_LABELS[t] ?? t).join(" / ")} account; {account.name} is a {ACCOUNT_TYPE_LABELS[account.type]} account
            </Badge>
          )}
        </div>
        {files.some((f) => f.error) && (
          <ul className="mt-3 text-xs text-red-700 dark:text-red-400">
            {files.filter((f) => f.error).map((f) => (
              <li key={f.path}>
                {f.filename}: {f.error}
              </li>
            ))}
          </ul>
        )}
        {warnings.length > 0 && (
          <details className="mt-3 text-xs">
            <summary className="cursor-pointer text-amber-800 dark:text-amber-300">{warnings.length} parser notes</summary>
            <ul className="mt-1 max-h-40 overflow-auto text-neutral-600 dark:text-neutral-400">
              {warnings.slice(0, 200).map((w, i) => (
                <li key={i}>
                  {files.length > 1 ? `${w.file}: ` : ""}
                  {w.text}
                </li>
              ))}
            </ul>
          </details>
        )}
      </Card>

      {seen.length > 0 && (
        <Card className="p-4">
          <div className="mb-2 flex items-center gap-3 text-sm">
            <span className="font-medium">Instruments</span>
            <span className="text-xs text-neutral-500">
              {seen.length} referenced · {newCount} will be created · {seen.length - newCount} match existing
            </span>
          </div>
          <div className="max-h-64 overflow-auto">
            <Table>
              <thead>
                <tr>
                  <Th>In file</Th>
                  <Th>ISIN</Th>
                  <Th>Symbol</Th>
                  <Th>Resolves to</Th>
                  <Th right>Rows</Th>
                </tr>
              </thead>
              <tbody>
                {seen.map((s) => (
                  <tr key={refKey(s.ref)}>
                    <Td className="max-w-xs truncate">{refLabel(s.ref)}</Td>
                    <Td className="mono text-xs">{s.ref.isin ?? ""}</Td>
                    <Td className="mono text-xs">{s.ref.symbol ?? ""}</Td>
                    <Td>
                      {s.existing ? (
                        <span className="text-xs">
                          <Badge tone="green">existing</Badge> {s.existing.name}
                        </span>
                      ) : (
                        <span className="text-xs">
                          <Badge tone="amber">new</Badge> {KIND_LABELS[s.kind as keyof typeof KIND_LABELS] ?? s.kind}
                        </span>
                      )}
                    </Td>
                    <Td right className="num">{s.rows}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          </div>
        </Card>
      )}

      {income.length > 0 && (
        <Card className="p-4">
          <div className="mb-1 text-sm font-medium">Reported dividends &amp; interest</div>
          <div className="text-xs text-neutral-600 dark:text-neutral-400">
            {income.filter((i) => i.kind === "DIVIDEND").length} dividend and {income.filter((i) => i.kind === "INTEREST").length} interest payments, {income.reduce((n, i) => n.plus(i.amount), income[0]!.amount.minus(income[0]!.amount)).toFixed(2)} {income[0]!.currency} in all. They were paid to your bank, not to this account, so they are not booked here: after the import each one is matched to the bank credit of the same amount (or 90% of it after TDS) within 60 days of the ex-date, and that credit becomes the instrument's dividend or interest. Unmatched ones show on the Reconcile page.
          </div>
          {periods.length > 0 && (
            <div className="mt-2 text-xs text-neutral-500">
              Covers {periods.map((p) => `${fmtDate(p.from)} – ${fmtDate(p.to)}`).join(", ")}. An earlier import of the same or a shorter period inside it is replaced; the same file again is skipped.
            </div>
          )}
        </Card>
      )}

      {checkpoints.length > 0 && (
        <Card className="p-4">
          <div className="mb-2 text-sm font-medium">Statement checkpoints</div>
          <ul className="grid grid-cols-2 gap-x-6 gap-y-0.5 text-xs">
            {checkpoints.slice(0, 40).map((c, i) => (
              <li key={i} className="flex justify-between gap-3">
                <span className="truncate">
                  {fmtDate(c.date)} · {c.kind === "balance" ? "balance" : refLabel(c.instrumentRef ?? {})}
                  {c.note ? ` · ${c.note}` : ""}
                </span>
                <span className="num whitespace-nowrap text-neutral-500">
                  {c.quantity ? `${fmtQty(c.quantity)} units` : ""}
                  {c.quantity && c.value ? " · " : ""}
                  {c.value ? fmtMoney(c.value, c.currency) : ""}
                </span>
              </li>
            ))}
            {checkpoints.length > 40 && <li className="text-neutral-500">… {checkpoints.length - 40} more</li>}
          </ul>
        </Card>
      )}
    </div>
  );
}
