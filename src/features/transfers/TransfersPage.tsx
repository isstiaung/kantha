import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Account, Transaction } from "@/core/db/schema";
import { useDb } from "@/app/DbProvider";
import { useAccounts, useDbMutation } from "@/app/queries";
import * as repo from "@/core/repo";
import {
  AUTO_CONFIRM_SCORE,
  confidenceFor,
  doubtfulTransferLinks,
  isCreatedSide,
  isInflowLeg,
  isOutflowLeg,
  linkMadeBy,
  listTransferLinks,
  namedAccounts,
  suggestTransfers,
  suggestMirrors,
  unplacedTransfers,
  type AmountMatch,
  type LinkedBy,
  type SuggestOptions,
  type TransferSuggestion,
} from "@/core/transfers";
import { Badge, Button, Dialog, EmptyState, ErrorText, Field, Input, loadGate, PageHeader, Select, RowError, Table, Td, Th, LongName } from "@/ui/primitives";
import { fmtDate, fmtMoney } from "@/ui/format";
import { useConfirm } from "@/ui/confirm";
import { txnTypeLabel } from "@/ui/labels";
import { perform } from "@/core/decisions";
import { lastError, rowAction } from "@/ui/rowAction";
import { useSavingDialog } from "@/ui/savingDialog";
import { t, type StringKey } from "@/strings";
import { money, percent, quantity } from "@/strings/format";
import { D } from "@/core/model/decimal";
import { useViewState } from "@/app/viewState";
import { useFocusRow } from "@/app/focusRow";
import { ToTransactions } from "@/features/accounts/ToTransactions";
import { askedAndNotListed, TRANSFER_SECTIONS } from "./sections";

/** How many transfers with no other side, or with more than one account to choose from, are listed before "and N more". */
const LISTED = 50;

/** The two transactions of a transfer, linked or only possible, on the Transactions page: a quiet link among a row's buttons. */
function BothSides({ out, inn, from, to }: { out: Transaction; inn: Transaction; from: Account | undefined; to: Account | undefined }) {
  const name = (a: Account | undefined) => (a ? `${a.institution} · ${a.name}` : t("transfers.page.unknownAccount"));
  const label = t("transfers.page.bothSides", { from: name(from), to: name(to), date: out.tradeDate });
  return (
    <ToTransactions rows={{ ids: [out.id, inn.id], label }} name={label} className="self-center whitespace-nowrap px-1 text-xs text-neutral-600 dark:text-neutral-400">
      {t("terms.transactions")}
    </ToTransactions>
  );
}

const SUGGESTIONS_KEY = (o: SuggestOptions) => ["transfers", "suggestions", o] as const;
const LINKS_KEY = ["transfers", "links"] as const;

function toneFor(c: TransferSuggestion["confidence"]): "green" | "amber" | "neutral" {
  return c === "high" ? "green" : c === "medium" ? "amber" : "neutral";
}

/** How likely a possible transfer is, in words (never its score). */
const LIKELIHOOD_KEY: Record<TransferSuggestion["confidence"], StringKey> = {
  high: "transfers.likelihood.high",
  medium: "transfers.likelihood.medium",
  low: "transfers.likelihood.low",
};

/** Who made a link (`linkMadeBy`); one from before that was kept may not say. */
const LINKED_BY_KEY: Record<LinkedBy, StringKey> = { app: "transfers.links.by.app", you: "transfers.links.by.you", unknown: "transfers.links.by.unknown" };

const AMOUNT_KEY: Record<Exclude<AmountMatch, "fx">, StringKey> = {
  exact: "transfers.possible.amount.exact",
  net_of_fees: "transfers.possible.amount.lessFees",
  with_cashback: "transfers.possible.amount.lessCashback",
};

const LinkedByBadge = ({ by }: { by: LinkedBy }) => <Badge tone={by === "unknown" ? "neutral" : "green"}>{t(LINKED_BY_KEY[by])}</Badge>;

