// The To settle list at the top of Reconcile: open items ranked by money at stake, each with the document that
// settles it and where to get it; the import plan in its order; what was accepted, and what settled lately.
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import { useDb } from "@/app/DbProvider";
import { guideById, settleList, type OpenItem, type OpenItemKind, type Settler } from "@/core/settle";
import { perform } from "@/core/decisions";
import { payoutSuggestionOf } from "@/core/fixedincome/payoutSuggestions";
import { Badge, Button, Card, Dialog, ErrorText, Field, Textarea } from "@/ui/primitives";
import { fmtDate, fmtMoney } from "@/ui/format";
import { GuideDetails } from "./GuideDetails";
import { D } from "@/core/model/decimal";

const KIND_LABEL: Record<OpenItemKind, string> = { mismatch: "Mismatch", doubt: "Doubt", gap: "Gap", plan: "To import" };
const KIND_TONE: Record<OpenItemKind, "red" | "amber" | "blue" | "neutral"> = { mismatch: "red", doubt: "amber", gap: "blue", plan: "neutral" };
const ROUTE_LABEL: Record<OpenItem["route"], string> = {
  "/accounts": "Accounts",
  "/instruments": "Instruments",
  "/market": "Market data",
  "/transfers": "Transfers",
  "/transactions": "Transactions",
  "/reconcile": "Reconcile",
  "/import": "Import",
  "/fixed-income": "Fixed income",
};
const SHOWN = 8;
/** What an amount means: a measured difference, money with no record, or a value whose basis is unverified. */
const MEASURE_LABEL: Record<"off" | "unrecorded" | "unverified" | "plan", string> = {
  off: "off the statement",
  unrecorded: "moved with no record",
  unverified: "value unverified",
  plan: "seen going there",
};

function period(s: Settler): string | null {
  if (s.from && s.to) return `${fmtDate(s.from)} to ${fmtDate(s.to)}`;
  if (s.to) return `up to ${fmtDate(s.to)}`;
  if (s.from) return `from ${fmtDate(s.from)}`;
  return null;
}

function SettlerView({ s }: { s: Settler }) {
  const [open, setOpen] = useState(false);
  let g;
  try {
    g = guideById(s.guideId);
  } catch {
    return <div className="text-xs text-red-600">Unknown document guide {s.guideId}</div>;
  }
  const p = period(s);
  return (
    <div className="text-xs">
      <button type="button" className="text-left text-neutral-700 hover:underline dark:text-neutral-300" onClick={() => setOpen((x) => !x)}>
        <span className="font-medium">{g.institution}: {g.title}</span>
        {p && <span className="text-neutral-500"> · {p}</span>}
        {g.urgent && <Badge tone="red">get it now</Badge>}
        <span className="text-neutral-400"> {open ? "▾" : "▸"} how to get it</span>
      </button>
      {s.why && <div className="text-neutral-500">Settles it because {s.why}.</div>}
      {open && <GuideDetails g={g} period={p} />}
    </div>
  );
}

