// On the transactions opened from Spending: each row that is spending can be said to be reimbursed, or the owner's own though
// its payee is marked. Spending is read once for the list (the provider), not once a row.
import { createContext, useContext, useMemo, type ReactNode } from "react";
import type { Transaction } from "@/core/db/schema";
import { perform } from "@/core/decisions";
import type { SpendItem } from "@/core/spending";
import { useDbMutation } from "@/app/queries";
import { t } from "@/strings";
import { Badge, ErrorText } from "@/ui/primitives";
import { fmtMoney } from "@/ui/format";
import { useSpent } from "./useSpent";

type Markable = { item: SpendItem; payee: string };
const Marks = createContext<ReadonlyMap<string, Markable> | null>(null);

/** Reads Spending for the rows under it. Without it, `ClaimMark` shows nothing. */
export function ClaimMarksProvider({ children }: { children: ReactNode }) {
  const { spent } = useSpent();
  const byTxn = useMemo(() => {
    const out = new Map<string, Markable>();
    // a row's spending line; a line of the statement itself (a fee, a bill, a reimbursement) cannot be marked
    for (const item of spent?.items ?? []) if (item.rowKey !== null && !out.has(item.txnId)) out.set(item.txnId, { item, payee: spent!.parties.get(item.party)?.name ?? item.party });
    return out;
  }, [spent]);
  return <Marks.Provider value={byTxn}>{children}</Marks.Provider>;
}

/** What is said of one row, and the way to say it; nothing for a row that is no spending. */
export function ClaimMark({ txn }: { txn: Transaction }) {
  const found = useContext(Marks)?.get(txn.id);
  const say = useDbMutation((d, claim: boolean | null) =>
    perform(d, "spending.claim", { payee: found!.payee, keys: [found!.item.rowKey!], claim, row: { date: txn.tradeDate, amount: txn.amount.toFixed(2), currency: txn.currency, ...(found!.item.inr.lt(0) ? { back: true as const } : {}) } }),
  );
  if (!found) return null;
  const { item } = found;
  const values = { amount: fmtMoney(txn.amount.abs(), txn.currency), date: txn.tradeDate };
  // money that came from the payee: marking it says it is a refund of spending that is to be reimbursed
  const back = item.inr.lt(0);
  const link = "text-[11px] text-neutral-500 underline underline-offset-2";
  return (
    <div className="mt-0.5 flex flex-wrap items-center gap-x-2 text-[11px]">
      {item.claim ? (
        <>
          <Badge tone="amber">{t("spending.claim.badge")}</Badge>
          {item.rowSaid === "yes" ? (
            <button type="button" className={link} aria-label={t("spending.claim.rowUndoLabel", { ...values })} disabled={say.isPending} onClick={() => say.mutate(null)}>
              {t("terms.actions.undo")}
            </button>
          ) : (
            // its payee is marked: this one row was the owner's own
            <button type="button" className={link} aria-label={back ? t("spending.claim.rowNotBackLabel", { ...values }) : t("spending.claim.rowNotLabel", { ...values })} disabled={say.isPending} onClick={() => say.mutate(false)}>
              {t("spending.claim.rowNot")}
            </button>
          )}
        </>
      ) : item.rowSaid === "no" ? (
        <>
          <span className="text-neutral-500">{t("spending.claim.rowOwn")}</span>
          <button type="button" className={link} aria-label={t("spending.claim.rowUndoLabel", { ...values })} disabled={say.isPending} onClick={() => say.mutate(null)}>
            {t("terms.actions.undo")}
          </button>
        </>
      ) : (
        <button type="button" className={link} aria-label={back ? t("spending.claim.rowMarkBackLabel", { ...values }) : t("spending.claim.rowMarkLabel", { ...values })} disabled={say.isPending} onClick={() => say.mutate(true)}>
          {t(back ? "spending.claim.rowMarkBack" : "spending.claim.rowMark")}
        </button>
      )}
      <ErrorText error={say.error} />
    </div>
  );
}
