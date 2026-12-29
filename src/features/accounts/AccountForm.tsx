import { useState } from "react";
import type { Account } from "@/core/db/schema";
import { withClosingDate, withStatus } from "@/core/model/closeState";
import { today } from "@/core/model/dates";
import { ACCOUNT_STATUSES, ACCOUNT_TYPES, type AccountStatus } from "@/core/model/enums";
import type { AccountInput } from "@/core/repo";
import { Button, ErrorText, Field, Input, Select, Textarea, NAME_MAX } from "@/ui/primitives";
import { t } from "@/strings";
import { ACCOUNT_STATUS_LABELS, ACCOUNT_TYPE_LABELS, countryLabel } from "@/ui/labels";
import { CurrencySelect } from "@/features/common/CurrencySelect";
import { OWN_FORMS } from "./ownForms";

const COUNTRIES = ["IN", "US", "SG"];

const closing = (f: AccountInput) => ({ status: f.status ?? "active", closedAt: f.closedAt ?? null });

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
        <Field label={t("terms.institution")}>
          <Input maxLength={NAME_MAX} required value={f.institution} onChange={(e) => set("institution", e.target.value)} placeholder={t("accounts.form.institutionPlaceholder")} />
        </Field>
        <Field label={t("accounts.form.name")}>
          <Input maxLength={NAME_MAX} required value={f.name} onChange={(e) => set("name", e.target.value)} placeholder={t("accounts.form.namePlaceholder")} />
        </Field>
        <Field label={t("accounts.columns.type")} hint={initial && OWN_FORMS.has(initial.type) ? undefined : [...OWN_FORMS.values()].map((own) => t(own.hint)).join(" ") || undefined}>
          <Select value={f.type} onChange={(e) => set("type", e.target.value as AccountInput["type"])}>
            {/* a kind with a form of its own, made here, would have no holding to value: only its own form makes one */}
            {ACCOUNT_TYPES.filter((type) => !OWN_FORMS.has(type) || type === initial?.type).map((type) => (
              <option key={type} value={type}>
                {ACCOUNT_TYPE_LABELS[type]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t("accounts.columns.status")}>
          <Select value={f.status ?? "active"} onChange={(e) => setF((p) => ({ ...p, ...withStatus(closing(p), e.target.value as AccountStatus) }))}>
            {ACCOUNT_STATUSES.map((s) => (
              <option key={s} value={s}>
                {ACCOUNT_STATUS_LABELS[s]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t("terms.currency")} hint={t("accounts.form.currencyHint")}>
          <CurrencySelect required value={f.currency} onChange={(c) => set("currency", c)} />
        </Field>
        <Field label={t("accounts.columns.country")} hint={t("accounts.form.countryHint")}>
          <Input list="countries" required value={f.country} onChange={(e) => set("country", e.target.value.toUpperCase())} />
          <datalist id="countries">
            {COUNTRIES.map((c) => (
              <option key={c} value={c} label={countryLabel(c)} />
            ))}
          </datalist>
        </Field>
        <Field label={t("accounts.columns.openedOn")}>
          <Input type="date" value={f.openedAt ?? ""} onChange={(e) => set("openedAt", e.target.value || null)} />
        </Field>
        <Field label={t("accounts.form.closedOn")} hint={f.status === "closed" ? t("accounts.form.closedOnHint") : undefined}>
          <Input type="date" required={f.status === "closed"} value={f.closedAt ?? ""} onChange={(e) => setF((p) => ({ ...p, ...withClosingDate(closing(p), e.target.value || null, today()) }))} />
        </Field>
      </div>
      <div className="grid grid-cols-2 gap-3">
        <Field label={t("accounts.form.last4")} hint={t("accounts.form.last4Hint")}>
          <Input value={ids.last4 ?? ""} onChange={(e) => setId("last4", e.target.value.replace(/\D/g, "").slice(0, 4))} placeholder={t("accounts.form.last4Placeholder")} maxLength={4} inputMode="numeric" />
        </Field>
        <Field label={t("accounts.form.narrationNames")} hint={t("accounts.form.narrationNamesHint")}>
          <Input value={ids.narrationNames ?? ""} onChange={(e) => setId("narrationNames", e.target.value)} placeholder={t("accounts.form.narrationNamesPlaceholder")} />
        </Field>
        <Field label={t("accounts.form.upi")} hint={t("accounts.form.upiHint")}>
          <Input value={ids.upi ?? ""} onChange={(e) => setId("upi", e.target.value)} placeholder={t("accounts.form.upiPlaceholder")} />
        </Field>
      </div>
      <Field label={t("accounts.form.notes")}>
        <Textarea value={f.notes ?? ""} onChange={(e) => set("notes", e.target.value)} />
      </Field>
      <ErrorText error={error} />
      <div className="flex justify-end gap-2 pt-1">
        <Button onClick={onCancel} disabled={pending}>{t("terms.actions.cancel")}</Button>
        <Button variant="primary" type="submit" disabled={pending}>
          {initial ? t("terms.actions.save") : t("terms.actions.add")}
        </Button>
      </div>
    </form>
  );
}
