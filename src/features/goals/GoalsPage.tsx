import { useMemo, useState } from "react";
import type { Goal, GoalLink } from "@/core/db/schema";
import { goalProgress, type GoalLinkValue, type GoalProgress } from "@/core/analytics";
import { D } from "@/core/model/decimal";
import { today } from "@/core/model/dates";
import type { GoalInput, GoalLinkInput } from "@/core/repo/goals";
import { perform } from "@/core/decisions";
import { useAccounts, useDbMutation, useInstruments } from "@/app/queries";
import { Badge, Button, Card, Dialog, EmptyState, ErrorText, Field, Input, loadGate, PageHeader, Select } from "@/ui/primitives";
import { fmtDate, fmtInrCompact, fmtMoney, fmtPct } from "@/ui/format";
import { useAnalytics } from "@/features/returns/useAnalytics";
import { GoalForm } from "./GoalForm";
import { useGoalLinks, useGoals } from "./hooks";
import { useConfirm } from "@/ui/confirm";
import { lastError, rowAction } from "@/ui/rowAction";
import { useSavingDialog } from "@/ui/savingDialog";
import { t } from "@/strings";
import { exactPercent, money } from "@/strings/format";

export function GoalsPage() {
  const [ask, confirmDialog] = useConfirm();
  const { analytics, queries } = useAnalytics();
  const goals = useGoals();
  const links = useGoalLinks();
  const accounts = useAccounts();
  const instruments = useInstruments();
  const editing = useSavingDialog<Goal | "new">();
  const [linking, setLinking] = useState<Goal | null>(null);
  const [growthOverride, setGrowthOverride] = useState("");

  const create = useDbMutation((db, input: GoalInput) => perform(db, "goal.create", input));
  const update = useDbMutation((db, a: { id: string; patch: Partial<GoalInput> }) => perform(db, "goal.update", a));
  const remove = useDbMutation((db, id: string) => perform(db, "goal.delete", { id }));

  const asOf = today();
  const valued = useMemo(() => (analytics ? analytics.valuedAt(asOf) : []), [analytics, asOf]);
  const override = growthOverride.trim() !== "" && !Number.isNaN(parseFloat(growthOverride)) ? D(growthOverride.trim()) : undefined;
  const progress = useMemo<GoalProgress[]>(
    () => (goals.data ?? []).map((g) => goalProgress(g, links.data ?? [], valued, asOf, override ? { growthPct: override } : {})),
    [goals.data, links.data, valued, asOf, override],
  );

  const accountName = useMemo(() => new Map((accounts.data ?? []).map((a) => [a.id, `${a.institution} · ${a.name}`])), [accounts.data]);
  const instrumentName = useMemo(() => new Map((instruments.data ?? []).map((i) => [i.id, i.name])), [instruments.data]);
  const linkLabel = (l: GoalLink) => {
    // a name, and the id only when its record is gone
    const instrument = l.instrumentId ? (instrumentName.get(l.instrumentId) ?? l.instrumentId) : null;
    const account = l.accountId ? (accountName.get(l.accountId) ?? l.accountId) : null;
    if (instrument !== null && account !== null) return t("goals.link.instrumentInAccount", { instrument, account });
    return instrument ?? account ?? "";
  };

  const waiting = loadGate([...queries, goals, links, accounts, instruments], { failed: t("goals.loadWhat") });
  if (waiting) return waiting;

  return (
    <>
      {confirmDialog}
      <PageHeader
        title={t("goals.title")}
        subtitle={t("goals.subtitle")}
        actions={
          <div className="flex items-center gap-2">
            <label className="flex items-center gap-2 text-xs text-neutral-600 dark:text-neutral-400">
              {t("goals.expectedReturn")}
              <Input type="number" step="0.5" className="num w-20 py-1" placeholder={t("goals.expectedReturnPlaceholder")} value={growthOverride} onChange={(e) => setGrowthOverride(e.target.value)} />
            </label>
            <Button variant="primary" onClick={() => editing.open("new")}>
              {t("goals.addGoal")}
            </Button>
          </div>
        }
      />

      {progress.length === 0 ? (
        <EmptyState title={t("goals.empty.title")} hint={t("goals.empty.hint")} action={<Button onClick={() => editing.open("new")}>{t("goals.empty.action")}</Button>} />
      ) : (
        <div className="grid grid-cols-2 gap-4">
          {progress.map((p) => (
            <GoalCard
              key={p.goal.id}
              p={p}
              linkLabel={linkLabel}
              removal={rowAction((id: string) => id === p.goal.id, [remove])}
              onEdit={() => editing.open(p.goal)}
              onLinks={() => setLinking(p.goal)}
              onDelete={async () => {
                if (await ask(t("goals.delete.confirm", { name: p.goal.name }), t("terms.actions.delete"))) remove.mutate(p.goal.id);
              }}
            />
          ))}
        </div>
      )}

      <Dialog open={editing.target !== null} onClose={editing.close} busy={editing.busy} title={editing.target === "new" ? t("goals.dialog.new") : t("goals.dialog.edit")}>
        {editing.target !== null && (
          <GoalForm
            key={editing.target === "new" ? "new" : editing.target.id}
            initial={editing.target === "new" ? undefined : editing.target}
            pending={editing.busy}
            error={editing.error}
            onCancel={editing.close}
            onSubmit={(input) => {
              const target = editing.target;
              if (target !== null) editing.save<unknown>(() => (target === "new" ? create.mutateAsync(input) : update.mutateAsync({ id: target.id, patch: input })));
            }}
          />
        )}
      </Dialog>

      <Dialog open={linking !== null} onClose={() => setLinking(null)} title={linking ? t("goals.dialog.links", { name: linking.name }) : ""} width="max-w-2xl">
        {linking && <LinkEditor goal={linking} links={(links.data ?? []).filter((l) => l.goalId === linking.id)} valued={progress.find((p) => p.goal.id === linking.id)} linkLabel={linkLabel} />}
      </Dialog>
    </>
  );
}

