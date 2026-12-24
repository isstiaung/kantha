import { useMemo, useState } from "react";
import type { Account } from "@/core/db/schema";
import { perform } from "@/core/decisions";
import type * as repo from "@/core/repo";
import { useAccounts, useAppSettings, useDbMutation, useEngineInput } from "@/app/queries";
import { netWorthAt } from "@/core/engine/networth";
import { today } from "@/core/model/dates";
import { Badge, Button, Dialog, EmptyState, ErrorText, Field, Input, loadGate, PageHeader, SortTh, Table, Td, Th, sortRows, type SortState } from "@/ui/primitives";
import { t } from "@/strings";
import { money } from "@/strings/format";
import { fmtDate, fmtMoney } from "@/ui/format";
import { ACCOUNT_STATUS_LABELS, ACCOUNT_TYPE_LABELS, countryLabel } from "@/ui/labels";
import { AccountForm } from "./AccountForm";
import { NewPropertyForm, PropertyUpdateForm, propertyHolding as heldProperty } from "./PropertyDialog";
import { MoneyIn } from "./MoneyIn";
import { moneyText } from "@/core/model/moneyInput";

export function AccountsPage() {
  const [note, setNote] = useState<string | null>(null);
  const accounts = useAccounts();
  const input = useEngineInput();
  const settings = useAppSettings();
  /** Today's value of each account in INR, cash apart from holdings (deposits booked in a bank, stock in a broker), as the dashboard counts them; an unpriced holding is counted and shown. */
  const values = useMemo(() => {
    if (!input.data) return null;
    const { valued } = netWorthAt({ ...input.data, staleDays: settings.data?.staleDays }, today());
    type Dec = import("@/core/model/decimal").Dec;
    // a holding with no price is either counted at what was paid for it (atCost) or not counted at all: told apart
    const out = new Map<string, { cash: Dec | null; cashNoFx: boolean; holdings: Dec | null; unpriced: number; atCost: number }>();
    for (const v of valued) {
      const cur = out.get(v.position.accountId) ?? { cash: null, cashNoFx: false, holdings: null, unpriced: 0, atCost: 0 };
      const key = v.position.instrumentId === null ? "cash" : "holdings";
      if (v.valueInr) cur[key] = cur[key] ? cur[key]!.plus(v.valueInr) : v.valueInr;
      if (v.unpriced) {
        if (key === "cash") cur.cashNoFx = true; // a balance with no rate to INR, not a holding without a price
        else if (v.atCost && v.valueInr) cur.atCost += 1;
        else cur.unpriced += 1;
      }
      out.set(v.position.accountId, cur);
    }
    return out;
  }, [input.data, settings.data?.staleDays]);
  const [editing, setEditing] = useState<Account | "new" | null>(null);

  // each is a decision: performed as an action and kept in the journal for a replay
  const create = useDbMutation((db, input: repo.AccountInput) => perform(db, "account.create", input));
  const update = useDbMutation((db, a: { id: string; patch: Partial<repo.AccountInput> }) => perform(db, "account.update", a));
  const remove = useDbMutation((db, id: string) => perform(db, "account.delete", { id }));
  const [removing, setRemoving] = useState<Account | null>(null);
  // a statement balance entered by hand: a card started from its latest statement, or any account brought to a printed balance
  const [balanceFor, setBalanceFor] = useState<Account | null>(null);
  // a property owned in whole or part
  const [addingProperty, setAddingProperty] = useState(false);
  const [propertyFor, setPropertyFor] = useState<Account | null>(null);
  const propertyHolding = (a: Account) => {
    const h = input.data ? heldProperty(input.data.transactions, a.id) : null;
    return h ? { instrumentId: h.instrumentId, share: h.share.toFixed() } : null;
  };
  const [balanceDate, setBalanceDate] = useState("");
  const [balanceAmount, setBalanceAmount] = useState("");
  const [balanceStarts, setBalanceStarts] = useState(false);
  const statementBalance = useDbMutation((db, b: { id: string; date: string; balance: string; trackFrom: boolean }) => perform(db, "account.statementBalance", b));

  type Col = "institution" | "name" | "type" | "currency" | "country" | "status" | "openedAt";
  const [sort, setSort] = useState<SortState<Col>>({ by: "institution", dir: "asc" });
  const rows = sortRows(accounts.data ?? [], sort, (a, by) => a[by]);

  return (
    <>
      <PageHeader
        title={t("accounts.page.title")}
        subtitle={t("accounts.page.subtitle")}
        actions={
          <div className="flex gap-2">
            <Button onClick={() => setAddingProperty(true)}>{t("accounts.page.addProperty")}</Button>
            <Button variant="primary" onClick={() => setEditing("new")}>
              {t("accounts.page.addAccount")}
            </Button>
          </div>
        }
      />
      {remove.error && <div className="mb-3 text-xs text-red-600">{String((remove.error as Error).message)}</div>}
      {note && <div className="mb-3 text-xs text-neutral-600">{note}</div>}
      {loadGate([accounts], { failed: t("accounts.page.loadFailed") }) ?? (rows.length === 0 ? (
        <EmptyState
          title={t("accounts.page.emptyTitle")}
          hint={t("accounts.page.emptyHint")}
          action={<Button onClick={() => setEditing("new")}>{t("accounts.page.addFirst")}</Button>}
        />
      ) : (
        <Table>
          <thead>
            <tr>
              <SortTh col="institution" sort={sort} onSort={setSort}>{t("terms.institution")}</SortTh>
              <SortTh col="name" sort={sort} onSort={setSort}>{t("terms.account")}</SortTh>
              <SortTh col="type" sort={sort} onSort={setSort}>{t("accounts.columns.type")}</SortTh>
              <SortTh col="currency" sort={sort} onSort={setSort}>{t("terms.currency")}</SortTh>
              <SortTh col="country" sort={sort} onSort={setSort}>{t("accounts.columns.country")}</SortTh>
              <SortTh col="status" sort={sort} onSort={setSort}>{t("accounts.columns.status")}</SortTh>
              <SortTh col="openedAt" sort={sort} onSort={setSort}>{t("accounts.columns.openedOn")}</SortTh>
              <Th right>{t("accounts.columns.cash")}</Th>
              <Th right>{t("accounts.columns.holdings")}</Th>
              <Th />
            </tr>
          </thead>
          <tbody>
            {rows.map((a) => (
              <tr key={a.id} className="hover:bg-neutral-50 dark:hover:bg-neutral-900/60">
                <Td>{a.institution}</Td>
                <Td className="font-medium">{a.name}</Td>
                <Td>{ACCOUNT_TYPE_LABELS[a.type]}</Td>
                <Td className="num">{a.currency}</Td>
                <Td>{countryLabel(a.country)}</Td>
                <Td>
                  <Badge tone={a.status === "active" ? "green" : a.status === "dormant" ? "amber" : "neutral"}>{ACCOUNT_STATUS_LABELS[a.status]}</Badge>
                </Td>
                <Td className="num">{fmtDate(a.openedAt)}</Td>
                <Td right className="num">
                  {values === null ? t("app.format.pending") : values.get(a.id)?.cash ? fmtMoney(values.get(a.id)!.cash!, "INR") : values.get(a.id)?.cashNoFx ? <span className="text-amber-700 dark:text-amber-300">{t("accounts.row.noExchangeRate", { currency: a.currency })}</span> : <span className="text-neutral-400">{t("terms.format.none")}</span>}
                </Td>
                <Td right className="num">
                  {values === null ? t("app.format.pending") : (() => {
                    const v = values.get(a.id);
                    if (!v || (!v.holdings && !v.unpriced && !v.atCost)) return <span className="text-neutral-400">{t("terms.format.none")}</span>;
                    const notes = [
                      ...(v.atCost ? [t("accounts.row.atCostNote", { count: v.atCost })] : []),
                      ...(v.unpriced ? [t("accounts.row.noPriceNote", { count: v.unpriced })] : []),
                    ];
                    return (
                      <span title={notes.length ? notes.join("; ") : undefined}>
                        {v.holdings ? fmtMoney(v.holdings, "INR") : ""}
                        {v.atCost ? <span className="ml-1 text-amber-700 dark:text-amber-300">{t("accounts.row.atCost", { count: v.atCost })}</span> : null}
                        {v.unpriced ? <span className="ml-1 text-amber-700 dark:text-amber-300">{t("accounts.row.noPrice", { count: v.unpriced })}</span> : null}
                      </span>
                    );
                  })()}
                </Td>
                <Td right>
                  <div className="flex justify-end gap-1">
                    <Button size="sm" variant="ghost" onClick={() => setEditing(a)}>
                      {t("accounts.row.edit")}
                    </Button>
                    {a.type === "property" && propertyHolding(a) && (
                      <Button size="sm" variant="ghost" onClick={() => setPropertyFor(a)}>
                        {t("accounts.row.valueAndShare")}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        setBalanceFor(a);
                        setBalanceDate("");
                        setBalanceAmount("");
                        // a card is usually started from its latest statement; any other account usually has its history in
                        setBalanceStarts(a.type === "credit_card");
                      }}
                    >
                      {t("accounts.row.statementBalance")}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setRemoving(a)}>
                      {t("terms.actions.delete")}
                    </Button>
                  </div>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      ))}
      {(accounts.data ?? []).some((a) => a.type === "bank") && <MoneyIn />}

      <Dialog open={removing !== null} onClose={() => setRemoving(null)} title={t("accounts.delete.title")} width="max-w-md">
        {removing && (
          <div className="flex flex-col gap-3 text-sm">
            <p>
              <span className="font-medium">
                {removing.institution} · {removing.name}
              </span>{" "}
              {t("accounts.delete.after")}
            </p>
            {remove.error ? <ErrorText error={remove.error} /> : null}
            <div className="flex justify-end gap-2">
              <Button type="button" onClick={() => setRemoving(null)} disabled={remove.isPending}>
                {t("terms.actions.cancel")}
              </Button>
              <Button
                type="button"
                variant="danger"
                disabled={remove.isPending}
                onClick={() => {
                  const id = removing.id;
                  remove.mutate(id, { onSuccess: () => setRemoving(null) });
                }}
              >
                {t("accounts.delete.confirm")}
              </Button>
            </div>
          </div>
        )}
      </Dialog>
      <Dialog open={addingProperty} onClose={() => setAddingProperty(false)} title={t("accounts.property.title")} width="max-w-lg">
        {addingProperty && <NewPropertyForm onDone={() => setAddingProperty(false)} onCancel={() => setAddingProperty(false)} />}
      </Dialog>
      <Dialog open={propertyFor !== null} onClose={() => setPropertyFor(null)} title={propertyFor ? propertyFor.name : t("accounts.property.fallbackTitle")} width="max-w-md">
        {propertyFor && propertyHolding(propertyFor) && (
          <PropertyUpdateForm account={propertyFor} instrumentId={propertyHolding(propertyFor)!.instrumentId} currentShare={propertyHolding(propertyFor)!.share} onDone={() => setPropertyFor(null)} onCancel={() => setPropertyFor(null)} />
        )}
      </Dialog>
      <Dialog open={balanceFor !== null} onClose={() => setBalanceFor(null)} title={t("terms.statementBalance")} width="max-w-md">
        {balanceFor && (
          <form
            className="flex flex-col gap-3 text-sm"
            onSubmit={(e) => {
              e.preventDefault();
              statementBalance.mutate({ id: balanceFor.id, date: balanceDate, balance: moneyText(balanceAmount), trackFrom: balanceStarts }, { onSuccess: () => setBalanceFor(null) });
            }}
          >
            <p className="text-neutral-600 dark:text-neutral-400">
              {balanceFor.type === "credit_card" ? t("accounts.balance.introCard") : t("accounts.balance.intro")}
            </p>
            <Field label={t("accounts.balance.date")}>
              <Input type="date" required value={balanceDate} onChange={(e) => setBalanceDate(e.target.value)} />
            </Field>
            <Field label={balanceFor.type === "credit_card" ? t("accounts.balance.owed", { currency: balanceFor.currency }) : t("accounts.balance.amount", { currency: balanceFor.currency })}>
              <Input inputMode="decimal" required value={balanceAmount} onChange={(e) => setBalanceAmount(e.target.value)} placeholder={t("accounts.balance.amountPlaceholder")} />
            </Field>
            <label className="flex items-start gap-2">
              <input type="checkbox" className="mt-0.5" checked={balanceStarts} onChange={(e) => setBalanceStarts(e.target.checked)} />
              <span>
                {t("accounts.balance.startHere")}
                <span className="block text-xs text-neutral-500">{t("accounts.balance.startHereHint")}</span>
              </span>
            </label>
            {statementBalance.error ? <ErrorText error={statementBalance.error} /> : null}
            <div className="flex justify-end gap-2">
              <Button type="button" onClick={() => setBalanceFor(null)} disabled={statementBalance.isPending}>
                {t("terms.actions.cancel")}
              </Button>
              <Button type="submit" variant="primary" disabled={statementBalance.isPending || !balanceDate || !balanceAmount}>
                {t("terms.actions.save")}
              </Button>
            </div>
          </form>
        )}
      </Dialog>
      <Dialog open={editing !== null} onClose={() => setEditing(null)} title={editing === "new" ? t("accounts.form.newTitle") : t("accounts.form.editTitle")}>
        {editing !== null && (
          <AccountForm
            key={editing === "new" ? "new" : editing.id}
            initial={editing === "new" ? undefined : editing}
            pending={create.isPending || update.isPending}
            error={create.error ?? update.error}
            onCancel={() => setEditing(null)}
            onSubmit={(input) => {
              if (editing === "new") create.mutate(input, { onSuccess: () => setEditing(null) });
              else
                update.mutate(
                  { id: editing.id, patch: input },
                  {
                    // an account closed on a date ends at zero: the action closes it and writes off what the ledger still holds
                    onSuccess: ({ account, writtenOff }) => {
                      setEditing(null);
                      if (account.status === "closed" && account.closedAt) setNote(writtenOff ? t("accounts.closed.writtenOff", { account: account.name, amount: money(writtenOff.amount.neg(), writtenOff.currency), date: account.closedAt }) : null);
                    },
                  },
                );
            }}
          />
        )}
      </Dialog>
    </>
  );
}
