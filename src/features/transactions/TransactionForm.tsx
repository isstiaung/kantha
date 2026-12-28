import { useMemo, useState } from "react";
import type { Account, Instrument, Transaction } from "@/core/db/schema";
import { D, type Dec } from "@/core/model/decimal";
import { today } from "@/core/model/dates";
import { parseMoneyInput } from "@/core/model/moneyInput";
import { TRANSACTION_TYPES, type TransactionType } from "@/core/model/enums";
import type { TransactionInput } from "@/core/repo";
import { Button, ErrorText, Field, Input, Select, Textarea } from "@/ui/primitives";
import { CurrencySelect } from "@/features/common/CurrencySelect";
import { txnTypeLabel } from "@/ui/labels";
import { t } from "@/strings";
import { money, quantity } from "@/strings/format";

/** Types that need an instrument + quantity. */
const INSTRUMENT_TYPES = new Set<TransactionType>(["BUY", "SELL", "REWARD", "SPLIT", "BONUS", "CORP_ACTION", "MATURITY"]);

interface Draft {
  accountId: string;
  instrumentId: string;
  type: TransactionType;
  tradeDate: string;
  quantity: string;
  price: string;
  amount: string;
  fees: string;
  taxes: string;
  currency: string;
  narration: string;
  notes: string;
}

/** A number as people type it: "₹5,678.91", "Rs. 1,00,000", " 35 ". Null while it is not one yet ("", ".", "-"). The one reading every form shares. */
export function toDec(s: string): Dec | null {
  return parseMoneyInput(s);
}

/** ESOP lifecycle types: not offered here, a grant and its vests come from the plan's own file. */
const ESOP_TYPES = new Set<TransactionType>(["GRANT", "VEST", "EXERCISE", "EXPIRE"]);

/**
 * The types the form offers: the ESOP lifecycle types are left out of a new row until ESOP is built, as
 * nothing would count them; a row already of one of them keeps its own type, so editing it never changes what it is.
 */
export function typesOffered(current?: TransactionType): TransactionType[] {
  return TRANSACTION_TYPES.filter((type) => !ESOP_TYPES.has(type) || type === current);
}

/** Whether a row of this type may carry a negative amount (enums.ts TRANSACTION_TYPES): a cash opening balance or adjustment, a fee or tax. */
export function signedAmount(type: TransactionType, instrumentId: string): boolean {
  return type === "FEE" || type === "TAX" || (type === "OPENING_BALANCE" && !instrumentId);
}

/**
 * A fee or tax entered below zero is money given back (enums.ts: the one sanctioned negative, cash +|amount|); the form says so under
 * the amount, so a minus typed by mistake is seen before it is saved. Null for anything else.
 */
export function refundHint(type: TransactionType, amount: string): string | null {
  if (type !== "FEE" && type !== "TAX") return null;
  const a = toDec(amount);
  return a !== null && a.isNegative() ? (type === "FEE" ? t("transactions.form.feeRefund") : t("transactions.form.taxRefund")) : null;
}

