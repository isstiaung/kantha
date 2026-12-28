import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useDb } from "@/app/DbProvider";
import { useAccounts, useDbMutation, useInstruments } from "@/app/queries";
import { perform } from "@/core/decisions";
import { PAID_OUT_DAYS, paidOutCredits } from "@/core/fixedincome/paidOut";
import { termsOf } from "@/core/fixedincome";
import { addDays } from "@/core/model/dates";
import { Button, Dialog, ErrorText } from "@/ui/primitives";
import type { SavingDialog, SavingWork } from "@/ui/savingDialog";
import { fmtDate, fmtMoney } from "@/ui/format";
import { t } from "@/strings";

/** A matured holding, and the account it is held in. */
export interface MaturedHolding {
  instrumentId: string;
  accountId: string;
}

/** "It was paid out": the bank credit that paid a matured holding, chosen by the user, closes it. */
export function PaidOutDialog({ dialog }: { dialog: SavingDialog<MaturedHolding> }) {
  const holding = dialog.target;
  const instruments = useInstruments();
  const name = instruments.data?.find((i) => i.id === holding?.instrumentId)?.name ?? "";
  return (
    <Dialog open={holding !== null} onClose={dialog.close} busy={dialog.busy} title={t("fixedincome.matured.title", { name })} width="max-w-2xl">
      {holding !== null && <Choose key={`${holding.instrumentId}|${holding.accountId}`} holding={holding} dialog={dialog} />}
    </Dialog>
  );
}

function Choose({ holding, dialog }: { holding: MaturedHolding; dialog: SavingWork }) {
  const { db } = useDb();
  const accounts = useAccounts();
  const instruments = useInstruments();
  const [chosen, setChosen] = useState<string | null>(null);
  const credits = useQuery({ queryKey: ["fixedincome", "paidOut", holding.instrumentId, holding.accountId], queryFn: () => paidOutCredits(db, holding.instrumentId, holding.accountId) });
  const close = useDbMutation((d, creditId: string) => perform(d, "fixedIncome.paidOut", { ...holding, creditId }));
  const instrument = instruments.data?.find((i) => i.id === holding.instrumentId);
  const matures = (instrument ? termsOf(instrument) : null)?.maturityDate;
  const accountName = (id: string) => {
    const a = accounts.data?.find((x) => x.id === id);
    return a ? `${a.institution} · ${a.name}` : "";
  };
  return (
    <div className="flex flex-col gap-3 text-sm">
      <p className="text-xs text-neutral-500">{t("fixedincome.matured.about")}</p>
      <ErrorText error={credits.error ?? dialog.error} />
      {credits.isPending ? (
        <div className="text-xs text-neutral-500">{t("terms.state.loading")}</div>
      ) : (credits.data?.length ?? 0) === 0 ? (
        !credits.error &&
        matures && <div className="text-xs">{t("fixedincome.matured.none", { from: addDays(matures, -PAID_OUT_DAYS.before), to: addDays(matures, PAID_OUT_DAYS.after) })}</div>
      ) : (
        <div className="max-h-72 overflow-auto rounded-md border border-neutral-200 dark:border-neutral-800">
          {credits.data!.map(({ credit }) => (
            <label key={credit.id} className="flex cursor-pointer items-start gap-2 border-b border-neutral-100 px-2 py-1.5 text-xs last:border-b-0 dark:border-neutral-800">
              <input type="radio" name="paid-out" className="mt-0.5" disabled={dialog.busy} checked={chosen === credit.id} onChange={() => setChosen(credit.id)} />
              <span className="num whitespace-nowrap">{fmtDate(credit.tradeDate)}</span>
              <span className="num whitespace-nowrap font-medium">{fmtMoney(credit.amount, credit.currency)}</span>
              <span className="w-44 shrink-0 truncate" title={accountName(credit.accountId)}>
                {accountName(credit.accountId)}
              </span>
              <span className="min-w-0 flex-1 truncate text-neutral-500" title={credit.narration ?? undefined}>
                {credit.narration}
              </span>
            </label>
          ))}
        </div>
      )}
      <div className="flex justify-end gap-2">
        <Button onClick={dialog.close} disabled={dialog.busy}>{t("terms.actions.cancel")}</Button>
        <Button variant="primary" disabled={chosen === null || dialog.busy} onClick={() => chosen && dialog.save(() => close.mutateAsync(chosen))}>
          {t("fixedincome.matured.close")}
        </Button>
      </div>
    </div>
  );
}