function ItemRow({ item, onAccept, onApply, onPayout, busy }: { item: OpenItem; onAccept: (i: OpenItem) => void; onApply: (i: OpenItem) => void; onPayout?: (i: OpenItem, yes: boolean) => void; busy?: boolean }) {
  // credits that look like a holding's interest: the user says whether they are
  const payout = onPayout && payoutSuggestionOf(item) !== null;
  return (
    <li className="flex gap-3 border-b border-neutral-100 py-2.5 last:border-0 dark:border-neutral-800">
      <div className="w-20 shrink-0 pt-0.5">
        {item.planOrder ? <Badge tone="neutral">{item.planOrder}</Badge> : <Badge tone={KIND_TONE[item.kind]}>{KIND_LABEL[item.kind]}</Badge>}
      </div>
      <div className="min-w-0 flex-1 space-y-1">
        <div className="text-sm font-medium">{item.title}</div>
        <div className="text-xs text-neutral-500">{item.detail}</div>
        {item.settlers.map((s) => (
          <SettlerView key={`${s.guideId}|${s.from ?? ""}|${s.to ?? ""}`} s={s} />
        ))}
        {item.suggestion && (
          <div className="rounded-md border border-blue-200 bg-blue-50 p-2 text-xs dark:border-blue-900 dark:bg-blue-950/40">
            <div className="font-medium">Suggested: {item.suggestion.label}</div>
            <div className="text-neutral-600 dark:text-neutral-400">{item.suggestion.basis}</div>
          </div>
        )}
      </div>
      <div className="flex w-44 shrink-0 flex-col items-end gap-1">
        <div className="text-right">
          <div className="text-sm tabular-nums">{item.atStake ? fmtMoney(item.atStake.amount, item.atStake.currency) : "—"}</div>
          {item.atStake && <div className="text-[11px] text-neutral-500">{MEASURE_LABEL[item.kind === "plan" ? "plan" : item.atStake.measure]}</div>}
        </div>
        <div className="flex flex-wrap justify-end gap-1">
          {item.suggestion && (
            <Button size="sm" variant="primary" onClick={() => onApply(item)}>
              Apply…
            </Button>
          )}
          {payout && (
            <>
              <Button size="sm" variant="primary" disabled={busy} onClick={() => onPayout(item, true)} title="Book these credits, and later ones from this sender, as this holding's income">
                {busy ? "Saving…" : "Yes, they are"}
              </Button>
              <Button size="sm" disabled={busy} onClick={() => onPayout(item, false)} title="Leave them plain credits and do not suggest this sender for this holding again">
                No
              </Button>
            </>
          )}
          <Link to={item.route + (item.routeSearch ?? "")}>
            <Button size="sm">{item.routeLabel ?? ROUTE_LABEL[item.route]}</Button>
          </Link>
          <Button size="sm" variant="ghost" onClick={() => onAccept(item)} title="It cannot be settled: keep it aside with your reason">
            Accept…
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
  const [showAll, setShowAll] = useState(false);
  const [showPlan, setShowPlan] = useState(true);
  const [showAccepted, setShowAccepted] = useState(false);
  const [showSettled, setShowSettled] = useState(false);
  const [accepting, setAccepting] = useState<OpenItem | null>(null);
  const [reason, setReason] = useState("");
  const [applying, setApplying] = useState<OpenItem | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  const accept = useMutation({
    mutationFn: ({ item, why }: { item: OpenItem; why: string }) => perform(db, "settle.accept", { item, reason: why, asOf }),
    onSuccess: () => {
      setAccepting(null);
      setReason("");
      void qc.invalidateQueries({ queryKey: ["settle"] });
    },
  });
  const reopen = useMutation({
    mutationFn: (id: string) => perform(db, "settle.reopen", { id }),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["settle"] }),
  });
  const apply = useMutation({
    mutationFn: (item: OpenItem) => perform(db, "settle.apply", { item, asOf }),
    onSuccess: (text) => {
      setApplying(null);
      setMessage(text);
      void qc.invalidateQueries();
    },
  });

  const payout = useMutation({
    mutationFn: ({ item, yes }: { item: OpenItem; yes: boolean }) => perform(db, yes ? "payout.accept" : "payout.reject", payoutSuggestionOf(item)!),
    onSuccess: (text) => {
      setMessage(text);
      void qc.invalidateQueries();
    },
  });

  const data = list.data;
  const open = data?.open ?? [];
  const shown = showAll ? open : open.slice(0, SHOWN);

  return (
    <Card className="mb-4 p-4">
      <div className="mb-2 flex flex-wrap items-baseline justify-between gap-2">
        <div>
          <h2 className="text-base font-semibold">To settle</h2>
          <p className="text-xs text-neutral-500">
            Everything that keeps a figure from being exact, with the document that settles it. Money measured off a statement or moved with no record comes first, largest first; then values resting on something unverified. Rebuilt from your data on every visit: importing the document clears the item. A past "As of" date shows the list as it was, without changing it.
          </p>
        </div>
        {data && (
          <div className="flex flex-wrap gap-1 text-xs">
            <Badge tone={data.totals.count === 0 ? "green" : "amber"}>
              {data.totals.count} open
            </Badge>
            <Badge tone={data.totals.measuredInr.isZero() ? "green" : "red"}>{fmtMoney(data.totals.measuredInr, "INR")} off or unrecorded</Badge>
            <Badge tone="neutral">{fmtMoney(data.totals.unverifiedInr, "INR")} value unverified</Badge>
            {data.totals.withoutInr > 0 && <Badge tone="neutral">{data.totals.withoutInr} in a currency with no INR rate</Badge>}
            <Badge tone="neutral">{data.totals.plan} to import</Badge>
          </div>
        )}
      </div>
      <ErrorText error={list.error ?? reopen.error ?? payout.error} />
      {message && <div className="mb-2 text-xs text-green-700 dark:text-green-400">{message}</div>}
      {list.isLoading && <div className="text-sm text-neutral-500">Working out what is open…</div>}

      {data && open.length === 0 && <div className="text-sm text-green-700 dark:text-green-400">Nothing open: every figure is backed by a statement.</div>}
      {open.length > 0 && (
        <ul>
          {shown.map((item) => (
            <ItemRow key={item.id} item={item} onAccept={setAccepting} onApply={setApplying} onPayout={(i, yes) => payout.mutate({ item: i, yes })} busy={(payout.isPending || (payout.isSuccess && list.isFetching)) && payout.variables?.item.id === item.id} />
          ))}
        </ul>
      )}
      {open.length > SHOWN && (
        <Button size="sm" variant="ghost" onClick={() => setShowAll((x) => !x)}>
          {showAll ? "Show the largest only" : `Show all ${open.length}`}
        </Button>
      )}

      {data && data.plan.length > 0 && (
        <div className="mt-3">
          <button type="button" className="text-sm font-medium hover:underline" onClick={() => setShowPlan((x) => !x)}>
            {showPlan ? "▾" : "▸"} Still to import, in order ({data.plan.length})
          </button>
          {showPlan && (
            <ul className="mt-1">
              {data.plan.map((item) => (
                <ItemRow key={item.id} item={item} onAccept={setAccepting} onApply={setApplying} />
              ))}
            </ul>
          )}
        </div>
      )}

      {data && data.accepted.length > 0 && (
        <div className="mt-3">
          <button type="button" className="text-sm font-medium hover:underline" onClick={() => setShowAccepted((x) => !x)}>
            {showAccepted ? "▾" : "▸"} Accepted ({data.accepted.length})
          </button>
          {showAccepted && (
            <ul className="mt-1 space-y-1">
              {data.accepted.map(({ item, acceptance }) => (
                <li key={item.id} className="flex items-start justify-between gap-3 text-xs">
                  <div>
                    <div className="font-medium">{item.title}</div>
                    <div className="text-neutral-500">
                      Accepted {fmtDate(acceptance.acceptedAt)}
                      {acceptance.amount !== null ? ` at ${fmtMoney(D(acceptance.amount), acceptance.currency ?? "INR")}` : ""}: {acceptance.reason}. It reopens if the amount moves by more than ₹1.
                    </div>
                  </div>
                  <Button size="sm" variant="ghost" disabled={reopen.isPending} onClick={() => reopen.mutate(item.id)}>
                    Reopen
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {data && data.settled.length > 0 && (
        <div className="mt-3">
          <button type="button" className="text-sm font-medium hover:underline" onClick={() => setShowSettled((x) => !x)}>
            {showSettled ? "▾" : "▸"} Settled in the last 30 days ({data.settled.length})
          </button>
          {showSettled && (
            <ul className="mt-1 space-y-1 text-xs">
              {data.settled.map((s) => (
                <li key={s.id} className="flex justify-between gap-3">
                  <span>
                    <Badge tone="green">{KIND_LABEL[s.kind]}</Badge> {s.title}
                  </span>
                  <span className="shrink-0 text-neutral-500">
                    {s.amount ? `${fmtMoney(s.amount, s.currency ?? "INR")} · ` : ""}settled {fmtDate(s.settledAt)}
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
        title="Accept without settling"
      >
        {accepting && (
          <div className="space-y-3 text-sm">
            <p>{accepting.title}</p>
            <p className="text-xs text-neutral-500">
              It moves to Accepted with {accepting.atStake ? `its amount (${fmtMoney(accepting.atStake.amount, accepting.atStake.currency)})` : "no amount"} and your reason. Nothing is posted to the ledger. It reopens by itself if the amount moves by more than ₹1.
            </p>
            <Field label="Why it cannot be settled">
              <Textarea rows={3} value={reason} onChange={(e) => setReason(e.target.value)} placeholder="e.g. the broker no longer serves statements before 2019" />
            </Field>
            <ErrorText error={accept.error} />
            <div className="flex justify-end gap-2">
              <Button
                onClick={() => {
                  accept.reset();
                  setAccepting(null);
                }}
              >
                Cancel
              </Button>
              <Button variant="primary" disabled={!reason.trim() || accept.isPending} onClick={() => accept.mutate({ item: accepting, why: reason })}>
                Accept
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
        title="Apply the suggested fix"
      >
        {applying?.suggestion && (
          <div className="space-y-3 text-sm">
            <p className="font-medium">{applying.title}</p>
            <p>{applying.suggestion.label}.</p>
            <p className="text-xs text-neutral-500">{applying.suggestion.basis}.</p>
            <p className="text-xs text-neutral-500">Terms the app had to assume stay marked assumed, and you can edit them on the Fixed income page.</p>
            <ErrorText error={apply.error} />
            <div className="flex justify-end gap-2">
              <Button
                onClick={() => {
                  apply.reset();
                  setApplying(null);
                }}
              >
                Cancel
              </Button>
              <Button variant="primary" disabled={apply.isPending} onClick={() => apply.mutate(applying)}>
                Apply
              </Button>
            </div>
          </div>
        )}
      </Dialog>
    </Card>
  );
}
