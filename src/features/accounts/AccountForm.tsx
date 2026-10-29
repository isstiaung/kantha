import { useState } from "react";
import type { Account } from "@/core/db/schema";
import { ACCOUNT_STATUSES, ACCOUNT_TYPES } from "@/core/model/enums";
import type { AccountInput } from "@/core/repo";
import { Button, ErrorText, Field, Input, Select, Textarea } from "@/ui/primitives";
import { titleCase } from "@/ui/format";
import { ACCOUNT_TYPE_LABELS } from "@/ui/labels";

const COUNTRIES = ["IN", "US", "SG"];
const CURRENCIES = ["INR", "USD", "SGD", "EUR", "GBP", "AED"];

export function AccountForm({
  initial,
  onSubmit,
  onCancel,
  pending,
  error,
}: {
  initial?: Account;
  onSubmit: (input: AccountInput) => void;
  onCancel: () => void;
  pending?: boolean;
  error?: unknown;
}) {
  const [f, setF] = useState<AccountInput>({
    name: initial?.name ?? "",
    institution: initial?.institution ?? "",
    type: initial?.type ?? "bank",
    currency: initial?.currency ?? "INR",
    country: initial?.country ?? "IN",
    status: initial?.status ?? "active",
    openedAt: initial?.openedAt ?? null,
    closedAt: initial?.closedAt ?? null,
    identifiers: initial?.identifiers ?? {},
    notes: initial?.notes ?? null,
  });
  const ids = f.identifiers ?? {};
  const setId = (k: string, v: string) => {
    const next = { ...ids };
    if (v.trim() === "") delete next[k];
    else next[k] = v.trim();
    set("identifiers", next);
  };
  const set = <K extends keyof AccountInput>(k: K, v: AccountInput[K]) => setF((p) => ({ ...p, [k]: v }));

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        onSubmit({ ...f, openedAt: f.openedAt || null, closedAt: f.closedAt || null, notes: f.notes || null });
      }}
    >
      <div className="grid grid-cols-2 gap-3">
        <Field label="Institution">
          <Input required value={f.institution} onChange={(e) => set("institution", e.target.value)} placeholder="HDFC Bank" />
        </Field>
        <Field label="Account name">
          <Input required value={f.name} onChange={(e) => set("name", e.target.value)} placeholder="Savings ••1234" />
        </Field>
        <Field label="Type">
          <Select value={f.type} onChange={(e) => set("type", e.target.value as AccountInput["type"])}>
            {ACCOUNT_TYPES.map((t) => (
              <option key={t} value={t}>
                {ACCOUNT_TYPE_LABELS[t]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Status">
          <Select value={f.status ?? "active"} onChange={(e) => set("status", e.target.value as AccountInput["status"])}>
            {ACCOUNT_STATUSES.map((s) => (
              <option key={s} value={s}>
                {titleCase(s)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Cash currency" hint="The currency the account's balance is kept in; a forex card in SGD is an SGD account.">
          <Select
            required
            value={CURRENCIES.includes(f.currency) ? f.currency : "other"}
            onChange={(e) => {
              if (e.target.value !== "other") set("currency", e.target.value);
              else set("currency", "");
            }}
          >
            {CURRENCIES.map((c) => (
              <option key={c} value={c}>
                {c}
              </option>
            ))}
            <option value="other">Other…</option>
          </Select>
          {!CURRENCIES.includes(f.currency) && (
            <Input className="mt-1" required placeholder="ISO code, e.g. JPY" value={f.currency} onChange={(e) => set("currency", e.target.value.toUpperCase().slice(0, 4))} />
          )}
        </Field>
        <Field label="Country">
          <Input list="countries" required value={f.country} onChange={(e) => set("country", e.target.value.toUpperCase())} />
          <datalist id="countries">
            {COUNTRIES.map((c) => (
              <option key={c} value={c} />
            ))}
          </datalist>
        </Field>
        <Field label="Opened">
          <Input type="date" value={f.openedAt ?? ""} onChange={(e) => set("openedAt", e.target.value || null)} />
        </Field>
        <Field label="Closed">
          <Input type="date" value={f.closedAt ?? ""} onChange={(e) => set("closedAt", e.target.value || null)} />
        </Field>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Last 4 digits" hint="Card or account number tail; helps match transfers and card payments">
          <Input value={ids.last4 ?? ""} onChange={(e) => setId("last4", e.target.value.replace(/\D/g, "").slice(0, 4))} placeholder="4821" maxLength={4} inputMode="numeric" />
        </Field>
        <Field label="Also named in narrations as" hint="Other names bank statements use for money going to or from this account, comma-separated. A Zerodha account already knows Indian Clearing Corp / BSE StAR MF / ICCL (Coin pays for funds that way).">
          <Input value={ids.narrationNames ?? ""} onChange={(e) => setId("narrationNames", e.target.value)} placeholder="Indian Clearing Corp, BSE StAR MF" />
        </Field>
        <Field label="UPI / client ID" hint="Optional; appears in narrations">
          <Input value={ids.upi ?? ""} onChange={(e) => setId("upi", e.target.value)} placeholder="name@okhdfcbank" />
        </Field>
      </div>
      <Field label="Notes">
        <Textarea value={f.notes ?? ""} onChange={(e) => set("notes", e.target.value)} />
      </Field>
      <ErrorText error={error} />
      <div className="flex justify-end gap-2 pt-1">
        <Button onClick={onCancel}>Cancel</Button>
        <Button variant="primary" type="submit" disabled={pending}>
          {initial ? "Save" : "Create"}
        </Button>
      </div>
    </form>
  );
}