function Leg({ txn, account }: { txn: Transaction; account: Account | undefined }) {
  return (
    <div className="min-w-0">
      <div className="truncate text-xs text-neutral-600 dark:text-neutral-400" title={account ? `${account.institution} · ${account.name}` : txn.accountId}>
        {account ? `${account.institution} · ${account.name}` : t("transfers.page.unknownAccount")}
      </div>
      <div className="num whitespace-nowrap">
        {fmtDate(txn.tradeDate)} <span className="font-medium">{fmtMoney(txn.amount, txn.currency)}</span>
      </div>
      {txn.narration && (
        <div className="max-w-72 truncate text-xs text-neutral-500" title={txn.narration}>
          {txn.narration}
        </div>
      )}
    </div>
  );
}

export function TransfersPage() {
  const { db } = useDb();
  const accounts = useAccounts();
  const [maxDays, setMaxDays] = useViewState("maxDays", 3);
  const [fxTolerancePct, setFxTolerancePct] = useViewState("fxTolerancePct", 1.5);
  // What is typed, kept apart from what is applied: a field emptied to type a new figure keeps the last one in force rather
  // than reading as 0 (same day only, no FX difference) and redrawing the suggestions.
  const [maxDaysText, setMaxDaysText] = useViewState("maxDaysText", "3");
  const [fxText, setFxText] = useViewState("fxText", "1.5");
  const opts = useMemo<SuggestOptions>(() => ({ maxDays, fxTolerancePct }), [maxDays, fxTolerancePct]);
  const suggestions = useQuery({ queryKey: SUGGESTIONS_KEY(opts), queryFn: () => suggestTransfers(db, opts) });
  const links = useQuery({ queryKey: LINKS_KEY, queryFn: () => listTransferLinks(db) });
  const byHand = useSavingDialog<true>();
  const [lastAuto, setLastAuto] = useState<string | null>(null);
  const [ask, confirmDialog] = useConfirm();

  const accountById = useMemo(() => new Map((accounts.data ?? []).map((a) => [a.id, a])), [accounts.data]);

  // a pair confirmed here was looked at: it is never listed as doubtful (bulk confirmation is "Confirm all", ≥ AUTO_CONFIRM_SCORE only)
  // each is a decision: a pair by its two rows; Create all and Confirm all replay as the action
  const confirm = useDbMutation((db, s: { fromTxnId: string; toTxnId: string; note?: string }) => perform(db, "transfer.confirm", s));
  // the same decision from the "Link by hand" dialog, which shows its own error
  const linkByHand = useDbMutation((db, s: { fromTxnId: string; toTxnId: string; note?: string }) => perform(db, "transfer.confirm", s));
  const reject = useDbMutation((db, s: { fromTxnId: string; toTxnId: string }) => perform(db, "transfer.reject", s));
  const unlink = useDbMutation((db, linkId: string) => perform(db, "transfer.unlink", { linkId }));
  const auto = useDbMutation((db, o: SuggestOptions) => perform(db, "transfers.autoConfirm", { ...o, minScore: AUTO_CONFIRM_SCORE }));
  const mirrors = useQuery({ queryKey: ["transfers", "mirrors", opts] as const, queryFn: () => suggestMirrors(db, opts) });
  // rows naming more than one of the user's accounts: the user picks which
  const unplaced = useQuery({ queryKey: ["transfers", "unplaced", opts] as const, queryFn: () => unplacedTransfers(db, opts) });
  // the other sides created here are followed by the broker reconstructions that stand on their cash, inside the action
  const mirror = useDbMutation((db, m: { legId: string; toAccountId: string }) => perform(db, "transfer.mirror", m));
  const declineOtherSide = useDbMutation((db, m: { legId: string; accountIds: string[] }) => perform(db, "transfer.decline", m));
  const mirrorEvery = useDbMutation((db, o: SuggestOptions) => perform(db, "transfers.mirrorAll", o));
  const doubtful = useQuery({ queryKey: ["transfers", "doubtful"] as const, queryFn: () => doubtfulTransferLinks(db) });
  const keep = useDbMutation((db, linkId: string) => perform(db, "transfer.keep", { linkId }));

  const rows = suggestions.data ?? [];
  // the transaction, or the part of the page, another page's item is about (Reconcile's "Needs attention")
  const focus = useFocusRow();
  /** What a row is found by: the asked transaction where it is one of the row's, else the row's own key. */
  const foundBy = (ids: readonly string[], own: string) => ids.find((id) => id === focus.asked) ?? own;
  /** The first of a list, and all of it when the transaction asked for comes later in it. */
  const listed = <T extends { leg: Transaction }>(all: readonly T[]): readonly T[] => (all.slice(LISTED).some((x) => x.leg.id === focus.asked) ? all : all.slice(0, LISTED));
  const highCount = rows.filter((s) => s.score >= AUTO_CONFIRM_SCORE).length;
  // the transaction asked for is in none of the lists once they are all read: said at the top, with the way to it
  const notListed =
    suggestions.data && mirrors.data && unplaced.data
      ? askedAndNotListed(focus.asked, [...rows.flatMap((s) => [s.from.id, s.to.id]), ...mirrors.data.map((m) => m.leg.id), ...unplaced.data.map((u) => u.leg.id)])
      : null;

  // each row says how its own buttons went
  const ofLink = (linkId: string) => rowAction((id: string) => id === linkId, [unlink, keep]);
  const ofLeg = (legId: string) => rowAction((m: { legId: string }) => m.legId === legId, [mirror, declineOtherSide]);
  const ofPair = (s: TransferSuggestion) => rowAction((p: { fromTxnId: string; toTxnId: string }) => p.fromTxnId === s.from.id && p.toTxnId === s.to.id, [confirm, reject]);

  return (
    <>
      <PageHeader
        title={t("transfers.page.title")}
        subtitle={t("transfers.page.subtitle")}
        actions={
          <>
            <Button onClick={() => byHand.open(true)} disabled={(accounts.data?.length ?? 0) < 2}>
              {t("transfers.page.linkByHand")}
            </Button>
            <Button
              variant="primary"
              disabled={highCount === 0 || auto.isPending}
              onClick={() =>
                auto.mutate(opts, {
                  onSuccess: (r) => setLastAuto([t("transfers.page.linked", { count: r.linked.length }), ...(r.skippedAmbiguous ? [t("transfers.page.leftToChoose", { count: r.skippedAmbiguous })] : [])].join(" ")),
                })
              }
              title={t("transfers.page.linkAllHint")}
            >
              {t("transfers.page.linkAll", { count: highCount })}
            </Button>
          </>
        }
      />
      <ErrorText error={lastError([auto, mirrorEvery])} />
      {notListed !== null && (
        <div className="mb-3 flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-amber-200 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/40 dark:text-amber-200">
          <span>{t("transfers.page.notListed", { linkByHand: t("transfers.page.linkByHand"), notATransfer: t("transfers.possible.notATransfer"), needsAttention: t("terms.needsAttention") })}</span>
          <ToTransactions rows={{ ids: [notListed], label: t("transfers.page.cameFor") }} name={t("transfers.page.cameFor")} className="whitespace-nowrap">
            {t("transfers.page.seeTransaction")}
          </ToTransactions>
        </div>
      )}
      {[doubtful, mirrors, unplaced].map((q, i) => (
        <ErrorText key={i} error={q.error} />
      ))}

      <div className="mb-3 flex flex-wrap items-end gap-3 text-sm">
        <Field label={t("transfers.page.daysApartAtMost")} className="w-28">
          <Input
            type="number"
            min={0}
            max={14}
            step={1}
            value={maxDaysText}
            onChange={(e) => {
              setMaxDaysText(e.target.value);
              const v = Number(e.target.value);
              if (e.target.value.trim() !== "" && Number.isInteger(v) && v >= 0 && v <= 14) setMaxDays(v);
            }}
            onBlur={() => setMaxDaysText(String(maxDays))}
          />
        </Field>
        <Field label={t("transfers.page.exchangeRateWithin")} className="w-32">
          <Input
            type="number"
            min={0}
            max={10}
            step={0.1}
            value={fxText}
            onChange={(e) => {
              setFxText(e.target.value);
              const v = Number(e.target.value);
              if (e.target.value.trim() !== "" && Number.isFinite(v) && v >= 0 && v <= 10) setFxTolerancePct(v);
            }}
            onBlur={() => setFxText(String(fxTolerancePct))}
          />
        </Field>
        <div className="pb-2 text-xs text-neutral-500">
          {suggestions.isFetching ? t("transfers.page.looking") : suggestions.error ? null : t("transfers.page.found", { count: rows.length })}
          {lastAuto && <span className="ml-3 text-emerald-700 dark:text-emerald-400">{lastAuto}</span>}
        </div>
      </div>

      {(doubtful.data?.length ?? 0) > 0 && (
        <div {...focus.row(TRANSFER_SECTIONS.doubtful, "mb-4 rounded-lg")}>
          <div className="mb-2 flex flex-wrap items-center gap-3">
            <h2 className="text-sm font-semibold">{t("transfers.doubtful.title", { count: doubtful.data!.length })}</h2>
            <span className="text-xs text-neutral-500">{t("transfers.doubtful.about")}</span>
          </div>
          <Table pinned>
            <thead>
              <tr>
                <Th>{t("terms.from")}</Th>
                <Th />
                <Th>{t("terms.to")}</Th>
                <Th right>{t("transfers.likelihood.header")}</Th>
                <Th>{t("transfers.doubtful.why")}</Th>
                <Th />
              </tr>
            </thead>
            <tbody>
              {doubtful.data!.map((d) => (
                <tr key={d.link.id} className="hover:bg-neutral-50 dark:hover:bg-neutral-900/60">
                  <Td>
                    <Leg txn={d.out} account={d.fromAccount} />
                  </Td>
                  <Td className="text-neutral-400">→</Td>
                  <Td>
                    <Leg txn={d.in} account={d.toAccount} />
                  </Td>
                  <Td right>
                    <Badge tone={d.score === 0 ? "neutral" : "amber"}>{d.score === 0 ? t("transfers.likelihood.none") : t(LIKELIHOOD_KEY[confidenceFor(d.score)])}</Badge>
                  </Td>
                  <Td className="max-w-72 text-xs text-neutral-600 dark:text-neutral-400">
                    {d.reasons.join("; ")}
                    {d.better && (
                      <div className="mt-0.5 text-neutral-500">
                        {t("transfers.doubtful.betterFit", { account: `${d.better.account.institution} · ${d.better.account.name}`, date: d.better.leg.tradeDate, amount: money(d.better.leg.amount, d.better.leg.currency) })}
                      </div>
                    )}
                  </Td>
                  <Td right>
                    <div className="flex justify-end gap-1">
                      <Button size="sm" variant="primary" disabled={ofLink(d.link.id).busy} onClick={() => unlink.mutate(d.link.id)}>
                        {t("terms.actions.unlink")}
                      </Button>
                      {d.keepable && (
                        <Button size="sm" variant="ghost" disabled={ofLink(d.link.id).busy} onClick={() => keep.mutate(d.link.id)} title={t("transfers.doubtful.keepHint")}>
                          {t("terms.actions.keep")}
                        </Button>
                      )}
                      <BothSides out={d.out} inn={d.in} from={d.fromAccount} to={d.toAccount} />
                    </div>
                    <RowError error={ofLink(d.link.id).error} />
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      )}

      {(mirrors.data?.length ?? 0) > 0 && (
        <div {...focus.row(TRANSFER_SECTIONS.otherSides, "mb-4 rounded-lg")}>
          <div className="mb-2 flex flex-wrap items-center gap-3">
            <h2 className="text-sm font-semibold">{t("transfers.otherSide.title")}</h2>
            <span className="text-xs text-neutral-500">{t("transfers.otherSide.about")}</span>
            <Button size="sm" variant="primary" disabled={mirrorEvery.isPending} onClick={() => mirrorEvery.mutate(opts)}>
              {t("transfers.otherSide.addAll", { count: mirrors.data!.length })}
            </Button>
          </div>
          <Table pinned>
            <thead>
              <tr>
                <Th>{t("terms.date")}</Th>
                <Th>{t("terms.from")}</Th>
                <Th>{t("terms.narration")}</Th>
                <Th right>{t("terms.amount")}</Th>
                <Th>{t("transfers.otherSide.otherSideIn")}</Th>
                <Th right />
              </tr>
            </thead>
            <tbody>
              {listed(mirrors.data!).map((m) => (
                <tr key={m.leg.id} {...focus.row(m.leg.id)}>
                  <Td className="num whitespace-nowrap">{fmtDate(m.leg.tradeDate)}</Td>
                  <Td className="text-xs">
                    <LongName text={`${m.fromAccount.institution} · ${m.fromAccount.name}`} />
                  </Td>
                  <Td className="w-full max-w-0">
                    <div className="truncate text-xs" title={m.leg.narration ?? ""}>
                      {m.leg.narration}
                    </div>
                  </Td>
                  <Td right className="whitespace-nowrap">{fmtMoney(m.leg.amount, m.leg.currency)}</Td>
                  <Td className="text-xs">
                    <LongName text={`${m.toAccount.institution} · ${m.toAccount.name}`} />
                  </Td>
                  <Td right>
                    <div className="flex justify-end gap-1">
                      <Button size="sm" disabled={ofLeg(m.leg.id).busy} onClick={() => mirror.mutate({ legId: m.leg.id, toAccountId: m.toAccount.id })}>
                        {t("terms.actions.add")}
                      </Button>
                      <Button size="sm" variant="ghost" disabled={ofLeg(m.leg.id).busy} onClick={() => declineOtherSide.mutate({ legId: m.leg.id, accountIds: [m.toAccount.id] })}>
                        {t("transfers.possible.notATransfer")}
                      </Button>
                    </div>
                    <RowError error={ofLeg(m.leg.id).error} />
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
          {mirrors.data!.length > listed(mirrors.data!).length && <div className="mt-1 text-xs text-neutral-500">{t("transfers.page.more", { count: mirrors.data!.length - LISTED })}</div>}
        </div>
      )}

      {(unplaced.data?.length ?? 0) > 0 && (
        <div className="mb-4">
          <div className="mb-2 flex flex-wrap items-center gap-3">
            <h2 className="text-sm font-semibold">{t("transfers.whichAccount.title")}</h2>
            <span className="text-xs text-neutral-500">{t("transfers.whichAccount.about")}</span>
          </div>
          <Table pinned>
            <thead>
              <tr>
                <Th>{t("terms.date")}</Th>
                <Th>{t("terms.from")}</Th>
                <Th>{t("terms.narration")}</Th>
                <Th right>{t("terms.amount")}</Th>
                <Th right>{t("transfers.otherSide.otherSideIn")}</Th>
              </tr>
            </thead>
            <tbody>
              {listed(unplaced.data!).map((u) => (
                <tr key={u.leg.id} {...focus.row(u.leg.id)}>
                  <Td className="num whitespace-nowrap">{fmtDate(u.leg.tradeDate)}</Td>
                  <Td className="text-xs">
                    {u.fromAccount.institution} · {u.fromAccount.name}
                  </Td>
                  <Td className="w-full max-w-0">
                    <div className="truncate text-xs" title={u.leg.narration ?? ""}>
                      {u.leg.narration}
                    </div>
                  </Td>
                  <Td right className="whitespace-nowrap">
                    {fmtMoney(u.leg.amount, u.leg.currency)}
                    {u.remittance && <div className="text-xs text-neutral-500">{fmtMoney(u.remittance.amount, u.remittance.currency)}</div>}
                  </Td>
                  <Td right>
                    <div className="flex justify-end gap-1">
                      {u.candidates.map((c) => (
                        <Button key={c.id} size="sm" disabled={ofLeg(u.leg.id).busy} onClick={() => mirror.mutate({ legId: u.leg.id, toAccountId: c.id })}>
                          {u.remittance ? `${c.institution} · ${c.name}` : c.name}
                        </Button>
                      ))}
                      {/* every account it names, those not offered too (their statement shows the day without it): asked once */}
                      <Button
                        size="sm"
                        variant="ghost"
                        disabled={ofLeg(u.leg.id).busy}
                        onClick={() => declineOtherSide.mutate({ legId: u.leg.id, accountIds: [...new Set([...u.candidates, ...namedAccounts(u.leg, accounts.data ?? [])].map((c) => c.id))] })}
                      >
                        {t("transfers.whichAccount.noneOfThese")}
                      </Button>
                    </div>
                    <RowError error={ofLeg(u.leg.id).error} />
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
          {unplaced.data!.length > listed(unplaced.data!).length && <div className="mt-1 text-xs text-neutral-500">{t("transfers.page.more", { count: unplaced.data!.length - LISTED })}</div>}
        </div>
      )}

      <h2 className="mb-2 text-sm font-semibold">{t("transfers.possible.title")}</h2>
      {loadGate([suggestions], { failed: t("transfers.possible.loadFailed") }) ?? (rows.length === 0 ? (
        <EmptyState title={t("transfers.possible.emptyTitle")} hint={t("transfers.possible.emptyHint")} />
      ) : (
        <Table pinned>
          <thead>
            <tr>
              <Th>{t("terms.from")}</Th>
              <Th />
              <Th>{t("terms.to")}</Th>
              <Th right>{t("transfers.possible.daysApartHeader")}</Th>
              <Th right>{t("transfers.likelihood.header")}</Th>
              <Th>{t("transfers.possible.why")}</Th>
              <Th />
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={`${s.from.id}|${s.to.id}`} {...focus.row(foundBy([s.from.id, s.to.id], `${s.from.id}|${s.to.id}`), "hover:bg-neutral-50 dark:hover:bg-neutral-900/60")}>
                <Td>
                  <Leg txn={s.from} account={s.fromAccount} />
                </Td>
                <Td className="text-neutral-400">→</Td>
                <Td>
                  <Leg txn={s.to} account={s.toAccount} />
                </Td>
                <Td right className="whitespace-nowrap">
                  {s.dayGap === 0 ? t("transfers.possible.sameDay") : s.dayGap > 0 ? t("transfers.possible.daysApart", { count: s.dayGap }) : t("transfers.possible.daysApartToFirst", { count: -s.dayGap })}
                </Td>
                <Td right>
                  <Badge tone={toneFor(s.confidence)}>{t(LIKELIHOOD_KEY[s.confidence])}</Badge>
                  <div className="mt-0.5 text-[11px] text-neutral-500">
                    {s.amountMatch === "fx" ? t("transfers.possible.amount.exchangeRate", { percent: percent(s.fxDeviationPct ?? 0, 2) }) : t(AMOUNT_KEY[s.amountMatch])}
                  </div>
                </Td>
                <Td className="max-w-56 text-xs text-neutral-500">{s.hints.length ? s.hints.join("; ") : t("transfers.possible.noHints")}</Td>
                <Td right>
                  <div className="flex justify-end gap-1">
                    <Button size="sm" variant="primary" disabled={ofPair(s).busy} onClick={() => confirm.mutate({ fromTxnId: s.from.id, toTxnId: s.to.id })}>
                      {t("terms.actions.link")}
                    </Button>
                    <Button size="sm" variant="ghost" disabled={ofPair(s).busy} onClick={() => reject.mutate({ fromTxnId: s.from.id, toTxnId: s.to.id })}>
                      {t("transfers.possible.notATransfer")}
                    </Button>
                    <BothSides out={s.from} inn={s.to} from={s.fromAccount} to={s.toAccount} />
                  </div>
                  <RowError error={ofPair(s).error} />
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      ))}

      <h2 className="mb-2 mt-6 text-sm font-semibold">{t("transfers.links.title")}</h2>
      {loadGate([links, accounts], { failed: t("transfers.links.loadFailed") }) ?? ((links.data?.length ?? 0) === 0 ? (
        <div className="text-xs text-neutral-500">{t("transfers.links.empty")}</div>
      ) : (
        <Table pinned>
          <thead>
            <tr>
              <Th>{t("terms.from")}</Th>
              <Th />
              <Th>{t("terms.to")}</Th>
              <Th>{t("transfers.links.linkedBy")}</Th>
              <Th />
            </tr>
          </thead>
          <tbody>
            {(links.data ?? []).map(({ link, out, in: inn }) => (
              <tr key={link.id} className="hover:bg-neutral-50 dark:hover:bg-neutral-900/60">
                <Td>
                  <Leg txn={out} account={accountById.get(out.accountId)} />
                </Td>
                <Td className="text-neutral-400">→</Td>
                <Td>
                  <Leg txn={inn} account={accountById.get(inn.accountId)} />
                </Td>
                <Td>
                  <LinkedByBadge by={linkMadeBy(link, isCreatedSide(out) || isCreatedSide(inn))} />
                </Td>
                <Td right>
                  <div className="flex justify-end gap-1">
                    <BothSides out={out} inn={inn} from={accountById.get(out.accountId)} to={accountById.get(inn.accountId)} />
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={ofLink(link.id).busy}
                      onClick={async () => {
                        if (await ask(t("transfers.links.unlinkAsk"), t("terms.actions.unlink"))) unlink.mutate(link.id);
                      }}
                    >
                      {t("terms.actions.unlink")}
                    </Button>
                  </div>
                  <RowError error={ofLink(link.id).error} />
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      ))}

      {confirmDialog}
      <Dialog open={byHand.target !== null} onClose={byHand.close} busy={byHand.busy} title={t("transfers.byHand.title")} width="max-w-4xl">
        {byHand.target && (
          <ManualLink
            accounts={accounts.data ?? []}
            pending={byHand.busy}
            error={byHand.error}
            onCancel={byHand.close}
            onSubmit={(input) => byHand.save(() => linkByHand.mutateAsync(input))}
          />
        )}
      </Dialog>
    </>
  );
}

// -- Manual link dialog ---------------------------------------------------------

const PICK_LIMIT = 300;

type Side = "from" | "to";
const SIDE_KEYS: Record<Side, { label: StringKey; account: StringKey; earliest: StringKey; latest: StringKey }> = {
  from: { label: "transfers.byHand.from.label", account: "transfers.byHand.from.account", earliest: "transfers.byHand.from.earliest", latest: "transfers.byHand.from.latest" },
  to: { label: "transfers.byHand.to.label", account: "transfers.byHand.to.account", earliest: "transfers.byHand.to.earliest", latest: "transfers.byHand.to.latest" },
};

function TxnPicker({
  side,
  accounts,
  legFilter,
  value,
  onChange,
}: {
  side: Side;
  accounts: Account[];
  legFilter: (t: Transaction) => boolean;
  value: Transaction | null;
  onChange: (t: Transaction | null) => void;
}) {
  const { db } = useDb();
  const keys = SIDE_KEYS[side];
  const [accountId, setAccountId] = useViewState(`pick ${side} account`, "");
  const [from, setFrom] = useViewState(`pick ${side} from`, "");
  const [to, setTo] = useViewState(`pick ${side} to`, "");
  const filter = useMemo<repo.TransactionFilter>(() => ({ accountId: accountId || undefined, from: from || undefined, to: to || undefined }), [accountId, from, to]);
  const txns = useQuery({
    queryKey: ["transfers", "pick", filter],
    queryFn: () => repo.listTransactions(db, filter, { limit: PICK_LIMIT, offset: 0 }),
    enabled: accountId !== "",
  });
  const candidates = (txns.data?.rows ?? []).filter(legFilter);
  // only the newest rows are read: say so, so an older row is looked for by narrowing the dates rather than missed
  const cut = (txns.data?.total ?? 0) > PICK_LIMIT;
  return (
    <div className="flex min-w-0 flex-col gap-2">
      <div className="text-xs font-semibold">{t(keys.label)}</div>
      <Select
        aria-label={t(keys.account)}
        value={accountId}
        onChange={(e) => {
          setAccountId(e.target.value);
          onChange(null);
        }}
      >
        <option value="">{t("transfers.byHand.chooseAccount")}</option>
        {accounts.map((a) => (
          <option key={a.id} value={a.id}>
            {a.institution} · {a.name}
          </option>
        ))}
      </Select>
      <div className="flex gap-2">
        <Input aria-label={t(keys.earliest)} type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        <Input aria-label={t(keys.latest)} type="date" value={to} onChange={(e) => setTo(e.target.value)} />
      </div>
      <div className="max-h-72 overflow-auto rounded-md border border-neutral-200 dark:border-neutral-800">
        {cut && <div className="border-b border-neutral-100 p-2 text-[11px] text-amber-700 dark:border-neutral-800 dark:text-amber-400">{t("transfers.byHand.newestOnly", { limit: PICK_LIMIT, total: quantity(D(txns.data!.total)) })}</div>}
        {txns.error ? (
          <div className="p-2">
            <ErrorText error={txns.error} />
          </div>
        ) : accountId === "" ? (
          <div className="p-3 text-xs text-neutral-500">{t("transfers.byHand.chooseAccountFirst")}</div>
        ) : candidates.length === 0 ? (
          <div className="p-3 text-xs text-neutral-500">{txns.isFetching ? t("terms.state.loading") : t("transfers.byHand.noneToLink")}</div>
        ) : (
          candidates.map((txn) => (
            <label key={txn.id} className={`flex cursor-pointer items-start gap-2 border-b border-neutral-100 px-2 py-1.5 text-xs last:border-b-0 dark:border-neutral-800 ${value?.id === txn.id ? "bg-neutral-100 dark:bg-neutral-800" : ""}`}>
              <input type="radio" className="mt-0.5" checked={value?.id === txn.id} onChange={() => onChange(txn)} />
              <span className="num whitespace-nowrap">{fmtDate(txn.tradeDate)}</span>
              <span className="num whitespace-nowrap font-medium">{fmtMoney(txn.amount, txn.currency)}</span>
              <span className="truncate text-neutral-500" title={txn.narration ?? undefined}>
                {txnTypeLabel(txn.type)}
                {txn.narration ? ` · ${txn.narration}` : ""}
                {txn.flowClass === "internal" ? ` · ${t("transfers.byHand.alreadyTransfer")}` : ""}
              </span>
            </label>
          ))
        )}
      </div>
    </div>
  );
}

function ManualLink({
  accounts,
  pending,
  error,
  onCancel,
  onSubmit,
}: {
  accounts: Account[];
  pending: boolean;
  error: unknown;
  onCancel: () => void;
  onSubmit: (input: { fromTxnId: string; toTxnId: string; note?: string }) => void;
}) {
  const [out, setOut] = useState<Transaction | null>(null);
  const [inn, setInn] = useState<Transaction | null>(null);
  const [note, setNote] = useState("");
  const sameAccount = out !== null && inn !== null && out.accountId === inn.accountId;
  const amountsDiffer = out !== null && inn !== null && out.currency === inn.currency && !out.amount.eq(inn.amount);
  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-2 gap-4">
        <TxnPicker side="from" accounts={accounts} legFilter={isOutflowLeg} value={out} onChange={setOut} />
        <TxnPicker side="to" accounts={accounts} legFilter={isInflowLeg} value={inn} onChange={setInn} />
      </div>
      <Field label={t("transfers.byHand.note")} hint={t("transfers.byHand.noteHint")}>
        <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder={t("transfers.byHand.notePlaceholder")} />
      </Field>
      {sameAccount && <div className="text-xs text-red-700">{t("transfers.byHand.sameAccount")}</div>}
      {amountsDiffer && <div className="text-xs text-amber-700">{t("transfers.byHand.amountsDiffer")}</div>}
      <ErrorText error={error} />
      <div className="flex justify-end gap-2">
        <Button onClick={onCancel} disabled={pending}>{t("terms.actions.cancel")}</Button>
        <Button
          variant="primary"
          disabled={!out || !inn || sameAccount || pending}
          onClick={() => out && inn && onSubmit({ fromTxnId: out.id, toTxnId: inn.id, ...(note.trim() ? { note: note.trim() } : {}) })}
        >
          {pending ? t("transfers.byHand.linking") : t("terms.actions.link")}
        </Button>
      </div>
    </div>
  );
}
