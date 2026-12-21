import { useState } from "react";
import type { Instrument } from "@/core/db/schema";
import { today } from "@/core/model/dates";
import { moneyText } from "@/core/model/moneyInput";
import { Button, Dialog, ErrorText, Field, Input, Select } from "@/ui/primitives";
import { useConfirm } from "@/ui/confirm";
import { fmtDate, fmtMoney } from "@/ui/format";
import { useAddManualPrice, useManualPrices, useRemoveManualPrice } from "./hooks";
import { CurrencySelect } from "@/features/common/CurrencySelect";

export function ManualPriceDialog({
  open,
  onClose,
  instruments,
  initialInstrumentId,
}: {
  open: boolean;
  onClose: () => void;
  instruments: Instrument[];
  initialInstrumentId?: string;
}) {
  const add = useAddManualPrice();
  const first = instruments[0];
  const [instrumentId, setInstrumentId] = useState(initialInstrumentId ?? first?.id ?? "");
  const [date, setDate] = useState(today());
  const [price, setPrice] = useState("");
  const [currency, setCurrency] = useState(instruments.find((i) => i.id === (initialInstrumentId ?? first?.id))?.currency ?? "INR");

  const pick = (id: string) => {
    setInstrumentId(id);
    const instr = instruments.find((i) => i.id === id);
    if (instr) setCurrency(instr.currency);
  };

  return (
    <Dialog open={open} onClose={onClose} title="Add manual price" width="max-w-md">
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          add.mutate(
            { instrumentId, date, price: moneyText(price), currency },
            {
              onSuccess: () => {
                setPrice("");
                onClose();
              },
            },
          );
        }}
      >
        <Field label="Instrument">
          <Select required value={instrumentId} onChange={(e) => pick(e.target.value)}>
            {instruments.map((i) => (
              <option key={i.id} value={i.id}>
                {i.name}
                {i.symbol ? ` (${i.symbol})` : ""}
              </option>
            ))}
          </Select>
        </Field>
        <div className="grid grid-cols-3 gap-3">
          <Field label="Date">
            <Input type="date" required max={today()} value={date} onChange={(e) => setDate(e.target.value)} />
          </Field>
          <Field label="Price" hint="Per unit, or per gram for gold">
            <Input required inputMode="decimal" className="num" value={price} placeholder="0.00" onChange={(e) => setPrice(e.target.value)} />
          </Field>
          <Field label="Currency">
            <CurrencySelect required value={currency} onChange={setCurrency} />
          </Field>
        </div>
        <p className="text-[11px] text-neutral-500">A manual price replaces the fetched price for that day and is never overwritten by a refresh.</p>
        <ManualPriceList instrumentId={instrumentId} />
        <ErrorText error={add.error} />
        <div className="flex justify-end gap-2 pt-1">
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="primary" type="submit" disabled={add.isPending || !instrumentId}>
            Save price
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/** The prices typed by hand for one instrument, each with a way to take it back (after the app's own confirmation). */
export function ManualPriceList({ instrumentId, what = "price" }: { instrumentId: string; what?: string }) {
  const list = useManualPrices(instrumentId);
  const remove = useRemoveManualPrice();
  const [ask, confirmDialog] = useConfirm();
  const rows = list.data ?? [];
  if (list.error) return <ErrorText error={list.error} />;
  if (rows.length === 0) return null;
  return (
    <div className="text-xs">
      {confirmDialog}
      <div className="mb-1 font-medium text-neutral-600 dark:text-neutral-400">Entered by hand</div>
      <ul className="max-h-40 divide-y divide-neutral-100 overflow-auto rounded border border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800">
        {rows.map((p) => (
          <li key={p.date} className="flex items-center justify-between gap-2 px-2 py-1">
            <span className="num">{fmtDate(p.date)}</span>
            <span className="num flex-1 text-right">{fmtMoney(p.price, p.currency)}</span>
            <Button
              size="sm"
              variant="ghost"
              disabled={remove.isPending}
              aria-label={`Remove the ${what} of ${fmtDate(p.date)}`}
              onClick={async () => {
                if (await ask(`Remove the ${what} of ${fmtDate(p.date)} (${fmtMoney(p.price, p.currency)})?`, "Remove")) remove.mutate({ instrumentId, date: p.date });
              }}
            >
              Remove
            </Button>
          </li>
        ))}
      </ul>
      <ErrorText error={remove.error} />
    </div>
  );
}
