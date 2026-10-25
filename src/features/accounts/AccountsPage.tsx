import { useState } from "react";
import type { Account } from "@/core/db/schema";
import * as repo from "@/core/repo";
import { useAccounts, useDbMutation } from "@/app/queries";
import { Badge, Button, Dialog, EmptyState, PageHeader, Table, Td, Th } from "@/ui/primitives";
import { fmtDate, titleCase } from "@/ui/format";
import { ACCOUNT_TYPE_LABELS } from "@/ui/labels";
import { AccountForm } from "./AccountForm";

export function AccountsPage() {
  const accounts = useAccounts();
  const [editing, setEditing] = useState<Account | "new" | null>(null);

  const create = useDbMutation((db, input: repo.AccountInput) => repo.createAccount(db, input));
  const update = useDbMutation((db, a: { id: string; patch: Partial<repo.AccountInput> }) => repo.updateAccount(db, a.id, a.patch));
  const remove = useDbMutation((db, id: string) => repo.deleteAccount(db, id));

  const rows = accounts.data ?? [];

  return (
    <>
      <PageHeader
        title="Accounts"
        subtitle="Where things are held — one per institution account, folio set or card."
        actions={
          <Button variant="primary" onClick={() => setEditing("new")}>
            + Account
          </Button>
        }
      />
      {remove.error && <div className="mb-3 text-xs text-red-600">{String((remove.error as Error).message)}</div>}
      {rows.length === 0 ? (
        <EmptyState
          title="No accounts yet"
          hint="Start with the bank accounts — they are the money-flow spine everything else reconciles against."
          action={<Button onClick={() => setEditing("new")}>Add your first account</Button>}
        />
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>Institution</Th>
              <Th>Account</Th>
              <Th>Type</Th>
              <Th>Currency</Th>
              <Th>Country</Th>
              <Th>Status</Th>
              <Th>Opened</Th>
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
                <Td right>
                  <div className="flex justify-end gap-1">
                    <Button size="sm" variant="ghost" onClick={() => setEditing(a)}>
                      Edit
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => {
                        if (confirm(`Delete ${a.institution} · ${a.name}?`)) remove.mutate(a.id);
                      }}
                    >
                      Delete
                    </Button>
                  </div>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}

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
              else update.mutate({ id: editing.id, patch: input }, { onSuccess: () => setEditing(null) });
            }}
          />
        )}
      </Dialog>
    </>
  );
}
