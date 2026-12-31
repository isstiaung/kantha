import { useMemo, useState } from "react";
import type { Account } from "@/core/db/schema";
import { perform } from "@/core/decisions";
import type * as repo from "@/core/repo";
import { useAccounts, useAppSettings, useDbMutation, useEngineInput } from "@/app/queries";
import { netWorthAt } from "@/core/engine/networth";
import { today } from "@/core/model/dates";
import type { AccountType } from "@/core/model/enums";
import { Badge, Button, Dialog, EmptyState, ErrorText, Field, Input, loadGate, PageHeader, SortTh, Table, Td, Th, sortRows, type SortState, LongName } from "@/ui/primitives";
import { useSavingDialog } from "@/ui/savingDialog";
import { t } from "@/strings";
import { money } from "@/strings/format";
import { fmtDate, fmtMoney } from "@/ui/format";
import { ACCOUNT_STATUS_LABELS, ACCOUNT_TYPE_LABELS, countryLabel } from "@/ui/labels";
import { AccountForm } from "./AccountForm";
import { OWN_FORMS } from "./ownForms";
import { MoneyIn } from "./MoneyIn";
import { moneyText } from "@/core/model/moneyInput";
import { useViewState } from "@/app/viewState";
import { useFocusRow } from "@/app/focusRow";
import { ToTransactions } from "./ToTransactions";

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
  const editing = useSavingDialog<Account | "new">();

  // each is a decision: performed as an action and kept in the journal for a replay
  const create = useDbMutation((db, input: repo.AccountInput) => perform(db, "account.create", input));
  const update = useDbMutation((db, a: { id: string; patch: Partial<repo.AccountInput> }) => perform(db, "account.update", a));
  const remove = useDbMutation((db, id: string) => perform(db, "account.delete", { id }));
  const removing = useSavingDialog<Account>();
  // a statement balance entered by hand: a card started from its latest statement, or any account brought to a printed balance
  const balanceOf = useSavingDialog<Account>();
  const balanceFor = balanceOf.target;
  // a kind of account with forms of its own: adding one, and changing what is in one
  const adding = useSavingDialog<AccountType>();
  const addForm = adding.target === null ? undefined : OWN_FORMS.get(adding.target)?.add;
  const updating = useSavingDialog<Account>();
  const updateForm = (a: Account) => {
    const own = OWN_FORMS.get(a.type)?.update;
    return own && input.data && own.has(a, input.data.transactions) ? { ...own, rows: input.data.transactions } : undefined;
  };
  const changing = updating.target === null ? undefined : updateForm(updating.target);
  const [balanceDate, setBalanceDate] = useState("");
  const [balanceAmount, setBalanceAmount] = useState("");
  const [balanceStarts, setBalanceStarts] = useState(false);
  const statementBalance = useDbMutation((db, b: { id: string; date: string; balance: string; trackFrom: boolean }) => perform(db, "account.statementBalance", b));

  type Col = "institution" | "name" | "type" | "status" | "openedAt";
  const [sort, setSort] = useViewState<SortState<Col>>("sort", { by: "institution", dir: "asc" });
  const rows = sortRows(accounts.data ?? [], sort, (a, by) => a[by]);
  // the account another page's item is about (Reconcile's "Needs attention")
  const focus = useFocusRow();

  return (
    <>
      <PageHeader
        title={t("accounts.page.title")}
        subtitle={t("accounts.page.subtitle")}
        actions={
          <div className="flex gap-2">
            {[...OWN_FORMS].map(([type, own]) => (
              <Button key={type} onClick={() => adding.open(type)}>
                {t(own.add.button)}
              </Button>
            ))}
            <Button variant="primary" onClick={() => editing.open("new")}>
              {t("accounts.page.addAccount")}
            </Button>
          </div>
        }
      />
      {/* the balances beside each account; the list itself is shown without them */}
      <ErrorText error={input.error ?? settings.error} />
      {note && <div className="mb-3 text-xs text-neutral-600">{note}</div>}
      {loadGate([accounts], { failed: t("accounts.page.loadFailed") }) ?? (rows.length === 0 ? (
        <EmptyState
          title={t("accounts.page.emptyTitle")}
          hint={t("accounts.page.emptyHint")}
          action={<Button onClick={() => editing.open("new")}>{t("accounts.page.addFirst")}</Button>}
        />
      ) : (
        <Table pinned>
          <thead>
            <tr>
              <SortTh col="institution" sort={sort} onSort={setSort}>{t("terms.institution")}</SortTh>
              <SortTh col="name" sort={sort} onSort={setSort}>{t("terms.account")}</SortTh>
              <SortTh col="type" sort={sort} onSort={setSort}>{t("accounts.columns.type")}</SortTh>
              <SortTh col="status" sort={sort} onSort={setSort}>{t("accounts.columns.status")}</SortTh>
              <SortTh col="openedAt" sort={sort} onSort={setSort}>{t("accounts.columns.openedOn")}</SortTh>
              <Th right>{t("accounts.columns.cash")}</Th>
              <Th right>{t("accounts.columns.holdings")}</Th>
              <Th />
            </tr>
          </thead>
          <tbody>
            {rows.map((a) => (
              <tr key={a.id} {...focus.row(a.id, "hover:bg-neutral-50 dark:hover:bg-neutral-900/60")}>
                <Td>
                  <LongName text={a.institution} className="min-w-24" />
                </Td>
                <Td>
                  <ToTransactions rows={{ accountId: a.id }} name={`${a.institution} · ${a.name}`} long className="font-medium">
                    {a.name}
                  </ToTransactions>
                  <div className="text-[11px] text-neutral-500">
                    {a.currency} · {countryLabel(a.country)}
                  </div>
                </Td>
                <Td>{ACCOUNT_TYPE_LABELS[a.type]}</Td>
                <Td>
                  <Badge tone={a.status === "active" ? "green" : a.status === "dormant" ? "amber" : "neutral"}>{ACCOUNT_STATUS_LABELS[a.status]}</Badge>
                </Td>
                <Td className="num whitespace-nowrap">{fmtDate(a.openedAt)}</Td>
                <Td right className="num">
                  {values === null ? t(input.error ? "terms.format.none" : "app.format.pending") : values.get(a.id)?.cash ? fmtMoney(values.get(a.id)!.cash!, "INR") : values.get(a.id)?.cashNoFx ? <span className="text-amber-700 dark:text-amber-300">{t("accounts.row.noExchangeRate", { currency: a.currency })}</span> : <span className="text-neutral-400">{t("terms.format.none")}</span>}
                </Td>
                <Td right className="num">
                  {values === null ? t(input.error ? "terms.format.none" : "app.format.pending") : (() => {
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
                    <Button size="sm" variant="ghost" onClick={() => editing.open(a)}>
                      {t("accounts.row.edit")}
                    </Button>
                    {updateForm(a) && (
                      <Button size="sm" variant="ghost" onClick={() => updating.open(a)}>
                        {t(updateForm(a)!.button)}
                      </Button>
                    )}
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        balanceOf.open(a);
                        setBalanceDate("");
                        setBalanceAmount("");
                        // a card is usually started from its latest statement; any other account usually has its history in
                        setBalanceStarts(a.type === "credit_card");
                      }}
                    >
                      {t("accounts.row.statementBalance")}
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => removing.open(a)}>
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

      <Dialog open={removing.target !== null} onClose={removing.close} busy={removing.busy} title={t("accounts.delete.title")} width="max-w-md">
        {removing.target && (
          <div className="flex flex-col gap-3 text-sm">
            <p>
              <span className="font-medium">
                {removing.target.institution} · {removing.target.name}
              </span>{" "}
              {t("accounts.delete.after")}
            </p>
            <ErrorText error={removing.error} />
            <div className="flex justify-end gap-2">
              <Button type="button" onClick={removing.close} disabled={removing.busy}>
                {t("terms.actions.cancel")}
              </Button>
              <Button
                type="button"
                variant="danger"
                disabled={removing.busy}
                onClick={() => {
                  const { id } = removing.target!;
                  removing.save(() => remove.mutateAsync(id));
                }}
              >
                {t("accounts.delete.confirm")}
              </Button>
            </div>
          </div>
        )}
      </Dialog>
      <Dialog open={adding.target !== null} onClose={adding.close} busy={adding.busy} title={addForm ? t(addForm.title) : ""} width="max-w-lg">
        {addForm && <addForm.Form dialog={adding} />}
      </Dialog>
      <Dialog open={updating.target !== null} onClose={updating.close} busy={updating.busy} title={updating.target?.name ?? ""} width="max-w-md">
        {updating.target && changing && <changing.Form account={updating.target} rows={changing.rows} dialog={updating} />}
      </Dialog>
      <Dialog open={balanceFor !== null} onClose={balanceOf.close} busy={balanceOf.busy} title={t("terms.statementBalance")} width="max-w-md">
        {balanceFor && (
          <form
            className="flex flex-col gap-3 text-sm"
            onSubmit={(e) => {
              e.preventDefault();
              balanceOf.save(() => statementBalance.mutateAsync({ id: balanceFor.id, date: balanceDate, balance: moneyText(balanceAmount), trackFrom: balanceStarts }));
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
            <ErrorText error={balanceOf.error} />
            <div className="flex justify-end gap-2">
              <Button type="button" onClick={balanceOf.close} disabled={balanceOf.busy}>
                {t("terms.actions.cancel")}
              </Button>
              <Button type="submit" variant="primary" disabled={balanceOf.busy || !balanceDate || !balanceAmount}>
                {t("terms.actions.save")}
              </Button>
            </div>
          </form>
        )}
      </Dialog>
      <Dialog open={editing.target !== null} onClose={editing.close} busy={editing.busy} title={editing.target === "new" ? t("accounts.form.newTitle") : t("accounts.form.editTitle")}>
        {editing.target !== null && (
          <AccountForm
            key={editing.target === "new" ? "new" : editing.target.id}
            initial={editing.target === "new" ? undefined : editing.target}
            pending={editing.busy}
            error={editing.error}
            onCancel={editing.close}
            onSubmit={(input) => {
              const target = editing.target;
              if (target === null) return;
              if (target === "new") editing.save(() => create.mutateAsync(input));
              else
                editing.save(
                  () => update.mutateAsync({ id: target.id, patch: input }),
                  // an account closed on a date ends at zero: the action closes it and writes off what the ledger still holds
                  ({ account, writtenOff }) => {
                    if (account.status === "closed" && account.closedAt) setNote(writtenOff ? t("accounts.closed.writtenOff", { account: account.name, amount: money(writtenOff.amount.neg(), writtenOff.currency), date: account.closedAt }) : null);
                  },
                );
            }}
          />
        )}
      </Dialog>
    </>
  );
}
