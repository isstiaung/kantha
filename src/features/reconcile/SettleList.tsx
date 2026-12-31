// The To settle list at the top of Reconcile: open items ranked by money at stake, each with the document that
// settles it and where to get it; what is still to import; what was accepted, and what settled lately.
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useLocation } from "react-router";
import { useDb } from "@/app/DbProvider";
import { readAgain } from "@/app/queries";
import { guideById, itemIsOf, settleList, REOPEN_TOLERANCE, SETTLED_SHOWN_DAYS, type Acceptance, type OpenItem, type OpenItemKind, type SettleOf, type Settler } from "@/core/settle";
import { perform } from "@/core/decisions";
import { NoLongerNeeded } from "@/core/decisions/refs";
import { payoutSuggestionOf } from "@/core/fixedincome/payoutSuggestions";
import { Badge, Button, Card, Dialog, ErrorText, Field, Textarea } from "@/ui/primitives";
import { fmtMoney } from "@/ui/format";
import { GuideDetails } from "./GuideDetails";
import { D } from "@/core/model/decimal";
import { t, type StringKey } from "@/strings";
import { money, withDays } from "@/strings/format";
import { useViewState } from "@/app/viewState";
import { itemLanding } from "./landing";

/** One source's items alone, with the source's name for the line that says so. */
export type SettleOnly = SettleOf & { name: string };

/** What another page passes Reconcile to see only what is to settle for one source (the number beside it on Sources). */
export interface ReconcileState {
  settleOf?: SettleOnly;
}

function settleOnlyOf(state: unknown): SettleOnly | null {
  const of = (state as ReconcileState | null)?.settleOf;
  return of && typeof of.sourceId === "string" && typeof of.name === "string" && Array.isArray(of.accountIds) ? of : null;
}

const KIND_LABEL: Record<OpenItemKind, StringKey> = { mismatch: "reconcile.settle.kind.mismatch", doubt: "reconcile.settle.kind.doubt", gap: "reconcile.settle.kind.gap", plan: "reconcile.settle.kind.plan" };
const KIND_TONE: Record<OpenItemKind, "red" | "amber" | "blue" | "neutral"> = { mismatch: "red", doubt: "amber", gap: "blue", plan: "neutral" };
const ROUTE_LABEL: Record<OpenItem["route"], StringKey> = {
  "/accounts": "reconcile.pages.accounts",
  "/instruments": "reconcile.pages.instruments",
  "/market": "reconcile.pages.market",
  "/transfers": "reconcile.pages.transfers",
  "/transactions": "reconcile.pages.transactions",
  "/reconcile": "reconcile.pages.reconcile",
  "/import": "reconcile.pages.import",
  "/fixed-income": "reconcile.pages.fixedIncome",
};
const SHOWN = 8;
/** What an amount means: a measured difference, money with no record, or a value whose basis is unverified. */
const MEASURE_LABEL: Record<"off" | "unrecorded" | "unverified" | "plan", StringKey> = {
  off: "reconcile.settle.measure.off",
  unrecorded: "reconcile.settle.measure.unrecorded",
  unverified: "reconcile.settle.measure.unverified",
  plan: "reconcile.settle.measure.plan",
};

function period(s: Settler): string | null {
  if (s.from && s.to) return t("reconcile.settle.period.fromTo", { from: s.from, to: s.to });
  if (s.to) return t("reconcile.settle.period.upTo", { to: s.to });
  if (s.from) return t("reconcile.settle.period.from", { from: s.from });
  return null;
}

const tolerance = () => money(REOPEN_TOLERANCE, "INR");

/** When an accepted item comes back by itself: what it rests on changing, else its amount moving, else its gaining one. */
function reopens(basis: string | undefined, hasAmount: boolean): string {
  if (basis !== undefined) return t("reconcile.settle.reopens.basis");
  return hasAmount ? t("reconcile.settle.reopens.amount", { tolerance: tolerance() }) : t("reconcile.settle.reopens.gainsAmount");
}