function GoalCard({ p, linkLabel, removal, onEdit, onLinks, onDelete }: { p: GoalProgress; linkLabel: (l: GoalLink) => string; removal: { busy: boolean; error: unknown }; onEdit: () => void; onLinks: () => void; onDelete: () => void }) {
  const funded = Math.max(0, Math.min(100, p.fundedPct.toNumber()));
  const onTrack = p.projectedShortfallInr.lte(0);
  const unpriced = p.links.reduce((acc, l) => acc + l.unpriced, 0);
  return (
    <Card className="flex flex-col gap-3 p-4">
      <div className="flex items-start justify-between gap-3">
        <div>
          <div className="line-clamp-2 text-base font-semibold break-words" title={p.goal.name}>
            {p.goal.name}
          </div>
          <div className="text-xs text-neutral-500">
            {[
              t("goals.card.target", { amount: money(p.goal.targetAmount, "INR"), date: p.goal.targetDate }),
              t("goals.card.monthsLeft", { count: p.monthsLeft }),
              t("goals.card.expectedReturn", { rate: fmtPct(p.growthPct.toNumber()) }),
            ].join(" · ")}
          </div>
        </div>
        <div className="flex gap-1">
          <Button size="sm" variant="ghost" onClick={onLinks}>
            {t("goals.card.links")}
          </Button>
          <Button size="sm" variant="ghost" onClick={onEdit}>
            {t("goals.card.edit")}
          </Button>
          <Button size="sm" variant="ghost" onClick={onDelete} disabled={removal.busy}>
            {t("terms.actions.delete")}
          </Button>
        </div>
      </div>
      <ErrorText error={removal.error} />

      <div>
        <div className="mb-1 flex items-baseline justify-between text-sm">
          <span className="num font-semibold">{fmtInrCompact(p.linkedValueInr)}</span>
          <span className="num text-neutral-500">{t("goals.card.funded", { share: fmtPct(p.fundedPct.toNumber(), 0) })}</span>
        </div>
        <div className="h-2.5 w-full overflow-hidden rounded-full bg-neutral-100 dark:bg-neutral-800">
          <div className={`h-full rounded-full ${onTrack ? "bg-emerald-600 dark:bg-emerald-500" : "bg-neutral-900 dark:bg-neutral-100"}`} style={{ width: `${funded}%` }} />
        </div>
      </div>

      <div className="grid grid-cols-3 gap-3 text-sm">
        <Stat
          label={t("goals.card.projected")}
          value={fmtInrCompact(p.projectedAtTargetInr)}
          sub={onTrack ? t("goals.card.over", { amount: fmtInrCompact(p.projectedShortfallInr.neg()) }) : t("goals.card.short", { amount: fmtInrCompact(p.projectedShortfallInr) })}
          tone={onTrack ? "green" : "amber"}
        />
        <Stat label={t("goals.card.reached")} value={p.projectedDate ? fmtDate(p.projectedDate) : t("goals.card.never")} sub={p.projectedDate === null ? undefined : p.projectedDate <= p.goal.targetDate ? t("goals.card.beforeTarget") : t("goals.card.afterTarget")} />
        <Stat label={t("goals.card.monthly")} value={p.monthlyContributionInr === null ? "—" : fmtMoney(p.monthlyContributionInr, "INR", 0)} sub={p.monthlyContributionInr === null ? t("goals.card.monthlyPassed") : t("goals.card.monthlyHint")} />
      </div>

      <div className="text-xs">
        {p.links.length === 0 ? (
          <span className="text-neutral-500">{t("goals.card.noLinks")}</span>
        ) : (
          <ul className="flex flex-col gap-0.5">
            {p.links.map((l) => (
              <li key={l.link.id}>
                <div className="flex justify-between gap-2">
                  <span className="flex min-w-0 gap-1 text-neutral-700 dark:text-neutral-300">
                    <span className="truncate" title={linkLabel(l.link)}>
                      {linkLabel(l.link)}
                    </span>
                    <span className="shrink-0 text-neutral-500">× {fmtPct(l.link.allocationPct.toNumber(), 0)}</span>
                  </span>
                  <span className="num whitespace-nowrap">{fmtMoney(l.valueInr, "INR", 0)}</span>
                </div>
                <OverClaimed value={l} />
              </li>
            ))}
          </ul>
        )}
        {unpriced > 0 && (
          <div className="mt-1">
            <Badge tone="amber">{t("goals.card.noPrice", { count: unpriced })}</Badge>
          </div>
        )}
      </div>
    </Card>
  );
}

