import { useState } from "react";
import type { Goal } from "@/core/db/schema";
import { D } from "@/core/model/decimal";
import { addYears } from "@/core/analytics";
import { today } from "@/core/model/dates";
import { parseMoneyInput } from "@/core/model/moneyInput";
import type { GoalInput } from "@/core/repo/goals";
import { Button, ErrorText, Field, Input, NAME_MAX } from "@/ui/primitives";
import { t } from "@/strings";

export function GoalForm({ initial, onSubmit, onCancel, pending, error }: { initial?: Goal; onSubmit: (input: GoalInput) => void; onCancel: () => void; pending?: boolean; error?: unknown }) {
  const [name, setName] = useState(initial?.name ?? "");
  const [amount, setAmount] = useState(initial?.targetAmount.toFixed() ?? "");
  const [date, setDate] = useState(initial?.targetDate ?? addYears(today(), 5));
  const [ret, setRet] = useState(initial?.expectedReturnPct.toFixed() ?? "10");
  const retNum = parseFloat(ret);
  const target = parseMoneyInput(amount);
  const problems: string[] = [];
  if (amount.trim() !== "" && (target === null || !target.gt(0))) problems.push(t("goals.form.amountInvalid"));
  if (date !== "" && date <= today()) problems.push(t("goals.form.dateInvalid"));
  if (ret.trim() !== "" && (Number.isNaN(retNum) || retNum < -50 || retNum > 100)) problems.push(t("goals.form.returnInvalid"));
  const valid = name.trim() !== "" && amount.trim() !== "" && date !== "" && ret.trim() !== "" && problems.length === 0;

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid) return;
        onSubmit({ name: name.trim(), targetAmount: target!, targetDate: date, expectedReturnPct: D(ret.trim()) });
      }}
    >
      <Field label={t("goals.form.name")}>
        <Input maxLength={NAME_MAX} required value={name} onChange={(e) => setName(e.target.value)} placeholder={t("goals.form.namePlaceholder")} />
      </Field>
      <div className="grid grid-cols-3 gap-3">
        <Field label={t("goals.form.targetAmount")}>
          <Input required inputMode="decimal" className="num" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder={t("goals.form.targetAmountPlaceholder")} />
        </Field>
        <Field label={t("goals.form.targetDate")}>
          <Input required type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </Field>
        <Field label={t("goals.expectedReturn")} hint={t("goals.form.expectedReturnHint")}>
          <Input required type="number" step="0.5" className="num" value={ret} onChange={(e) => setRet(e.target.value)} />
        </Field>
      </div>
      {problems.length > 0 && <div className="text-xs text-red-700 dark:text-red-400">{problems.join(" ")}</div>}
      <ErrorText error={error} />
      <div className="flex justify-end gap-2 pt-1">
        <Button onClick={onCancel} disabled={pending}>{t("terms.actions.cancel")}</Button>
        <Button variant="primary" type="submit" disabled={pending || !valid}>
          {initial ? t("terms.actions.save") : t("terms.actions.add")}
        </Button>
      </div>
    </form>
  );
}