function acceptedLine(a: Acceptance): string {
  const said = a.amount !== null ? t("reconcile.settle.accepted.lineWithAmount", { date: a.acceptedAt, amount: money(D(a.amount), a.currency ?? "INR"), reason: a.reason }) : t("reconcile.settle.accepted.line", { date: a.acceptedAt, reason: a.reason });
  return `${said} ${reopens(a.basis, a.amount !== null)}`;
}

function SettlerView({ s, at }: { s: Settler; at: string }) {
  const [open, setOpen] = useViewState(`settler ${at}`, false);
  let g;
  try {
    g = guideById(s.guideId);
  } catch {
    return <div className="text-xs text-red-600">{t("reconcile.settle.settler.noGuide", { id: s.guideId })}</div>;
  }
  const p = period(s);
  return (
    <div className="text-xs">
      <button type="button" className="text-left text-neutral-700 hover:underline dark:text-neutral-300" onClick={() => setOpen((x) => !x)}>
        <span className="font-medium">{t("reconcile.settle.settler.name", { institution: g.institution, title: g.title })}</span>
        {p && <span className="text-neutral-500"> · {p}</span>}
        {g.urgent && <Badge tone="red">{t("reconcile.settle.settler.getItNow")}</Badge>}
        <span className="text-neutral-400"> {open ? "▾" : "▸"} {t("reconcile.settle.settler.howToGetIt")}</span>
      </button>
      {s.why && <div className="text-neutral-500">{s.why}</div>}
      {open && <GuideDetails g={g} period={p} />}
    </div>
  );
}

function ItemRow({ item, was, onAccept, onApply, onPayout, busy }: { item: OpenItem; was?: Acceptance; onAccept: (i: OpenItem) => void; onApply: (i: OpenItem) => void; onPayout?: (i: OpenItem, yes: boolean) => void; busy?: boolean }) {
  // credits that look like a holding's interest: the user says whether they are
  const payout = onPayout && payoutSuggestionOf(item) !== null;
  // the page with the account or the holding the item is about: Import with the account chosen, another page at its row
  const landing = itemLanding(item);
  return (
    <li className="flex gap-3 border-b border-neutral-100 py-2.5 last:border-0 dark:border-neutral-800">
      <div className="w-20 shrink-0 pt-0.5">
        <Badge tone={KIND_TONE[item.kind]}>{t(KIND_LABEL[item.kind])}</Badge>
      </div>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="text-sm font-medium">{item.title}</div>
        <div className="text-xs text-neutral-500">{item.detail}</div>
        {was && <div className="text-xs text-amber-700 dark:text-amber-400">{t("reconcile.settle.accepted.before", { date: was.acceptedAt, reason: was.reason })}</div>}
        {item.settlers.map((s) => (
          <SettlerView key={`${s.guideId}|${s.from ?? ""}|${s.to ?? ""}`} s={s} at={`${item.id}|${s.guideId}|${s.from ?? ""}|${s.to ?? ""}`} />
        ))}
        {item.suggestion && (
          <div className="rounded-md border border-blue-200 bg-blue-50 p-2 text-xs dark:border-blue-900 dark:bg-blue-950/40">
            <div className="font-medium">{t("reconcile.settle.suggested", { suggestion: item.suggestion.label })}</div>
            <div className="text-neutral-600 dark:text-neutral-400">{item.suggestion.basis}</div>
          </div>
        )}
      </div>
      <div className="flex w-44 shrink-0 flex-col items-end gap-1">
        <div className="text-right">
          <div className="text-sm tabular-nums">{fmtMoney(item.atStake?.amount, item.atStake?.currency)}</div>
          {item.atStake && <div className="text-[11px] text-neutral-500">{t(MEASURE_LABEL[item.kind === "plan" ? "plan" : item.atStake.measure])}</div>}
        </div>
        <div className="flex flex-wrap justify-end gap-1">
          {item.suggestion && (
            <Button size="sm" variant="primary" onClick={() => onApply(item)}>
              {t("reconcile.settle.use.button")}
            </Button>
          )}
          {payout && (
            <>
              <Button size="sm" variant="primary" disabled={busy} onClick={() => onPayout(item, true)} title={t("reconcile.settle.payout.yesHint")}>
                {busy ? t("reconcile.settle.payout.saving") : t("reconcile.settle.payout.yes")}
              </Button>
              <Button size="sm" disabled={busy} onClick={() => onPayout(item, false)} title={t("reconcile.settle.payout.noHint")}>
                {t("terms.actions.no")}
              </Button>
            </>
          )}
          <Link to={landing.to} state={landing.state}>
            <Button size="sm">{item.routeLabel ?? t(ROUTE_LABEL[item.route])}</Button>
          </Link>
          <Button size="sm" variant="ghost" onClick={() => onAccept(item)} title={t("reconcile.settle.accept.hint")}>
            {t("reconcile.settle.accept.button")}
          </Button>
        </div>
      </div>
    </li>
  );
}

