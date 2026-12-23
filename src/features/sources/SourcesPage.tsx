// Sources: every source of the import plan, where it stands, what was imported for it and what may still be missing; and
// every format the app reads. Read-only: the Import button takes the source's account to the Import page.
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "react-router";
import { useDb } from "@/app/DbProvider";
import { today } from "@/core/model/dates";
import { dueNow, guideById, sourcesOverview, whatTheAppReads, DUE_STATUS_LABELS, SOURCE_STATUS_LABELS, type SourceAccount, type SourceDue, type SourceRow, type SourceStatus } from "@/core/settle";
import { t } from "@/strings";
import { Badge, Button, Card, ErrorText, PageHeader } from "@/ui/primitives";
import { fmtDate } from "@/ui/format";
import { ACCOUNT_STATUS_LABELS, ACCOUNT_TYPE_LABELS } from "@/ui/labels";
import { readerLabel } from "@/ui/readerLabel";
import { GuideDetails } from "@/features/reconcile/GuideDetails";

const STATUS_TONE: Record<SourceStatus, "green" | "amber" | "blue" | "neutral"> = { imported: "green", partly: "amber", account_only: "blue", not_started: "neutral" };

function span(from: string | null, to: string | null): string {
  if (!from && !to) return t("app.format.none");
  return from === to ? fmtDate(from) : t("app.format.dateRange", { from: fmtDate(from), to: fmtDate(to) });
}

function accountLabel(a: Pick<SourceAccount, "institution" | "name">): string {
  return `${a.institution} · ${a.name}`;
}

function GapsText({ accounts }: { accounts: SourceAccount[] }) {
  const parts = accounts.flatMap((a) => {
    if (a.gaps.length === 0) return [];
    const listed = a.gaps.map((g) => g.label).join(", ");
    const periods = a.moreGaps > 0 ? t("sources.gaps.andMore", { periods: listed, count: a.moreGaps }) : listed;
    return [accounts.length > 1 ? t("sources.gaps.noStatementOf", { account: a.name, periods }) : t("sources.gaps.noStatement", { periods })];
  });
  if (parts.length === 0) return <span className="text-neutral-400">{accounts.some((a) => a.rows > 0) ? t("sources.gaps.noneFound") : t("app.format.none")}</span>;
  return <span className="text-amber-700 dark:text-amber-400">{parts.join("; ")}</span>;
}

function GuideBlock({ id }: { id: string }) {
  let g;
  try {
    g = guideById(id);
  } catch {
    return <div className="text-xs text-red-600">{t("sources.guide.notFound")}</div>;
  }
  return (
    <div className="text-xs">
      <div className="font-medium">
        {g.institution}: {g.title} {g.urgent && <Badge tone="red">{t("sources.guide.getItNow")}</Badge>}
      </div>
      <GuideDetails g={g} />
    </div>
  );
}

