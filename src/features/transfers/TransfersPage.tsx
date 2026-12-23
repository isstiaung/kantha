import { useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { Account, Transaction } from "@/core/db/schema";
import { useDb } from "@/app/DbProvider";
import { useAccounts, useDbMutation } from "@/app/queries";
import * as repo from "@/core/repo";
import {
  AUTO_CONFIRM_SCORE,
  doubtfulTransferLinks,
  isInflowLeg,
  isOutflowLeg,
  listTransferLinks,
  suggestTransfers,
  suggestMirrors,
  unplacedTransfers,
  type SuggestOptions,
  type TransferSuggestion,
} from "@/core/transfers";
import { Badge, Button, Dialog, EmptyState, ErrorText, Field, Input, PageHeader, Select, Table, Td, Th } from "@/ui/primitives";
import { fmtDate, fmtMoney } from "@/ui/format";
import { useConfirm } from "@/ui/confirm";
import { txnTypeLabel } from "@/ui/labels";
import { perform } from "@/core/decisions";

const SUGGESTIONS_KEY = (o: SuggestOptions) => ["transfers", "suggestions", o] as const;
const LINKS_KEY = ["transfers", "links"] as const;

function toneFor(c: TransferSuggestion["confidence"]): "green" | "amber" | "neutral" {
  return c === "high" ? "green" : c === "medium" ? "amber" : "neutral";
}

function Leg({ t, account }: { t: Transaction; account: Account | undefined }) {
  return (
    <div className="min-w-0">
      <div className="truncate text-xs text-neutral-600 dark:text-neutral-400" title={account ? `${account.institution} · ${account.name}` : t.accountId}>
        {account ? `${account.institution} · ${account.name}` : "?"}
      </div>
      <div className="num whitespace-nowrap">
        {fmtDate(t.tradeDate)} <span className="font-medium">{fmtMoney(t.amount, t.currency)}</span>
      </div>
      {t.narration && (
        <div className="max-w-72 truncate text-xs text-neutral-500" title={t.narration}>
          {t.narration}
        </div>
      )}
    </div>
  );
}

export function TransfersPage() {
  const { db } = useDb();
  const accounts = useAccounts();
  const [maxDays, setMaxDays] = useState(3);
  const [fxTolerancePct, setFxTolerancePct] = useState(1.5);
  // What is typed, kept apart from what is applied: a field emptied to type a new figure keeps the last one in force rather
  // than reading as 0 (same day only, no FX difference) and redrawing the suggestions.
  const [maxDaysText, setMaxDaysText] = useState("3");
  const [fxText, setFxText] = useState("1.5");
  const opts = useMemo<SuggestOptions>(() => ({ maxDays, fxTolerancePct }), [maxDays, fxTolerancePct]);
  const suggestions = useQuery({ queryKey: SUGGESTIONS_KEY(opts), queryFn: () => suggestTransfers(db, opts) });
  const links = useQuery({ queryKey: LINKS_KEY, queryFn: () => listTransferLinks(db) });
  const [manualOpen, setManualOpen] = useState(false);
  const [lastAuto, setLastAuto] = useState<string | null>(null);
  const [ask, confirmDialog] = useConfirm();

  const accountById = useMemo(() => new Map((accounts.data ?? []).map((a) => [a.id, a])), [accounts.data]);

  // a pair confirmed here was looked at: it is never listed as doubtful (bulk confirmation is "Confirm all", ≥ AUTO_CONFIRM_SCORE only)
  // each is a decision: a pair by its two rows; Create all and Confirm all replay as the action
  const confirm = useDbMutation((db, s: { fromTxnId: string; toTxnId: string; note?: string }) => perform(db, "transfer.confirm", s));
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
  const highCount = rows.filter((s) => s.score >= AUTO_CONFIRM_SCORE).length;
  const error = confirm.error ?? reject.error ?? unlink.error ?? auto.error ?? keep.error ?? mirror.error ?? declineOtherSide.error ?? mirrorEvery.error ?? suggestions.error ?? links.error ?? doubtful.error ?? mirrors.error ?? unplaced.error;

  return (
    <>
      <PageHeader
        title="Transfers"
        subtitle="Money moving between your own accounts. Linked pairs are internal flows and drop out of income and outflow."
        actions={
          <>
            <Button onClick={() => setManualOpen(true)} disabled={(accounts.data?.length ?? 0) < 2}>
              Link manually...
            </Button>
            <Button
              variant="primary"
              disabled={highCount === 0 || auto.isPending}
              onClick={() =>
                auto.mutate(opts, {
                  onSuccess: (r) => setLastAuto(`Linked ${r.linked.length} pair${r.linked.length === 1 ? "" : "s"}${r.skippedAmbiguous ? `, skipped ${r.skippedAmbiguous} ambiguous` : ""}`),
                })
              }
              title={`Links every suggestion scoring ${AUTO_CONFIRM_SCORE} or more; the rest wait for you to confirm or reject them one by one`}
            >
              Confirm all ≥ {AUTO_CONFIRM_SCORE} ({highCount})
            </Button>
          </>
        }
      />
      <ErrorText error={error} />

      <div className="mb-3 flex flex-wrap items-end gap-3 text-sm">
        <Field label="Max day gap" className="w-28">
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
        <Field label="FX tolerance %" className="w-32">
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
          {suggestions.isFetching ? "Scanning..." : `${rows.length} suggestion${rows.length === 1 ? "" : "s"}`}
          {lastAuto && <span className="ml-3 text-emerald-700 dark:text-emerald-400">{lastAuto}</span>}
        </div>
      </div>

      {(doubtful.data?.length ?? 0) > 0 && (
        <div className="mb-4">
          <div className="mb-2 flex flex-wrap items-center gap-3">
            <h2 className="text-sm font-semibold">May not be between your accounts ({doubtful.data!.length})</h2>
            <span className="text-xs text-neutral-500">
              These links would not be made today: a refund or reversal, a merchant payment, money sent to someone else's account at another bank, two different people, or nothing in either narration that ties them. A linked pair counts as money moved, not spent or earned. Unlink the ones that are not yours; keep one that is and it is not listed again.
            </span>
          </div>
          <Table>
            <thead>
              <tr>
                <Th>From</Th>
                <Th />
                <Th>To</Th>
                <Th right>Score</Th>
                <Th>Why</Th>
                <Th />
              </tr>
            </thead>
            <tbody>
              {doubtful.data!.map((d) => (
                <tr key={d.link.id} className="hover:bg-neutral-50 dark:hover:bg-neutral-900/60">
                  <Td>
                    <Leg t={d.out} account={d.fromAccount} />
                  </Td>
                  <Td className="text-neutral-400">→</Td>
                  <Td>
                    <Leg t={d.in} account={d.toAccount} />
                  </Td>
                  <Td right>
                    <Badge tone={d.score === 0 ? "neutral" : "amber"}>{d.score.toFixed(2)}</Badge>
                  </Td>
                  <Td className="max-w-72 text-xs text-neutral-600 dark:text-neutral-400">
                    {d.reasons.join("; ")}
                    {d.better && (
                      <div className="mt-0.5 text-neutral-500">
                        Fits better: {d.better.account.institution} · {d.better.account.name} {fmtDate(d.better.leg.tradeDate)} {fmtMoney(d.better.leg.amount, d.better.leg.currency)} (score {d.better.score.toFixed(2)}); unlink this and it is suggested.
                      </div>
                    )}
                  </Td>
                  <Td right>
                    <div className="flex justify-end gap-1">
                      <Button size="sm" variant="primary" disabled={unlink.isPending} onClick={() => unlink.mutate(d.link.id)}>
                        Unlink
                      </Button>
                      {d.keepable && (
                        <Button size="sm" variant="ghost" disabled={keep.isPending} onClick={() => keep.mutate(d.link.id)} title="It is a transfer between your accounts: keep the link and stop listing it">
                          Keep
                        </Button>
                      )}
                    </div>
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      )}

      {(mirrors.data?.length ?? 0) > 0 && (
        <div className="mb-4">
          <div className="mb-2 flex flex-wrap items-center gap-3">
            <h2 className="text-sm font-semibold">Missing the other side</h2>
            <span className="text-xs text-neutral-500">
              These rows name one of your other accounts but that account has no matching row, usually because its statement is not imported. Creating the other side records the money as moved, not spent or earned.
            </span>
            <Button size="sm" variant="primary" disabled={mirrorEvery.isPending} onClick={() => mirrorEvery.mutate(opts)}>
              Create all ({mirrors.data!.length})
            </Button>
          </div>
          <Table>
            <thead>
              <tr>
                <Th>Date</Th>
                <Th>From</Th>
                <Th>Narration</Th>
                <Th right>Amount</Th>
                <Th>Other side in</Th>
                <Th right />
              </tr>
            </thead>
            <tbody>
              {mirrors.data!.slice(0, 50).map((m) => (
                <tr key={m.leg.id}>
                  <Td className="num whitespace-nowrap">{fmtDate(m.leg.tradeDate)}</Td>
                  <Td className="text-xs">
                    {m.fromAccount.institution} · {m.fromAccount.name}
                  </Td>
                  <Td className="w-full max-w-0">
                    <div className="truncate text-xs" title={m.leg.narration ?? ""}>
                      {m.leg.narration}
                    </div>
                  </Td>
                  <Td right className="whitespace-nowrap">{fmtMoney(m.leg.amount, m.leg.currency)}</Td>
                  <Td className="text-xs">
                    {m.toAccount.institution} · {m.toAccount.name}
                  </Td>
                  <Td right>
                    <Button size="sm" disabled={mirror.isPending} onClick={() => mirror.mutate({ legId: m.leg.id, toAccountId: m.toAccount.id })}>
                      Create
                    </Button>
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
          {mirrors.data!.length > 50 && <div className="mt-1 text-xs text-neutral-500">… {mirrors.data!.length - 50} more</div>}
        </div>
      )}

      {(unplaced.data?.length ?? 0) > 0 && (
        <div className="mb-4">
          <div className="mb-2 flex flex-wrap items-center gap-3">
            <h2 className="text-sm font-semibold">Which account?</h2>
            <span className="text-xs text-neutral-500">
              These rows name more than one of your accounts at the same place, or send money abroad, and no account shows it. Until you choose, it reads as spent or earned. Choose the account it went to; that account's statement replaces the row later. Money sent abroad to someone else: None of these.
            </span>
          </div>
          <Table>
            <thead>
              <tr>
                <Th>Date</Th>
                <Th>From</Th>
                <Th>Narration</Th>
                <Th right>Amount</Th>
                <Th right>Other side in</Th>
              </tr>
            </thead>
            <tbody>
              {unplaced.data!.slice(0, 50).map((u) => (
                <tr key={u.leg.id}>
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
                        <Button key={c.id} size="sm" disabled={mirror.isPending} onClick={() => mirror.mutate({ legId: u.leg.id, toAccountId: c.id })}>
                          {u.remittance ? `${c.institution} · ${c.name}` : c.name}
                        </Button>
                      ))}
                      {u.remittance && (
                        <Button size="sm" variant="ghost" disabled={declineOtherSide.isPending} onClick={() => declineOtherSide.mutate({ legId: u.leg.id, accountIds: u.candidates.map((c) => c.id) })}>
                          None of these
                        </Button>
                      )}
                    </div>
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
          {unplaced.data!.length > 50 && <div className="mt-1 text-xs text-neutral-500">… {unplaced.data!.length - 50} more</div>}
        </div>
      )}

      <h2 className="mb-2 text-sm font-semibold">Suggestions</h2>
      {rows.length === 0 ? (
        <EmptyState title="Nothing to review" hint="Every outflow with a matching inflow within the day window is already linked, rejected or classified." />
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>From</Th>
              <Th />
              <Th>To</Th>
              <Th right>Gap</Th>
              <Th right>Score</Th>
              <Th>Hints</Th>
              <Th />
            </tr>
          </thead>
          <tbody>
            {rows.map((s) => (
              <tr key={`${s.from.id}|${s.to.id}`} className="hover:bg-neutral-50 dark:hover:bg-neutral-900/60">
                <Td>
                  <Leg t={s.from} account={s.fromAccount} />
                </Td>
                <Td className="text-neutral-400">→</Td>
                <Td>
                  <Leg t={s.to} account={s.toAccount} />
                </Td>
                <Td right className="whitespace-nowrap">
                  {s.dayGap === 0 ? "same day" : `${s.dayGap > 0 ? "+" : ""}${s.dayGap}d`}
                </Td>
                <Td right>
                  <Badge tone={toneFor(s.confidence)}>{s.score.toFixed(2)}</Badge>
                  <div className="mt-0.5 text-[11px] text-neutral-500">
                    {s.amountMatch === "fx" ? `fx ${s.fxDeviationPct?.toFixed(2)}% off` : s.amountMatch === "net_of_fees" ? "net of fees" : s.amountMatch === "with_cashback" ? "less a cashback" : "exact"}
                  </div>
                </Td>
                <Td className="max-w-56 text-xs text-neutral-500">{s.hints.length ? s.hints.join("; ") : "none"}</Td>
                <Td right>
                  <div className="flex justify-end gap-1">
                    <Button size="sm" variant="primary" disabled={confirm.isPending} onClick={() => confirm.mutate({ fromTxnId: s.from.id, toTxnId: s.to.id })}>
                      Confirm
                    </Button>
                    <Button size="sm" variant="ghost" disabled={reject.isPending} onClick={() => reject.mutate({ fromTxnId: s.from.id, toTxnId: s.to.id })}>
                      Reject
                    </Button>
                  </div>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}

      <h2 className="mb-2 mt-6 text-sm font-semibold">Linked transfers</h2>
      {(links.data?.length ?? 0) === 0 ? (
        <div className="text-xs text-neutral-500">No links yet.</div>
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>From</Th>
              <Th />
              <Th>To</Th>
              <Th>Confidence</Th>
              <Th />
            </tr>
          </thead>
          <tbody>
            {(links.data ?? []).map(({ link, out, in: inn }) => (
              <tr key={link.id} className="hover:bg-neutral-50 dark:hover:bg-neutral-900/60">
                <Td>
                  <Leg t={out} account={accountById.get(out.accountId)} />
                </Td>
                <Td className="text-neutral-400">→</Td>
                <Td>
                  <Leg t={inn} account={accountById.get(inn.accountId)} />
                </Td>
                <Td>
                  <Badge tone={link.confidence === "high" || link.confidence === "manual" ? "green" : "amber"}>{link.confidence}</Badge>
                </Td>
                <Td right>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={unlink.isPending}
                    onClick={async () => {
                      if (await ask("Unlink this transfer? Both legs go back to the review queue.", "Unlink")) unlink.mutate(link.id);
                    }}
                  >
                    Unlink
                  </Button>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}

      {confirmDialog}
      <Dialog open={manualOpen} onClose={() => setManualOpen(false)} title="Link two transactions" width="max-w-4xl">
        {manualOpen && (
          <ManualLink
            accounts={accounts.data ?? []}
            pending={confirm.isPending}
            error={confirm.error}
            onCancel={() => setManualOpen(false)}
            onSubmit={(input) => confirm.mutate(input, { onSuccess: () => setManualOpen(false) })}
          />
        )}
      </Dialog>
    </>
  );
}

// -- Manual link dialog ---------------------------------------------------------

const PICK_LIMIT = 300;

function TxnPicker({
  label,
  accounts,
  legFilter,
  value,
  onChange,
}: {
  label: string;
  accounts: Account[];
  legFilter: (t: Transaction) => boolean;
  value: Transaction | null;
  onChange: (t: Transaction | null) => void;
}) {
  const { db } = useDb();
  const [accountId, setAccountId] = useState("");
  const [from, setFrom] = useState("");
  const [to, setTo] = useState("");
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
      <div className="text-xs font-semibold">{label}</div>
      <Select
        aria-label={`${label} account`}
        value={accountId}
        onChange={(e) => {
          setAccountId(e.target.value);
          onChange(null);
        }}
      >
        <option value="">Choose account</option>
        {accounts.map((a) => (
          <option key={a.id} value={a.id}>
            {a.institution} · {a.name}
          </option>
        ))}
      </Select>
      <div className="flex gap-2">
        <Input aria-label={`${label} from date`} type="date" value={from} onChange={(e) => setFrom(e.target.value)} />
        <Input aria-label={`${label} to date`} type="date" value={to} onChange={(e) => setTo(e.target.value)} />
      </div>
      <div className="max-h-72 overflow-auto rounded-md border border-neutral-200 dark:border-neutral-800">
        {cut && <div className="border-b border-neutral-100 p-2 text-[11px] text-amber-700 dark:border-neutral-800 dark:text-amber-400">Only the newest {PICK_LIMIT} of {txns.data!.total.toLocaleString("en-IN")} rows in this range are listed: set the dates to find an older one.</div>}
        {txns.error ? (
          <div className="p-2">
            <ErrorText error={txns.error} />
          </div>
        ) : accountId === "" ? (
          <div className="p-3 text-xs text-neutral-500">Pick an account to list its transactions.</div>
        ) : candidates.length === 0 ? (
          <div className="p-3 text-xs text-neutral-500">{txns.isFetching ? "Loading..." : "No eligible transactions in this range."}</div>
        ) : (
          candidates.map((t) => (
            <label key={t.id} className={`flex cursor-pointer items-start gap-2 border-b border-neutral-100 px-2 py-1.5 text-xs last:border-b-0 dark:border-neutral-800 ${value?.id === t.id ? "bg-neutral-100 dark:bg-neutral-800" : ""}`}>
              <input type="radio" className="mt-0.5" checked={value?.id === t.id} onChange={() => onChange(t)} />
              <span className="num whitespace-nowrap">{fmtDate(t.tradeDate)}</span>
              <span className="num whitespace-nowrap font-medium">{fmtMoney(t.amount, t.currency)}</span>
              <span className="truncate text-neutral-500" title={t.narration ?? undefined}>
                {txnTypeLabel(t.type)}
                {t.narration ? ` · ${t.narration}` : ""}
                {t.flowClass === "internal" ? " · already internal" : ""}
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
        <TxnPicker label="Money out (a withdrawal)" accounts={accounts} legFilter={isOutflowLeg} value={out} onChange={setOut} />
        <TxnPicker label="Money in (a deposit or a card payment)" accounts={accounts} legFilter={isInflowLeg} value={inn} onChange={setInn} />
      </div>
      <Field label="Note (optional)" hint="Stored on the outflow transaction's notes.">
        <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="e.g. monthly SIP funding" />
      </Field>
      {sameAccount && <div className="text-xs text-red-700">Both legs are in the same account.</div>}
      {amountsDiffer && <div className="text-xs text-amber-700">Amounts differ; link anyway if fees explain the gap.</div>}
      <ErrorText error={error} />
      <div className="flex justify-end gap-2">
        <Button onClick={onCancel}>Cancel</Button>
        <Button
          variant="primary"
          disabled={!out || !inn || sameAccount || pending}
          onClick={() => out && inn && onSubmit({ fromTxnId: out.id, toTxnId: inn.id, ...(note.trim() ? { note: note.trim() } : {}) })}
        >
          {pending ? "Linking..." : "Link"}
        </Button>
      </div>
    </div>
  );
}