export function SettleList({ asOf }: { asOf: string }) {
  const { db } = useDb();
  const qc = useQueryClient();
  const list = useQuery({ queryKey: ["settle", asOf], queryFn: () => settleList(db, asOf) });
  const [showAll, setShowAll] = useViewState("settle.showAll", false);
  const [showPlan, setShowPlan] = useViewState("settle.showPlan", true);
  const [showAccepted, setShowAccepted] = useViewState("settle.showAccepted", false);
  const [showSettled, setShowSettled] = useViewState("settle.showSettled", false);
  // opened from a source's "2 to settle": that source's items alone, until the reader asks for all of them
  const asked = useLocation().state;
  const [only, setOnly] = useViewState<SettleOnly | null>("settle.only", () => settleOnlyOf(asked));
  // the item being accepted with the reason typed for it: closing the dialog drops both, so a reason is never another item's
  const [accepting, setAccepting] = useState<{ item: OpenItem; reason: string } | null>(null);
  const [applying, setApplying] = useState<OpenItem | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  // what is accepted also decides what the Sources page and the dashboard count as due
  const refresh = () => {
    for (const key of ["settle", "sources", "statements-due"]) void qc.invalidateQueries({ queryKey: [key] });
  };
  const startAccepting = (item: OpenItem) => {
    accept.reset();
    setAccepting({ item, reason: "" });
  };
  const accept = useMutation({
    mutationFn: (x: { item: OpenItem; reason: string }) => perform(db, "settle.accept", { ...x, asOf }),
    onSuccess: () => {
      setAccepting(null);
      refresh();
    },
  });
  const reopen = useMutation({
    // already open or gone (reopened in another window): the list read again says so
    mutationFn: (id: string) =>
      perform(db, "settle.reopen", { id }).catch((e: unknown) => {
        if (!(e instanceof NoLongerNeeded)) throw e;
      }),
    onSuccess: refresh,
  });
  const apply = useMutation({
    mutationFn: (item: OpenItem) => perform(db, "settle.apply", { item, asOf }),
    onSuccess: (text) => {
      setApplying(null);
      setMessage(text);
    },
    onSettled: readAgain(qc),
  });

  const payout = useMutation({
    mutationFn: ({ item, yes }: { item: OpenItem; yes: boolean }) => perform(db, yes ? "payout.accept" : "payout.reject", payoutSuggestionOf(item)!),
    onSuccess: (text) => {
      setMessage(text);
    },
    onSettled: readAgain(qc),
  });

  const data = list.data;
  const wanted = (i: OpenItem) => only === null || itemIsOf(i, only);
  const open = (data?.open ?? []).filter(wanted);
  const plan = (data?.plan ?? []).filter(wanted);
  const accepted = (data?.accepted ?? []).filter((x) => wanted(x.item));
  // one source's items are few: all of them are shown
  const shown = showAll || only !== null ? open : open.slice(0, SHOWN);

  return (
    <Card className="mb-4 p-4">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold">{t("terms.toSettle")}</h2>
          <p className="text-xs text-neutral-500">{t("reconcile.settle.intro")}</p>
        </div>
        {data && (
          <div className="flex flex-wrap gap-1 text-xs">
            <Badge tone={data.totals.count === 0 ? "green" : "amber"}>{t("reconcile.settle.totals.count", { count: data.totals.count })}</Badge>
            <Badge tone={data.totals.measuredInr.isZero() ? "green" : "red"}>{t("reconcile.settle.totals.measured", { amount: money(data.totals.measuredInr, "INR") })}</Badge>
            <Badge tone="neutral">{t("reconcile.settle.totals.unverified", { amount: money(data.totals.unverifiedInr, "INR") })}</Badge>
            {data.totals.withoutInr > 0 && <Badge tone="neutral">{t("reconcile.settle.totals.withoutInr", { count: data.totals.withoutInr })}</Badge>}
            <Badge tone="neutral">{t("reconcile.settle.totals.plan", { count: data.totals.plan })}</Badge>
          </div>
        )}
      </div>
      <ErrorText error={list.error ?? reopen.error ?? payout.error} />
      {message && <div className="mb-2 text-xs text-green-700 dark:text-green-400">{message}</div>}
      {list.isLoading && <div className="text-sm text-neutral-500">{t("reconcile.settle.working")}</div>}

      {only && (
        <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-sky-200 bg-sky-50 px-2.5 py-1 text-xs dark:border-sky-900 dark:bg-sky-950/40">
          <span>{data && open.length === 0 && plan.length === 0 ? t("reconcile.settle.only.nothing", { name: only.name }) : t("reconcile.settle.only.line", { name: only.name })}</span>
          <Button size="sm" variant="ghost" onClick={() => setOnly(null)}>
            {t("reconcile.settle.only.showAll")}
          </Button>
        </div>
      )}
      {data && !only && open.length === 0 && plan.length === 0 && <div className="text-sm text-green-700 dark:text-green-400">{t("reconcile.settle.nothing")}</div>}
      {open.length > 0 && (
        <ul>
          {shown.map((item) => (
            <ItemRow key={item.id} item={item} was={data?.reopened[item.id]} onAccept={startAccepting} onApply={setApplying} onPayout={(i, yes) => payout.mutate({ item: i, yes })} busy={(payout.isPending || (payout.isSuccess && list.isFetching)) && payout.variables?.item.id === item.id} />
          ))}
        </ul>
      )}
      {!only && open.length > SHOWN && (
        <Button size="sm" variant="ghost" onClick={() => setShowAll((x) => !x)}>
          {showAll ? t("reconcile.settle.showLargest") : t("terms.actions.showAll", { count: open.length })}
        </Button>
      )}

      {data && plan.length > 0 && (
        <div className="mt-3">
          <button type="button" className="text-sm font-medium hover:underline" onClick={() => setShowPlan((x) => !x)}>
            {showPlan ? "▾" : "▸"} {t("reconcile.settle.plan.heading", { count: plan.length })}
          </button>
          {showPlan && (
            <ul className="mt-1">
              {plan.map((item) => (
                <ItemRow key={item.id} item={item} was={data.reopened[item.id]} onAccept={startAccepting} onApply={setApplying} />
              ))}
            </ul>
          )}
        </div>
      )}

      {data && (
        <Link to="/sources" className="mt-2 inline-block text-xs text-neutral-600 hover:underline dark:text-neutral-400">
          {t("reconcile.settle.plan.canImport")} →
        </Link>
      )}

      {data && accepted.length > 0 && (
        <div className="mt-3">
          <button type="button" className="text-sm font-medium hover:underline" onClick={() => setShowAccepted((x) => !x)}>
            {showAccepted ? "▾" : "▸"} {t("reconcile.settle.accepted.heading", { count: accepted.length })}
          </button>
          {showAccepted && (
            <ul className="mt-1 space-y-1">
              {accepted.map(({ item, acceptance }) => (
                <li key={item.id} className="flex items-start justify-between gap-3 text-xs">
                  <div>
                    <div className="font-medium">{item.title}</div>
                    <div className="text-neutral-500">{acceptedLine(acceptance)}</div>
                  </div>
                  <Button size="sm" variant="ghost" disabled={reopen.isPending} onClick={() => reopen.mutate(item.id)} title={t("reconcile.settle.accepted.reopenHint")}>
                    {t("reconcile.settle.accepted.reopen")}
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {/* what settled lately is kept by its title alone: not known to be one source's, so not shown among one source's items */}
      {data && !only && data.settled.length > 0 && (
        <div className="mt-3">
          <button type="button" className="text-sm font-medium hover:underline" onClick={() => setShowSettled((x) => !x)}>
            {showSettled ? "▾" : "▸"} {t("reconcile.settle.settled.heading", { days: SETTLED_SHOWN_DAYS, count: data.settled.length })}
          </button>
          {showSettled && (
            <ul className="mt-1 space-y-1 text-xs">
              {data.settled.map((s) => (
                <li key={s.id} className="flex justify-between gap-3">
                  <span>
                    {/* a settled item is no longer worked out: its title is the one kept when it was last seen, and a day in it is shown as a day */}
                    <Badge tone="green">{t(KIND_LABEL[s.kind])}</Badge> {withDays(s.title)}
                  </span>
                  <span className="shrink-0 text-neutral-500">
                    {s.amount ? t("reconcile.settle.settled.onWithAmount", { amount: money(s.amount, s.currency ?? "INR"), date: s.settledAt }) : t("reconcile.settle.settled.on", { date: s.settledAt })}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      <Dialog
        open={accepting !== null}
        onClose={() => {
          accept.reset();
          setAccepting(null);
        }}
        title={t("reconcile.settle.accept.title")}
      >
        {accepting && (
          <div className="space-y-3 text-sm">
            <p>{accepting.item.title}</p>
            <p className="text-xs text-neutral-500">
              {accepting.item.atStake ? t("reconcile.settle.accept.withAmount", { amount: money(accepting.item.atStake.amount, accepting.item.atStake.currency) }) : t("reconcile.settle.accept.noAmount")} {reopens(accepting.item.basis, accepting.item.atStake !== null)}
            </p>
            <Field label={t("reconcile.settle.accept.reason")}>
              <Textarea rows={3} value={accepting.reason} onChange={(e) => setAccepting({ ...accepting, reason: e.target.value })} placeholder={t("reconcile.settle.accept.reasonExample")} />
            </Field>
            <ErrorText error={accept.error} />
            <div className="flex justify-end gap-2">
              <Button
                onClick={() => {
                  accept.reset();
                  setAccepting(null);
                }}
              >
                {t("terms.actions.cancel")}
              </Button>
              <Button variant="primary" disabled={!accepting.reason.trim() || accept.isPending} onClick={() => accept.mutate(accepting)}>
                {t("reconcile.settle.accept.confirm")}
              </Button>
            </div>
          </div>
        )}
      </Dialog>

      <Dialog
        open={applying !== null}
        onClose={() => {
          apply.reset();
          setApplying(null);
        }}
        title={t("reconcile.settle.use.title")}
      >
        {applying?.suggestion && (
          <div className="space-y-3 text-sm">
            <p className="font-medium">{applying.title}</p>
            <p>{applying.suggestion.label}</p>
            <p className="text-xs text-neutral-500">{t("reconcile.settle.use.basis", { basis: applying.suggestion.basis })}</p>
            <p className="text-xs text-neutral-500">{t("reconcile.settle.use.assumed")}</p>
            <ErrorText error={apply.error} />
            <div className="flex justify-end gap-2">
              <Button
                onClick={() => {
                  apply.reset();
                  setApplying(null);
                }}
              >
                {t("terms.actions.cancel")}
              </Button>
              <Button variant="primary" disabled={apply.isPending} onClick={() => apply.mutate(applying)}>
                {t("terms.actions.save")}
              </Button>
            </div>
          </div>
        )}
      </Dialog>
    </Card>
  );
}
