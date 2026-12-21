import { useMemo, useState } from "react";
import type { Account } from "@/core/db/schema";
import { perform } from "@/core/decisions";
import type * as repo from "@/core/repo";
import { useAccounts, useAppSettings, useDbMutation, useEngineInput } from "@/app/queries";
import { netWorthAt } from "@/core/engine/networth";
import { today } from "@/core/model/dates";
import { Badge, Button, Dialog, EmptyState, ErrorText, Field, Input, loadGate, PageHeader, SortTh, Table, Td, Th, sortRows, type SortState } from "@/ui/primitives";
import { fmtDate, titleCase, fmtMoney } from "@/ui/format";
import { ACCOUNT_TYPE_LABELS } from "@/ui/labels";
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
        title="Accounts"
        subtitle="Where things are held — one per institution account, folio set or card."
        actions={
          <div className="flex gap-2">
            <Button onClick={() => setAddingProperty(true)}>+ Property</Button>
            <Button variant="primary" onClick={() => setEditing("new")}>
              + Account
            </Button>
          </div>
        }
      />
      {remove.error && <div className="mb-3 text-xs text-red-600">{String((remove.error as Error).message)}</div>}
      {note && <div className="mb-3 text-xs text-neutral-600">{note}</div>}
      {loadGate([accounts], "the accounts") ?? (rows.length === 0 ? (
        <EmptyState
          title="No accounts yet"
          hint="Start with the bank accounts — they are the money-flow spine everything else reconciles against."
          action={<Button onClick={() => setEditing("new")}>Add your first account</Button>}
        />
      ) : (
        <Table>
          <thead>
            <tr>
              <SortTh col="institution" sort={sort} onSort={setSort}>Institution</SortTh>
              <SortTh col="name" sort={sort} onSort={setSort}>Account</SortTh>
              <SortTh col="type" sort={sort} onSort={setSort}>Type</SortTh>
              <SortTh col="currency" sort={sort} onSort={setSort}>Currency</SortTh>
              <SortTh col="country" sort={sort} onSort={setSort}>Country</SortTh>
              <SortTh col="status" sort={sort} onSort={setSort}>Status</SortTh>
              <SortTh col="openedAt" sort={sort} onSort={setSort}>Opened</SortTh>
              <Th right>Cash (₹)</Th>
              <Th right>Holdings (₹)</Th>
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
                <Td>{a.country}</Td>
                <Td>
                  <Badge tone={a.status === "active" ? "green" : a.status === "dormant" ? "amber" : "neutral"}>{titleCase(a.status)}</Badge>
                </Td>
                <Td className="num">{fmtDate(a.openedAt)}</Td>
                <Td right className="num">
                  {values === null ? "…" : values.get(a.id)?.cash ? fmtMoney(values.get(a.id)!.cash!, "INR") : values.get(a.id)?.cashNoFx ? <span className="text-amber-700 dark:text-amber-300">no {a.currency}→INR rate</span> : <span className="text-neutral-400">—</span>}
                </Td>
                <Td right className="num">
                  {values === null ? "…" : (() => {
                    const v = values.get(a.id);
                    if (!v || (!v.holdings && !v.unpriced && !v.atCost)) return <span className="text-neutral-400">—</span>;
                    const notes = [
                      ...(v.atCost ? [`${v.atCost} holding${v.atCost === 1 ? "" : "s"} without a price, counted at what was paid`] : []),
                      ...(v.unpriced ? [`${v.unpriced} holding${v.unpriced === 1 ? "" : "s"} without a price or a rate to INR, not counted`] : []),
                    ];
                    return (
                      <span title={notes.length ? notes.join("; ") : undefined}>
                        {v.holdings ? fmtMoney(v.holdings, "INR") : ""}
                        {v.atCost ? <span className="ml-1 text-amber-700 dark:text-amber-300">{v.atCost} at cost</span> : null}
                        {v.unpriced ? <span className="ml-1 text-amber-700 dark:text-amber-300">+{v.unpriced} unpriced</span> : null}
                      </span>
                    );
                  })()}
                </Td>
                <Td right>
                  <div className="flex justify-end gap-1">
                    <Button size="sm" variant="ghost" onClick={() => setEditing(a)}>
                      Edit
                    </Button>
                    {a.type === "property" && propertyHolding(a) && (
                      <Button size="sm" variant="ghost" onClick={() => setPropertyFor(a)}>
                        Value & share…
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
                      Statement balance…
                    </Button>
                    <Button size="sm" variant="ghost" onClick={() => setRemoving(a)}>
                      Delete
                    </Button>
                  </div>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      ))}
      {(accounts.data ?? []).some((a) => a.type === "bank") && <MoneyIn />}

      <Dialog open={removing !== null} onClose={() => setRemoving(null)} title="Delete this account" width="max-w-md">
        {removing && (
          <div className="flex flex-col gap-3 text-sm">
            <p>
              <span className="font-medium">
                {removing.institution} · {removing.name}
              </span>{" "}
              and everything in it go: its imports, transactions, checkpoints and valuations. Transfer links to other accounts are removed and those legs become unclassified again. Instruments it held stay. The statements can be imported again afterwards.
            </p>
            {remove.error ? <ErrorText error={remove.error} /> : null}
            <div className="flex justify-end gap-2">
              <Button type="button" onClick={() => setRemoving(null)} disabled={remove.isPending}>
                Cancel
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
                Delete account and its data
              </Button>
            </div>
          </div>
        )}
      </Dialog>
      <Dialog open={addingProperty} onClose={() => setAddingProperty(false)} title="Add a property" width="max-w-lg">
        {addingProperty && <NewPropertyForm onDone={() => setAddingProperty(false)} onCancel={() => setAddingProperty(false)} />}
      </Dialog>
      <Dialog open={propertyFor !== null} onClose={() => setPropertyFor(null)} title={propertyFor ? propertyFor.name : "Property"} width="max-w-md">
        {propertyFor && propertyHolding(propertyFor) && (
          <PropertyUpdateForm account={propertyFor} instrumentId={propertyHolding(propertyFor)!.instrumentId} currentShare={propertyHolding(propertyFor)!.share} onDone={() => setPropertyFor(null)} onCancel={() => setPropertyFor(null)} />
        )}
      </Dialog>
      <Dialog open={balanceFor !== null} onClose={() => setBalanceFor(null)} title="Statement balance" width="max-w-md">
        {balanceFor && (
          <form
            className="flex flex-col gap-3 text-sm"
            onSubmit={(e) => {
              e.preventDefault();
              statementBalance.mutate({ id: balanceFor.id, date: balanceDate, balance: moneyText(balanceAmount), trackFrom: balanceStarts }, { onSuccess: () => setBalanceFor(null) });
            }}
          >
            <p className="text-neutral-600 dark:text-neutral-400">
              {balanceFor.type === "credit_card" ? "Enter the amount owed on a statement, usually the latest. What you owe from then on comes off your net worth." : "Enter a balance a statement of this account printed. The account is brought to it on that day."}
            </p>
            <Field label="Statement date">
              <Input type="date" required value={balanceDate} onChange={(e) => setBalanceDate(e.target.value)} />
            </Field>
            <Field label={balanceFor.type === "credit_card" ? `Amount owed (${balanceFor.currency})` : `Balance (${balanceFor.currency})`}>
              <Input inputMode="decimal" required value={balanceAmount} onChange={(e) => setBalanceAmount(e.target.value)} placeholder="0.00" />
            </Field>
            <label className="flex items-start gap-2">
              <input type="checkbox" className="mt-0.5" checked={balanceStarts} onChange={(e) => setBalanceStarts(e.target.checked)} />
              <span>
                Start the account from this statement
                <span className="block text-xs text-neutral-500">Money moved to or from it before this day is not counted in it: payments to a card before its first statement here stay spending. Leave it off when the account's earlier transfers were real money in or out.</span>
              </span>
            </label>
            {statementBalance.error ? <ErrorText error={statementBalance.error} /> : null}
            <div className="flex justify-end gap-2">
              <Button type="button" onClick={() => setBalanceFor(null)} disabled={statementBalance.isPending}>
                Cancel
              </Button>
              <Button type="submit" variant="primary" disabled={statementBalance.isPending || !balanceDate || !balanceAmount}>
                Save
              </Button>
            </div>
          </form>
        )}
      </Dialog>
      <Dialog open={editing !== null} onClose={() => setEditing(null)} title={editing === "new" ? "New account" : "Edit account"}>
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
                      if (account.status === "closed" && account.closedAt) setNote(writtenOff ? `${account.name}: balance of ${fmtMoney(writtenOff.amount.neg(), writtenOff.currency)} on ${fmtDate(account.closedAt)} written off on closing.` : null);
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