/** "Next: 15/11/2026", or a Due / Overdue chip with the date it came due. */
function DueText({ due }: { due: SourceDue | null }) {
  if (!due || due.status === "not_started") return null;
  // a document issued only when something happens (a card's bill) with nothing since its last one: none is coming
  if (!due.nextDue) return <span className="text-xs text-neutral-500">{t("sources.due.nextOnActivity")}</span>;
  if (due.status === "up_to_date") return <span className="text-xs text-neutral-500">{t("sources.due.next", { date: fmtDate(due.nextDue) })}</span>;
  return (
    <span className="inline-flex items-center gap-1 text-xs text-neutral-500">
      <Badge tone={due.status === "overdue" ? "red" : "amber"}>{DUE_STATUS_LABELS[due.status]}</Badge>
      {t("sources.due.since", { date: fmtDate(due.nextDue) })}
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
            {t("sources.due.coveredTo", { date: fmtDate(due.lastCovered) })} · <DueText due={due} />
          </div>
        </div>
        <Link to={target ? `/import?account=${encodeURIComponent(target.id)}` : "/import"}>
          <Button size="sm">{t("terms.actions.import")}</Button>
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
      <h2 className="text-base font-semibold">{t("sources.due.title")}</h2>
      <p className="mb-1 text-xs text-neutral-500">{t("sources.due.intro")}</p>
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
              s.accounts
                .map((a) =>
                  a.status !== "active"
                    ? t("sources.source.accountWithStatus", { account: accountLabel(a), type: ACCOUNT_TYPE_LABELS[a.type], status: ACCOUNT_STATUS_LABELS[a.status] })
                    : t("sources.source.account", { account: accountLabel(a), type: ACCOUNT_TYPE_LABELS[a.type] }),
                )
                .join("; ")
            ) : (
              <span className="text-neutral-400">
                {s.intendedAccount
                  ? t("sources.source.noAccountInto", { account: s.intendedAccount.label, type: ACCOUNT_TYPE_LABELS[s.intendedAccount.type] })
                  : t("sources.source.noAccountNew", { type: ACCOUNT_TYPE_LABELS[s.accountType] })}
              </span>
            )}
          </div>
          <div className="text-xs text-neutral-500">
            {t("sources.source.covered", { period: span(s.from, s.to) })} · {t("sources.source.statements", { count: s.files.length })} · {t("sources.source.gapsLabel")} <GapsText accounts={s.accounts} />
          </div>
          <DueText due={s.due} />
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {s.openItems > 0 && (
            <Link to="/reconcile" className="text-xs text-neutral-600 hover:underline dark:text-neutral-400">
              {t("sources.source.toSettle", { count: s.openItems })}
            </Link>
          )}
          <Link to={target ? `/import?account=${encodeURIComponent(target.id)}` : "/import"}>
            <Button size="sm">{t("terms.actions.import")}</Button>
          </Link>
        </div>
      </div>
      {open && (
        <div className="mt-2 space-y-3 pl-0 sm:pl-[7.75rem]">
          {s.files.length > 0 && (
            <div className="text-xs">
              <div className="mb-1 font-medium">{t("sources.source.imported")}</div>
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
              <div className="mb-1 font-medium">{t("sources.source.possibleGaps")}</div>
              <ul className="space-y-0.5">
                {s.accounts.flatMap((a) =>
                  a.gaps.map((g) => (
                    <li key={`${a.id}|${g.from}`}>
                      {s.accounts.length > 1 && `${a.name}: `}
                      {g.label} <span className="text-neutral-500">· {t("sources.source.noStatementCovers")}</span>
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
      <h2 className="text-base font-semibold">{t("sources.reads.title")}</h2>
      <p className="mb-3 text-xs text-neutral-500">{t("sources.reads.intro")}</p>
      <div className="grid gap-4 md:grid-cols-2">
        {groups.map((g) => (
          <div key={g.id}>
            <div className="mb-1 text-sm font-medium">{g.label}</div>
            <ul className="space-y-1 text-xs">
              {g.readers.map((r) => (
                <li key={`${r.kind}:${r.id}`} className="flex items-start justify-between gap-3">
                  <span>
                    {r.label}
                    {r.kind === "preset" && <span className="text-neutral-500"> · {r.confidence === "guess" ? t("sources.reads.builtInLayoutUnconfirmed") : t("sources.reads.builtInLayout")}</span>}
                    {r.accountTypes.length > 0 && <span className="text-neutral-400"> · {r.accountTypes.map((type) => ACCOUNT_TYPE_LABELS[type]).join(", ")}</span>}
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
  const totals = q.data?.totals;
  return (
    <div>
      <PageHeader title={t("sources.page.title")} subtitle={t("sources.page.subtitle")} />
      <ErrorText error={q.error} />
      {q.isLoading && <div className="text-sm text-neutral-500">{t("sources.page.loading")}</div>}
      {totals && (
        <div className="mb-4 flex flex-wrap gap-1.5">
          <Badge tone="green">{t("sources.totals.imported", { count: totals.imported })}</Badge>
          <Badge tone="amber">{t("sources.totals.partly", { count: totals.partly })}</Badge>
          {totals.account_only > 0 && <Badge tone="blue">{t("sources.totals.accountOnly", { count: totals.account_only })}</Badge>}
          <Badge tone="neutral">{t("sources.totals.notStarted", { count: totals.not_started })}</Badge>
          {totals.due > 0 && <Badge tone="red">{t("sources.totals.due", { count: totals.due })}</Badge>}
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