/** The same money counted by more than one goal: said, and left to the user (it may be meant). */
function OverClaimed({ value }: { value: GoalLinkValue | undefined }) {
  if (!value || value.claimedPct.lte(100)) return null;
  return <div className="text-[11px] text-amber-700 dark:text-amber-400">{t("goals.link.overClaimed", { share: exactPercent(value.claimedPct) })}</div>;
}

function Stat({ label, value, sub, tone }: { label: string; value: string; sub?: string; tone?: "green" | "amber" }) {
  const toneCls = tone === "green" ? "text-emerald-700 dark:text-emerald-400" : tone === "amber" ? "text-amber-700 dark:text-amber-400" : "text-neutral-500";
  return (
    <div>
      <div className="text-[11px] text-neutral-500">{label}</div>
      <div className="num font-medium">{value}</div>
      {sub && <div className={`text-[11px] ${toneCls}`}>{sub}</div>}
    </div>
  );
}

function LinkEditor({ goal, links, valued, linkLabel }: { goal: Goal; links: GoalLink[]; valued: GoalProgress | undefined; linkLabel: (l: GoalLink) => string }) {
  const accounts = useAccounts();
  const instruments = useInstruments();
  const [kind, setKind] = useState<"account" | "instrument">("account");
  const [accountId, setAccountId] = useState("");
  const [instrumentId, setInstrumentId] = useState("");
  const [pct, setPct] = useState("100");
  const add = useDbMutation((db, input: GoalLinkInput) => perform(db, "goalLink.add", input));
  const update = useDbMutation((db, a: { id: string; allocationPct: string }) => perform(db, "goalLink.update", a));
  const remove = useDbMutation((db, id: string) => perform(db, "goalLink.delete", { id }));

  const valueOf = (id: string) => valued?.links.find((l) => l.link.id === id);
  const canAdd = (kind === "account" ? accountId !== "" : instrumentId !== "") && !Number.isNaN(parseFloat(pct));

  return (
    <div className="flex flex-col gap-4">
      {links.length === 0 ? (
        <div className="text-sm text-neutral-500">{t("goals.card.noLinks")}</div>
      ) : (
        <ul className="flex flex-col gap-1 text-sm">
          {links.map((l) => (
            <li key={l.id} className="flex items-center justify-between gap-3 rounded-md border border-neutral-200 px-3 py-2 dark:border-neutral-800">
              <div className="min-w-0 flex-1">
                <div className="truncate" title={linkLabel(l)}>
                  {linkLabel(l)}
                </div>
                <OverClaimed value={valueOf(l.id)} />
              </div>
              <label className="flex items-center gap-1 text-xs text-neutral-500">
                <Input
                  type="number"
                  min={0}
                  max={100}
                  step="5"
                  className="num w-20 py-0.5 text-right"
                  defaultValue={l.allocationPct.toFixed()}
                  onBlur={(e) => {
                    const n = parseFloat(e.target.value);
                    if (Number.isNaN(n)) return;
                    // the number input's min/max do not apply to typed values
                    const clamped = String(Math.min(100, Math.max(0, n)));
                    e.target.value = clamped;
                    if (clamped !== l.allocationPct.toFixed()) update.mutate({ id: l.id, allocationPct: clamped });
                  }}
                />
                %
              </label>
              <div className="num w-24 text-right">{fmtMoney(valueOf(l.id)?.valueInr ?? D(0), "INR", 0)}</div>
              <Button size="sm" variant="ghost" disabled={remove.isPending} onClick={() => remove.mutate(l.id)}>
                {t("terms.actions.remove")}
              </Button>
            </li>
          ))}
        </ul>
      )}

      <form
        className="grid grid-cols-[auto_1fr_auto_auto] items-end gap-2 border-t border-neutral-200 pt-3 dark:border-neutral-800"
        onSubmit={(e) => {
          e.preventDefault();
          if (!canAdd) return;
          // the same 0–100 the share of a link already added is held to (the number input's min/max do not apply to typed values)
          add.mutate(
            { goalId: goal.id, accountId: kind === "account" ? accountId : null, instrumentId: kind === "instrument" ? instrumentId : null, allocationPct: D(String(Math.min(100, Math.max(0, parseFloat(pct))))) },
            {
              onSuccess: () => {
                setAccountId("");
                setInstrumentId("");
              },
            },
          );
        }}
      >
        <Field label={t("goals.link.what")}>
          <Select value={kind} onChange={(e) => setKind(e.target.value as "account" | "instrument")}>
            <option value="account">{t("goals.link.wholeAccount")}</option>
            <option value="instrument">{t("goals.link.oneInstrument")}</option>
          </Select>
        </Field>
        {kind === "account" ? (
          <Field label={t("terms.account")}>
            <Select value={accountId} onChange={(e) => setAccountId(e.target.value)}>
              <option value="">{t("terms.actions.choose")}</option>
              {(accounts.data ?? []).map((a) => (
                <option key={a.id} value={a.id}>
                  {a.institution} · {a.name}
                </option>
              ))}
            </Select>
          </Field>
        ) : (
          <Field label={t("terms.instrument")}>
            <Select value={instrumentId} onChange={(e) => setInstrumentId(e.target.value)}>
              <option value="">{t("terms.actions.choose")}</option>
              {(instruments.data ?? []).map((i) => (
                <option key={i.id} value={i.id}>
                  {i.name}
                </option>
              ))}
            </Select>
          </Field>
        )}
        <Field label={t("goals.link.share")} hint={t("goals.link.shareHint")}>
          <Input type="number" min={0} max={100} step="5" className="num w-24" value={pct} onChange={(e) => setPct(e.target.value)} />
        </Field>
        <Button variant="primary" type="submit" disabled={!canAdd || add.isPending}>
          {t("goals.link.add")}
        </Button>
      </form>
      <ErrorText error={lastError([add, update, remove])} />
    </div>
  );
}
