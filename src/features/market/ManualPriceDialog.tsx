import { useState } from "react";
import type { Instrument } from "@/core/db/schema";
import { today } from "@/core/model/dates";
import { moneyText } from "@/core/model/moneyInput";
import { Button, Dialog, ErrorText, Field, Input, Select } from "@/ui/primitives";
import { useConfirm } from "@/ui/confirm";
import { fmtDate, fmtMoney } from "@/ui/format";
import { useAddManualPrice, useManualPrices, useRemoveManualPrice } from "./hooks";
import { CurrencySelect } from "@/features/common/CurrencySelect";
import type { SavingWork } from "@/ui/savingDialog";
import { t } from "@/strings";
import { money } from "@/strings/format";

export function ManualPriceDialog({
  dialog,
  instruments,
  initialInstrumentId,
}: {
  /** The page's: this is drawn only while it is open. */
  dialog: SavingWork;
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
    <Dialog open onClose={dialog.close} busy={dialog.busy} title={t("market.byHand.title")} width="max-w-md">
      <form
        className="flex flex-col gap-3"
        onSubmit={(e) => {
          e.preventDefault();
          dialog.save(() => add.mutateAsync({ instrumentId, date, price: moneyText(price), currency }));
        }}
      >
        <Field label={t("terms.instrument")}>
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
          <Field label={t("terms.date")}>
            <Input type="date" required max={today()} value={date} onChange={(e) => setDate(e.target.value)} />
          </Field>
          <Field label={t("terms.price")} hint={t("market.byHand.priceHint")}>
            <Input required inputMode="decimal" className="num" value={price} placeholder={t("market.byHand.pricePlaceholder")} onChange={(e) => setPrice(e.target.value)} />
          </Field>
          <Field label={t("terms.currency")}>
            <CurrencySelect required value={currency} onChange={setCurrency} />
          </Field>
        </div>
        <p className="text-[11px] text-neutral-500">{t("market.byHand.note")}</p>
        <ManualPriceList instrumentId={instrumentId} />
        <ErrorText error={dialog.error} />
        <div className="flex justify-end gap-2 pt-1">
          <Button onClick={dialog.close} disabled={dialog.busy}>
            {t("terms.actions.cancel")}
          </Button>
          <Button variant="primary" type="submit" disabled={dialog.busy || !instrumentId}>
            {t("terms.actions.add")}
          </Button>
        </div>
      </form>
    </Dialog>
  );
}

/** The prices typed by hand for one instrument, each with a way to take it back (after the app's own confirmation). */
export function ManualPriceList({ instrumentId, what = t("market.byHand.priceWord") }: { instrumentId: string; what?: string }) {
  const list = useManualPrices(instrumentId);
  const remove = useRemoveManualPrice();
  const [ask, confirmDialog] = useConfirm();
  const rows = list.data ?? [];
  if (list.error) return <ErrorText error={list.error} />;
  if (rows.length === 0) return null;
  return (
    <div className="text-xs">
      {confirmDialog}
      <div className="mb-1 font-medium text-neutral-600 dark:text-neutral-400">{t("market.byHand.listTitle")}</div>
      <ul className="max-h-40 divide-y divide-neutral-100 overflow-auto rounded border border-neutral-200 dark:divide-neutral-800 dark:border-neutral-800">
        {rows.map((p) => (
          <li key={p.date} className="flex items-center justify-between gap-2 px-2 py-1">
            <span className="num">{fmtDate(p.date)}</span>
            <span className="num flex-1 text-right">{fmtMoney(p.price, p.currency)}</span>
            <Button
              size="sm"
              variant="ghost"
              disabled={remove.isPending}
              aria-label={t("market.byHand.remove", { what, date: p.date })}
              onClick={async () => {
                if (await ask(t("market.byHand.removeQuestion", { what, date: p.date, amount: money(p.price, p.currency) }), t("terms.actions.remove"))) remove.mutate({ instrumentId, date: p.date });
              }}
            >
              {t("terms.actions.remove")}
            </Button>
          </li>
        ))}
      </ul>
      <ErrorText error={remove.error} />
    </div>
  );
}
