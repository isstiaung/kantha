// Sources: every source of the import plan, where it stands, what was imported for it and what may still be missing; and
// every format the app reads. Read-only: the Import button takes the source's account to the Import page.
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { useDb } from "@/app/DbProvider";
import { today } from "@/core/model/dates";
import { dueNow, guideById, sourcesOverview, whatTheAppReads, DUE_STATUS_LABELS, SOURCE_STATUS_LABELS, type SourceAccount, type SourceDue, type SourceRow, type SourceStatus } from "@/core/settle";
import { Badge, Button, Card, ErrorText, PageHeader } from "@/ui/primitives";
import { fmtDate } from "@/ui/format";
import { ACCOUNT_TYPE_LABELS } from "@/ui/labels";
import { readerLabel } from "@/ui/readerLabel";
import { GuideDetails } from "@/features/reconcile/GuideDetails";

const STATUS_TONE: Record<SourceStatus, "green" | "amber" | "blue" | "neutral"> = { imported: "green", partly: "amber", account_only: "blue", not_started: "neutral" };

function span(from: string | null, to: string | null): string {
  if (!from && !to) return "—";
  return from === to ? fmtDate(from) : `${fmtDate(from)} to ${fmtDate(to)}`;
}

function accountLabel(a: Pick<SourceAccount, "institution" | "name">): string {
  return `${a.institution} · ${a.name}`;
}

function GapsText({ accounts }: { accounts: SourceAccount[] }) {
  const parts = accounts.flatMap((a) => {
    if (a.gaps.length === 0) return [];
    const prefix = accounts.length > 1 ? `${a.name}: ` : "";
    const list = a.gaps.map((g) => g.label).join(", ") + (a.moreGaps > 0 ? `, and ${a.moreGaps} more` : "");
    return [`${prefix}no statement ${list}`];
  });
  if (parts.length === 0) return <span className="text-neutral-400">{accounts.some((a) => a.rows > 0) ? "none found" : "—"}</span>;
  return <span className="text-amber-700 dark:text-amber-400">{parts.join("; ")}</span>;
}

function GuideBlock({ id }: { id: string }) {
  let g;
  try {
    g = guideById(id);
  } catch {
    return <div className="text-xs text-red-600">Unknown document guide {id}</div>;
  }
  return (
    <div className="text-xs">
      <div className="font-medium">
        {g.institution}: {g.title} {g.urgent && <Badge tone="red">get it now</Badge>}
      </div>
      <GuideDetails g={g} />
    </div>
  );
}

/** "Next: 15/11/2026", or a Due / Overdue chip with the date it came due. */
function DueText({ due }: { due: SourceDue | null }) {
  if (!due || due.status === "not_started") return null;
  // a document issued only when something happens (a card's bill) with nothing since its last one: none is coming
  if (!due.nextDue) return <span className="text-xs text-neutral-500">Next: when there is activity</span>;
  if (due.status === "up_to_date") return <span className="text-xs text-neutral-500">Next: {fmtDate(due.nextDue)}</span>;
  return (
    <span className="inline-flex items-center gap-1 text-xs text-neutral-500">
      <Badge tone={due.status === "overdue" ? "red" : "amber"}>{DUE_STATUS_LABELS[due.status]}</Badge>
      since {fmtDate(due.nextDue)}
    </span>
  );
}

function DueItem({ s }: { s: SourceRow }) {
  const [open, setOpen] = useState(false);
  const due = s.due!;
  const target = s.accounts[0];
  return (
    <li className="border-b border-neutral-100 py-2 last:border-0 dark:border-neutral-800">
      <div className="flex flex-wrap items-center gap-3">
        <div className="min-w-0 flex-1">
          <button type="button" className="text-left text-sm font-medium hover:underline" onClick={() => setOpen((x) => !x)}>
            {s.institution} <span className="font-normal text-neutral-500">· {due.dueGuides.map((id) => guideById(id).title).join(", ")}</span>
            <span className="text-xs text-neutral-400"> {open ? "▾" : "▸"}</span>
          </button>
          <div className="text-xs text-neutral-500">
            Covered to {fmtDate(due.lastCovered)} · <DueText due={due} />
          </div>
        </div>
        <Link to={target ? `/import?account=${encodeURIComponent(target.id)}` : "/import"}>
          <Button size="sm">Import</Button>
        </Link>
      </div>
      {open && (
        <div className="mt-2 space-y-2">
          {due.dueGuides.map((id) => (
            <div key={id}>
              <GuideBlock id={id} />
              {guideById(id).cadence?.note && <div className="mt-0.5 text-xs text-neutral-500">{guideById(id).cadence!.note}</div>}
            </div>
          ))}
        </div>
      )}
    </li>
  );
}

function DueNow({ rows }: { rows: SourceRow[] }) {
  if (rows.length === 0) return null;
  return (
    <Card className="p-4">
      <h2 className="text-base font-semibold">Due now</h2>
      <p className="mb-1 text-xs text-neutral-500">Statements out since the period last imported. Open one for how to download it.</p>
      <ul>
        {rows.map((s) => (
          <DueItem key={s.id} s={s} />
        ))}
      </ul>
    </Card>
  );
}