export function TransactionForm({
  initial,
  accounts,
  instruments,
  onSubmit,
  onCancel,
  pending,
  error,
}: {
  initial?: Transaction;
  accounts: Account[];
  instruments: Instrument[];
  onSubmit: (input: TransactionInput) => void;
  onCancel: () => void;
  pending?: boolean;
  error?: unknown;
}) {
  const firstAccount = accounts[0];
  const [f, setF] = useState<Draft>({
    accountId: initial?.accountId ?? firstAccount?.id ?? "",
    instrumentId: initial?.instrumentId ?? "",
    type: initial?.type ?? "BUY",
    tradeDate: initial?.tradeDate ?? today(),
    quantity: initial?.quantity?.toFixed() ?? "",
    price: initial?.price?.toFixed() ?? "",
    amount: initial?.amount.toFixed() ?? "",
    fees: initial?.fees.toFixed() ?? "0",
    taxes: initial?.taxes.toFixed() ?? "0",
    currency: initial?.currency ?? firstAccount?.currency ?? "INR",
    narration: initial?.narration ?? "",
    notes: initial?.notes ?? "",
  });
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setF((p) => ({ ...p, [k]: v }));
  // which of quantity / price / amount the user typed: the third follows from the other two until it is typed itself
  const [typed, setTyped] = useState<{ price: boolean; amount: boolean }>({ price: !!initial?.price, amount: !!initial });
  const setLinked = (k: "quantity" | "price" | "amount", v: string) => {
    const now = { price: k === "price" ? v.trim() !== "" : typed.price, amount: k === "amount" ? v.trim() !== "" : typed.amount };
    setTyped(now);
    setF((p) => {
      const next = { ...p, [k]: v };
      const q = toDec(next.quantity);
      const pr = toDec(next.price);
      const am = toDec(next.amount);
      if (!now.amount && q && pr) next.amount = q.times(pr).toDecimalPlaces(2).toFixed(2);
      else if (!now.price && k !== "price" && q && !q.isZero() && am) next.price = am.div(q).toDecimalPlaces(4).toFixed();
      return next;
    });
  };
  const [localError, setLocalError] = useState<string | null>(null);

  const account = useMemo(() => accounts.find((a) => a.id === f.accountId), [accounts, f.accountId]);
  const needsInstrument = INSTRUMENT_TYPES.has(f.type);
  // Computed while the user types, so partial input ("1,000", ".", "-") must never throw out of render.
  const computedAmount = useMemo(() => {
    const q = toDec(f.quantity);
    const pr = toDec(f.price);
    return q && pr ? q.times(pr).toDecimalPlaces(2).toFixed(2) : null;
  }, [f.quantity, f.price]);

  function submit() {
    setLocalError(null);
    if (!f.accountId) return setLocalError(t("transactions.form.errors.account"));
    if (needsInstrument && !f.instrumentId) return setLocalError(t("transactions.form.errors.instrument", { type: txnTypeLabel(f.type) }));
    const amount = toDec(f.amount) ?? (computedAmount ? D(computedAmount) : null);
    if (!amount) return setLocalError(t("transactions.form.errors.amount"));
    // amounts are kept as entered: the type gives the direction, and only these types may carry a negative amount
    // (enums.ts: an opening balance or adjustment below zero, a fee or tax reversed); anything else is refused, never flipped
    if (amount.isNegative() && !signedAmount(f.type, f.instrumentId)) return setLocalError(t("transactions.form.errors.amountSign"));
    for (const [field, v] of [[t("terms.quantity"), f.quantity], [t("terms.price"), f.price], [t("transactions.form.fees"), f.fees], [t("transactions.form.taxes"), f.taxes]] as const) {
      if (v.trim() !== "" && toDec(v) === null) return setLocalError(t("transactions.form.errors.notANumber", { field, value: v }));
    }
    try {
      onSubmit({
        accountId: f.accountId,
        instrumentId: f.instrumentId || null,
        type: f.type,
        tradeDate: f.tradeDate,
        quantity: toDec(f.quantity),
        price: toDec(f.price),
        amount,
        fees: toDec(f.fees) ?? D(0),
        taxes: toDec(f.taxes) ?? D(0),
        currency: f.currency.toUpperCase(),
        narration: f.narration || null,
        notes: f.notes || null,
      });
    } catch (e) {
      setLocalError(e instanceof Error ? e.message : String(e));
    }
  }

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="grid grid-cols-3 gap-3">
        <Field label={t("terms.account")} className="col-span-2">
          <Select
            required
            value={f.accountId}
            onChange={(e) => {
              const a = accounts.find((x) => x.id === e.target.value);
              setF((p) => ({ ...p, accountId: e.target.value, currency: a?.currency ?? p.currency }));
            }}
          >
            <option value="">—</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.institution} · {a.name}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t("transactions.form.type")}>
          <Select value={f.type} onChange={(e) => set("type", e.target.value as TransactionType)}>
            {typesOffered(initial?.type).map((type) => (
              <option key={type} value={type}>
                {txnTypeLabel(type)}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t("terms.instrument")} className="col-span-2" hint={needsInstrument ? undefined : t("transactions.form.instrumentOptional")}>
          <Select value={f.instrumentId} onChange={(e) => set("instrumentId", e.target.value)}>
            <option value="">{t("transactions.form.cashOnly")}</option>
            {/* an index is only compared with (Returns → Compare with), never held: not offered, unless this row already names one */}
            {instruments.filter((i) => i.kind !== "index" || i.id === f.instrumentId).map((i) => (
              <option key={i.id} value={i.id}>
                {i.name}
                {i.symbol ? ` (${i.symbol})` : ""}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t("terms.date")}>
          <Input type="date" required value={f.tradeDate} onChange={(e) => set("tradeDate", e.target.value)} />
        </Field>
        <Field label={t("terms.quantity")}>
          <Input inputMode="decimal" value={f.quantity} onChange={(e) => setLinked("quantity", e.target.value)} placeholder="10" />
        </Field>
        <Field label={t("terms.price")}>
          <Input inputMode="decimal" value={f.price} onChange={(e) => setLinked("price", e.target.value)} placeholder="1500.50" />
        </Field>
        <Field label={t("transactions.form.amount")} hint={refundHint(f.type, f.amount) ?? (typed.amount && computedAmount && toDec(f.amount) && !toDec(f.amount)!.eq(D(computedAmount)) ? t("transactions.form.amountComputed", { amount: f.currency ? money(D(computedAmount), f.currency.toUpperCase()) : quantity(D(computedAmount)) }) : t("transactions.form.amountHint"))}>
          <Input inputMode="decimal" value={f.amount} onChange={(e) => setLinked("amount", e.target.value)} placeholder={t("transactions.form.amountPlaceholder")} />
        </Field>
        <Field label={t("transactions.form.fees")}>
          <Input inputMode="decimal" value={f.fees} onChange={(e) => set("fees", e.target.value)} />
        </Field>
        <Field label={t("transactions.form.taxesLabel")}>
          <Input inputMode="decimal" value={f.taxes} onChange={(e) => set("taxes", e.target.value)} />
        </Field>
        <Field label={t("terms.currency")} hint={account && account.currency !== f.currency ? t("transactions.form.accountCurrency", { currency: account.currency }) : undefined}>
          <CurrencySelect required value={f.currency} onChange={(c) => set("currency", c)} />
        </Field>
      </div>
      <Field label={t("terms.narration")}>
        <Input value={f.narration} onChange={(e) => set("narration", e.target.value)} />
      </Field>
      <Field label={t("transactions.form.notes")}>
        <Textarea value={f.notes} onChange={(e) => set("notes", e.target.value)} className="min-h-14" />
      </Field>
      <ErrorText error={localError ?? error} />
      <div className="flex justify-end gap-2 pt-1">
        <Button onClick={onCancel} disabled={pending}>{t("terms.actions.cancel")}</Button>
        <Button variant="primary" type="submit" disabled={pending}>
          {initial ? t("terms.actions.save") : t("terms.actions.add")}
        </Button>
      </div>
    </form>
  );
}
