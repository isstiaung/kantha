import { useState } from "react";
import type { Instrument } from "@/core/db/schema";
import { today } from "@/core/model/dates";
import { Button, Dialog, ErrorText, Field, Input, Select } from "@/ui/primitives";
import { useAddManualPrice } from "./hooks";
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
            { instrumentId, date, price, currency },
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