function SourceItem({ s }: { s: SourceRow }) {
  const [open, setOpen] = useState(false);
  const target = s.accounts[0];
  return (
    <li className="border-b border-neutral-100 py-2.5 last:border-0 dark:border-neutral-800">
      <div className="flex flex-wrap items-start gap-3">
        <div className="w-28 shrink-0 pt-0.5">
          <Badge tone={STATUS_TONE[s.status]}>{SOURCE_STATUS_LABELS[s.status]}</Badge>
        </div>
        <div className="min-w-0 flex-1 space-y-0.5">
          <button type="button" className="text-left text-sm font-medium hover:underline" onClick={() => setOpen((x) => !x)}>
            {s.institution} <span className="font-normal text-neutral-500">· {s.title}</span>
            <span className="text-xs text-neutral-400"> {open ? "▾" : "▸"}</span>
          </button>
          <div className="text-xs text-neutral-600 dark:text-neutral-400">
            {s.accounts.length > 0 ? (
              s.accounts.map((a) => `${accountLabel(a)} (${ACCOUNT_TYPE_LABELS[a.type]}${a.status !== "active" ? `, ${a.status}` : ""})`).join("; ")
            ) : (
              <span className="text-neutral-400">
                No account yet; goes into {s.intendedAccount ? `${s.intendedAccount.label} (${ACCOUNT_TYPE_LABELS[s.intendedAccount.type]})` : `a ${ACCOUNT_TYPE_LABELS[s.accountType]} account`}
              </span>
            )}
          </div>
          <div className="text-xs text-neutral-500">
            Covered {span(s.from, s.to)} · {s.files.length} file{s.files.length === 1 ? "" : "s"} · gaps: <GapsText accounts={s.accounts} />
          </div>
          <DueText due={s.due} />
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {s.openItems > 0 && (
            <Link to="/reconcile" className="text-xs text-neutral-600 hover:underline dark:text-neutral-400">
              {s.openItems} to settle
            </Link>
          )}
          <Link to={target ? `/import?account=${encodeURIComponent(target.id)}` : "/import"}>
            <Button size="sm">Import</Button>
          </Link>
        </div>
      </div>
      {open && (
        <div className="mt-2 space-y-3 pl-0 sm:pl-[7.75rem]">
          {s.files.length > 0 && (
            <div className="text-xs">
              <div className="mb-1 font-medium">Files imported</div>
              <ul className="space-y-0.5">
                {s.files.map((f) => (
                  <li key={f.batchId} className="flex flex-wrap justify-between gap-x-3">
                    <span className="font-mono">{f.filename}</span>
                    <span className="text-neutral-500">
                      {span(f.from, f.to)} · {readerLabel(f.parser)}
                    </span>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {s.accounts.some((a) => a.gaps.length > 0) && (
            <div className="text-xs">
              <div className="mb-1 font-medium">Possible gaps</div>
              <ul className="space-y-0.5">
                {s.accounts.flatMap((a) =>
                  a.gaps.map((g) => (
                    <li key={`${a.id}|${g.from}`}>
                      {s.accounts.length > 1 && `${a.name}: `}
                      {g.label} <span className="text-neutral-500">· no statement covers it</span>
                    </li>
                  )),
                )}
              </ul>
            </div>
          )}
          <div className="space-y-2">
            {s.guides.map((id) => (
              <GuideBlock key={id} id={id} />
            ))}
          </div>
        </div>
      )}
    </li>
  );
}

function WhatTheAppReads() {
  const groups = whatTheAppReads();
  return (
    <Card className="p-4">
      <h2 className="text-base font-semibold">What the app reads</h2>
      <p className="mb-3 text-xs text-neutral-500">Files with a reader of their own are recognised when picked. Known layouts are read by the column mapper's presets; anything else can be mapped once by hand.</p>
      <div className="grid gap-4 md:grid-cols-2">
        {groups.map((g) => (
          <div key={g.id}>
            <div className="mb-1 text-sm font-medium">{g.label}</div>
            <ul className="space-y-1 text-xs">
              {g.readers.map((r) => (
                <li key={`${r.kind}:${r.id}`} className="flex items-start justify-between gap-3">
                  <span>
                    {r.label}
                    {r.kind === "preset" && <span className="text-neutral-500"> · column preset{r.confidence === "guess" ? ", unconfirmed" : ""}</span>}
                    {r.accountTypes.length > 0 && <span className="text-neutral-400"> · {r.accountTypes.map((t) => ACCOUNT_TYPE_LABELS[t]).join(", ")}</span>}
                  </span>
                  <span className="shrink-0 text-neutral-500">{r.formats.join(" / ")}</span>
                </li>
              ))}
            </ul>
          </div>
        ))}
      </div>
    </Card>
  );
}

export function SourcesPage() {
  const { db } = useDb();
  const asOf = today();
  const q = useQuery({ queryKey: ["sources", asOf], queryFn: () => sourcesOverview(db, asOf) });
  const t = q.data?.totals;
  return (
    <div>
      <PageHeader title="Sources" subtitle="Every institution in the plan: what is imported, the period it covers, what may be missing, and how to get each document." />
      <ErrorText error={q.error} />
      {q.isLoading && <div className="text-sm text-neutral-500">Working out where each source stands…</div>}
      {t && (
        <div className="mb-4 flex flex-wrap gap-1.5">
          <Badge tone="green">{t.imported} imported</Badge>
          <Badge tone="amber">{t.partly} partly</Badge>
          {t.account_only > 0 && <Badge tone="blue">{t.account_only} account only</Badge>}
          <Badge tone="neutral">{t.not_started} not started</Badge>
          {t.due > 0 && <Badge tone="red">{t.due} statement{t.due === 1 ? "" : "s"} due</Badge>}
        </div>
      )}
      <div className="space-y-4">
        {q.data && <DueNow rows={dueNow(q.data)} />}
        {q.data?.groups.map((g) => (
          <Card key={g.id} className="p-4">
            <h2 className="mb-1 text-base font-semibold">{g.label}</h2>
            <ul>
              {g.sources.map((s) => (
                <SourceItem key={s.id} s={s} />
              ))}
            </ul>
          </Card>
        ))}
        <WhatTheAppReads />
      </div>
    </div>
  );
}
