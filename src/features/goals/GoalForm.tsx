import { useState } from "react";
import type { Goal } from "@/core/db/schema";
import { D } from "@/core/model/decimal";
import { addYears } from "@/core/analytics";
import { today } from "@/core/model/dates";
import type { GoalInput } from "@/core/repo/goals";
import { Button, ErrorText, Field, Input } from "@/ui/primitives";

export function GoalForm({ initial, onSubmit, onCancel, pending, error }: { initial?: Goal; onSubmit: (input: GoalInput) => void; onCancel: () => void; pending?: boolean; error?: unknown }) {
  const [name, setName] = useState(initial?.name ?? "");
  const [amount, setAmount] = useState(initial?.targetAmount.toFixed() ?? "");
  const [date, setDate] = useState(initial?.targetDate ?? addYears(today(), 5));
  const [ret, setRet] = useState(initial?.expectedReturnPct.toFixed() ?? "10");
  const retNum = parseFloat(ret);
  const amountNum = parseFloat(amount);
  const problems: string[] = [];
  if (amount.trim() !== "" && (Number.isNaN(amountNum) || amountNum <= 0)) problems.push("Target amount must be above zero");
  if (date !== "" && date <= today()) problems.push("Target date must be in the future");
  if (ret.trim() !== "" && (Number.isNaN(retNum) || retNum < -50 || retNum > 100)) problems.push("Expected return must be between -50% and 100% a year");
  const valid = name.trim() !== "" && amount.trim() !== "" && date !== "" && ret.trim() !== "" && problems.length === 0;

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (!valid) return;
        onSubmit({ name: name.trim(), targetAmount: D(amount.trim()), targetDate: date, expectedReturnPct: D(ret.trim()) });
      }}
    >
      <Field label="Name">
        <Input required value={name} onChange={(e) => setName(e.target.value)} placeholder="House 2029" />
      </Field>
      <div className="grid grid-cols-3 gap-3">
        <Field label="Target amount (INR)">
          <Input required type="number" min={0} step="1000" className="num" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </Field>
        <Field label="Target date">
          <Input required type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </Field>
        <Field label="Expected return % / yr" hint="Used to project when you get there">
          <Input required type="number" step="0.5" className="num" value={ret} onChange={(e) => setRet(e.target.value)} />
        </Field>
      </div>
      {problems.length > 0 && <div className="text-xs text-red-700 dark:text-red-400">{problems.join(". ")}</div>}
      <ErrorText error={error} />
      <div className="flex justify-end gap-2 pt-1">
        <Button onClick={onCancel}>Cancel</Button>
        <Button variant="primary" type="submit" disabled={pending || !valid}>
          {initial ? "Save" : "Create"}
        </Button>
      </div>
    </form>
  );
}
