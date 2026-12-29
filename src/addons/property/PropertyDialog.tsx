// A property owned in whole or in part: an account of its own, a holding whose units are the user's share of it, and the
// whole property's value as dated estimates entered now and then. Net worth counts share × the latest estimate. How it came to
// the user and the original purchase are optional: they matter for capital gains and returns, never for net worth.
// Every save is one decision, so it replays after Start over.
import { useState } from "react";
import type { Account, Transaction } from "@/core/db/schema";
import type { Db } from "@/core/db/drizzle";
import { perform } from "@/core/decisions";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import { today } from "@/core/model/dates";
import { parseMoneyInput } from "@/core/model/moneyInput";
import * as repo from "@/core/repo";
import { useDbMutation } from "@/app/queries";
import { t } from "@/strings";
import { Button, ErrorText, Field, Input, Select, NAME_MAX } from "@/ui/primitives";
import type { SavingWork } from "@/ui/savingDialog";
import { ManualPriceList } from "@/features/market/ManualPriceDialog";

// written to the database as the account's institution: a value, not a text of the catalog
export const PROPERTY_INSTITUTION = "Property";

export interface NewProperty {
  name: string;
  /** The user's share, as a percentage (50 for a half). */
  sharePct: string;
  value: string;
  valueDate: string;
  how: "inherited" | "bought";
  cameOn: string;
  originalDate: string;
  originalPrice: string;
  /** What the whole property was worth when it came to the user: the start of its history in net worth. */
  valueThen: string;
}

/** A money figure as typed in one of these forms, read as every form reads one: digits, thousands commas, one decimal point,
 * a ₹ or "Rs." in front. Empty → null. Anything else ("4 lakh", a minus sign) is refused with the field's name, before anything is written. */
export function figure(label: string, typed: string): Dec | null {
  if (!typed.trim()) return null;
  const d = parseMoneyInput(typed);
  if (d === null || d.isNegative()) throw new Error(t("accounts.property.errors.figure", { field: label }));
  return d;
}

/** A percentage as typed: digits and one decimal point, a % after it allowed. Empty → null. */
function percent(label: string, typed: string): Dec | null {
  const s = typed.trim().replace(/[\s%]/g, "");
  if (!s) return null;
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(t("accounts.property.errors.percent", { field: label }));
  return D(s);
}

/** The share as units of the holding: a half is 0.5. */
const shareUnits = (pct: string) => {
  const p = percent(t("accounts.property.share"), pct);
  if (p === null) throw new Error(t("accounts.property.errors.share"));
  return p.div(100).toDecimalPlaces(8);
};

export async function addProperty(db: Db, f: NewProperty): Promise<void> {
  const share = shareUnits(f.sharePct);
  if (!share.gt(0) || share.gt(1)) throw new Error(t("accounts.property.errors.share"));
  const name = f.name.trim();
  if (!name) throw new Error(t("accounts.property.errors.name"));
  // every figure is read before the first write, so a figure the form cannot read leaves nothing half-created
  const value = figure(t("accounts.property.value"), f.value);
  const valueThen = figure(t("accounts.property.valueThen"), f.valueThen);
  const originalPrice = figure(t("accounts.property.boughtFor"), f.originalPrice);
  if (value !== null && !value.gt(0)) throw new Error(t("accounts.property.errors.aboveZero", { field: t("accounts.property.value") }));
  if (valueThen !== null && !valueThen.gt(0)) throw new Error(t("accounts.property.errors.aboveZero", { field: t("accounts.property.valueThen") }));
  if (value !== null && f.valueDate && f.valueDate > today()) throw new Error(t("accounts.property.errors.valueDateFuture"));
  // the share is held from this date: a date to come would leave it out of net worth until then
  if (f.cameOn && f.cameOn > today()) throw new Error(t("accounts.property.errors.cameOnFuture"));
  // the share received: in kind, at the share of the original price when it is known (the previous owner's cost, as tax treats
  // an inheritance), held from the original purchase for the holding period
  const cost = originalPrice !== null ? originalPrice.times(share).toDecimalPlaces(2) : ZERO;
  const estimates = [
    ...(value !== null && f.valueDate ? [{ date: f.valueDate, price: value, currency: "INR" }] : []),
    // without it, the years before the first estimate are counted at that estimate
    ...(valueThen !== null && f.cameOn && f.cameOn !== f.valueDate ? [{ date: f.cameOn, price: valueThen, currency: "INR" }] : []),
  ];
  // one decision for all of it: a save that fails leaves no part of a property for the next one to double
  await perform(db, "property.create", {
    account: { institution: PROPERTY_INSTITUTION, name, type: "property", currency: "INR", country: "IN" },
    instrument: { kind: "real_estate", name, symbol: null, isin: null, exchange: null, currency: "INR", assetClass: "real_estate", subClass: null, geography: "india", liquidity: "illiquid", identifiers: {}, priceSource: "manual", manualValued: false, notes: null },
    share: {
      tradeDate: f.cameOn || today(),
      quantity: share,
      amount: cost,
      // written to the database: stays as it is, in English
      narration: `${f.how === "inherited" ? "Inherited" : "Bought"}: ${share.times(100).toDecimalPlaces(4).toFixed()}% of ${name}`,
      raw: { property: f.how, ...(f.originalDate ? { acquiredDate: f.originalDate } : {}) },
    },
    estimates,
  });
}

/** The holding row a property's share was entered with. */
export async function propertyShareRow(db: Db, accountId: string): Promise<Transaction | null> {
  const rows = (await repo.listTransactions(db, { accountId, type: "DEPOSIT" }, { limit: 50, offset: 0 })).rows;
  return rows.filter((t) => t.instrumentId !== null && t.quantity !== null).sort((a, b) => (a.tradeDate < b.tradeDate ? -1 : a.tradeDate > b.tradeDate ? 1 : 0))[0] ?? null;
}

/** The property held in an account and the user's share of it now: what came in kind less what went. */
export function propertyHolding(rows: readonly Transaction[], accountId: string): { instrumentId: string; share: Dec } | null {
  const mine = rows.filter((t) => t.accountId === accountId && t.instrumentId !== null && t.quantity !== null && (t.type === "DEPOSIT" || t.type === "WITHDRAWAL"));
  if (mine.length === 0) return null;
  const share = mine.reduce((s, t) => (t.type === "DEPOSIT" ? s.plus(t.quantity!.abs()) : s.minus(t.quantity!.abs())), ZERO);
  return { instrumentId: mine[0]!.instrumentId!, share };
}

export interface ShareChange {
  sharePct: string;
  /** "changed": the share changed on `date` (a part bought, sold or given); the past keeps the old share.
   * "correct": the share entered was wrong; it was always this. */
  how: "changed" | "correct";
  date: string;
  /** What was paid for a larger share or received for a smaller one; empty for a gift or an inheritance. */
  amount: string;
}

type Estimate = { date: string; price: Dec; currency: string };

/** A share change checked and worked out, not yet written: a correction of the first row, or a dated arrival or departure. */
export type SharePlan =
  | { how: "correct"; id: string; quantity: Dec; amount: Dec }
  | { how: "changed"; instrumentId: string; diff: Dec; date: string; amount: Dec; pct: string };

/** Every check of a share change, before anything is written: null when the share stays as it is. */
export async function planShareChange(db: Db, accountId: string, c: ShareChange): Promise<SharePlan | null> {
  const share = shareUnits(c.sharePct);
  if (!share.gt(0) || share.gt(1)) throw new Error(t("accounts.property.errors.share"));
  const held = propertyHolding(await repo.allTransactions(db), accountId);
  const first = await propertyShareRow(db, accountId);
  if (!held || !first) throw new Error(t("accounts.property.errors.noProperty"));
  const diff = share.minus(held.share);
  if (diff.isZero()) return null;
  if (c.how === "correct") {
    const q = first.quantity!.plus(diff);
    if (!q.gt(0)) throw new Error(t("accounts.property.errors.correctionToNothing"));
    // the cost moves with the share it is for
    const cost = first.quantity!.isZero() ? first.amount : first.amount.times(q).div(first.quantity!).toDecimalPlaces(2);
    return { how: "correct", id: first.id, quantity: q, amount: cost };
  }
  if (!c.date) throw new Error(t("accounts.property.errors.changeDateMissing"));
  if (c.date > today()) throw new Error(t("accounts.property.errors.changeDateFuture"));
  if (c.date < first.tradeDate) throw new Error(t("accounts.property.errors.changeBeforeFirst", { date: first.tradeDate }));
  const amount = figure(t("accounts.property.paidOrReceived"), c.amount) ?? ZERO;
  return { how: "changed", instrumentId: held.instrumentId, diff, date: c.date, amount, pct: share.times(100).toDecimalPlaces(4).toFixed() };
}

/** `estimate`: a new value typed on the same form, saved in one step with the share or not at all. */
async function applyShareChange(db: Db, accountId: string, p: SharePlan, estimate?: Estimate): Promise<void> {
  if (p.how === "correct") {
    await perform(db, "txn.update", { id: p.id, patch: { quantity: p.quantity, amount: p.amount }, estimate });
    return;
  }
  await perform(db, "txn.create", {
    estimate,
    accountId,
    instrumentId: p.instrumentId,
    type: p.diff.gt(0) ? "DEPOSIT" : "WITHDRAWAL",
    tradeDate: p.date,
    quantity: p.diff.abs(),
    price: null,
    amount: p.amount,
    fees: ZERO,
    taxes: ZERO,
    currency: "INR",
    // written to the database: stays as it is, in English
    narration: `Share changed to ${p.pct}%`,
    notes: null,
    raw: { property: "share_change" },
  });
}

/** A new share, as decisions: a dated in-kind arrival or departure of the difference, or a correction of the first row. */
export async function changePropertyShare(db: Db, accountId: string, c: ShareChange): Promise<void> {
  const plan = await planShareChange(db, accountId, c);
  if (plan) await applyShareChange(db, accountId, plan);
}

export function NewPropertyForm({ dialog }: { dialog: SavingWork }) {
  const [f, setF] = useState<NewProperty>({ name: "", sharePct: "", value: "", valueDate: today(), how: "bought", cameOn: "", originalDate: "", originalPrice: "", valueThen: "" });
  const set = <K extends keyof NewProperty>(k: K, v: NewProperty[K]) => setF((x) => ({ ...x, [k]: v }));
  const save = useDbMutation((db, input: NewProperty) => addProperty(db, input));
  return (
    <form
      className="flex flex-col gap-3 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        dialog.save(() => save.mutateAsync(f));
      }}
    >
      <p className="text-neutral-600 dark:text-neutral-400">{t("accounts.property.intro")}</p>
      <Field label={t("accounts.property.name")}>
        <Input maxLength={NAME_MAX} required value={f.name} onChange={(e) => set("name", e.target.value)} placeholder={t("accounts.property.namePlaceholder")} />
      </Field>
      <Field label={t("accounts.property.share")} hint={t("accounts.property.shareHint")}>
        <Input required inputMode="decimal" value={f.sharePct} onChange={(e) => set("sharePct", e.target.value)} placeholder={t("accounts.property.sharePlaceholder")} />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label={t("accounts.property.valueLabel")} hint={t("accounts.property.valueHint")}>
          <Input inputMode="decimal" value={f.value} onChange={(e) => set("value", e.target.value)} placeholder={t("accounts.property.zeroPlaceholder")} />
        </Field>
        <Field label={t("accounts.property.valuedOn")}>
          <Input type="date" value={f.valueDate} onChange={(e) => set("valueDate", e.target.value)} />
        </Field>
      </div>
      <details className="rounded border border-neutral-200 p-2 dark:border-neutral-800">
        <summary className="cursor-pointer text-neutral-600 dark:text-neutral-400">{t("accounts.property.history")}</summary>
        <div className="mt-2 grid grid-cols-2 gap-3">
          <Field label={t("accounts.property.how")}>
            <Select value={f.how} onChange={(e) => set("how", e.target.value as NewProperty["how"])}>
              <option value="inherited">{t("accounts.property.inherited")}</option>
              <option value="bought">{t("accounts.property.bought")}</option>
            </Select>
          </Field>
          <Field label={t("accounts.property.cameOn")}>
            <Input type="date" value={f.cameOn} onChange={(e) => set("cameOn", e.target.value)} />
          </Field>
          <Field label={t("accounts.property.valueThenLabel")} hint={t("accounts.property.valueThenHint")}>
            <Input inputMode="decimal" value={f.valueThen} onChange={(e) => set("valueThen", e.target.value)} placeholder={t("accounts.property.zeroPlaceholder")} disabled={!f.cameOn} />
          </Field>
          <div />
          <Field label={f.how === "inherited" ? t("accounts.property.originallyBoughtOn") : t("accounts.property.boughtOn")} hint={f.how === "inherited" ? t("accounts.property.byPreviousOwner") : undefined}>
            <Input type="date" value={f.originalDate} onChange={(e) => set("originalDate", e.target.value)} />
          </Field>
          <Field label={t("accounts.property.boughtForLabel")}>
            <Input inputMode="decimal" value={f.originalPrice} onChange={(e) => set("originalPrice", e.target.value)} placeholder={t("accounts.property.zeroPlaceholder")} />
          </Field>
        </div>
      </details>
      <ErrorText error={dialog.error} />
      <div className="flex justify-end gap-2">
        <Button type="button" onClick={dialog.close} disabled={dialog.busy}>
          {t("terms.actions.cancel")}
        </Button>
        <Button type="submit" variant="primary" disabled={dialog.busy || !f.name || !f.sharePct}>
          {t("terms.actions.add")}
        </Button>
      </div>
    </form>
  );
}

/** "Update property": a new estimate and a new share, each checked in full before either is written, so a refused share saves no
 * estimate. `was` is the share as the form showed it (a percentage); a share left as shown or empty is no change. */
export async function updateProperty(db: Db, accountId: string, instrumentId: string, was: string, input: { value: string; valueDate: string; change: ShareChange }): Promise<void> {
  const v = figure(t("accounts.property.newValue"), input.value);
  if (v !== null && !v.gt(0)) throw new Error(t("accounts.property.errors.aboveZero", { field: t("accounts.property.newValue") }));
  if (v !== null && input.valueDate > today()) throw new Error(t("accounts.property.errors.valueDateFuture"));
  const moves = input.change.sharePct.trim() !== "" && input.change.sharePct.trim() !== was;
  const plan = moves ? await planShareChange(db, accountId, input.change) : null;
  const estimate = v !== null ? { date: input.valueDate, price: v, currency: "INR" } : undefined;
  if (plan) await applyShareChange(db, accountId, plan, estimate);
  else if (estimate) await perform(db, "price.manual.add", { instrumentId, ...estimate });
}

/** A new estimate of a property's value, or a new share: each a decision. Shown for an account that has a property. */
export function PropertyUpdateForm({ account, rows, dialog }: { account: Account; rows: readonly Transaction[]; dialog: SavingWork }) {
  const { instrumentId, share } = propertyHolding(rows, account.id)!;
  const [value, setValue] = useState("");
  const [valueDate, setValueDate] = useState(today());
  const was = share.times(100).toDecimalPlaces(4).toFixed();
  const [change, setChange] = useState<ShareChange>({ sharePct: was, how: "changed", date: today(), amount: "" });
  const setC = <K extends keyof ShareChange>(k: K, v: ShareChange[K]) => setChange((x) => ({ ...x, [k]: v }));
  const shareMoved = change.sharePct.trim() !== "" && change.sharePct.trim() !== was;
  const save = useDbMutation((db, input: { value: string; valueDate: string; change: ShareChange }) => updateProperty(db, account.id, instrumentId, was, input));
  return (
    <form
      className="flex flex-col gap-3 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        dialog.save(() => save.mutateAsync({ value, valueDate, change }));
      }}
    >
      <div className="grid grid-cols-2 gap-3">
        <Field label={t("accounts.property.newValueLabel")}>
          <Input inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} placeholder={t("accounts.property.newValuePlaceholder")} />
        </Field>
        <Field label={t("accounts.property.valuedOn")}>
          <Input type="date" value={valueDate} onChange={(e) => setValueDate(e.target.value)} />
        </Field>
      </div>
      <ManualPriceList instrumentId={instrumentId} what={t("accounts.property.valueWord")} />
      <Field label={t("accounts.property.share")}>
        <Input inputMode="decimal" value={change.sharePct} onChange={(e) => setC("sharePct", e.target.value)} />
      </Field>
      {shareMoved && (
        <div className="flex flex-col gap-3 rounded border border-neutral-200 p-2 dark:border-neutral-800">
          <Field label={t("accounts.property.whatHappened")}>
            <Select value={change.how} onChange={(e) => setC("how", e.target.value as ShareChange["how"])}>
              <option value="changed">{t("accounts.property.shareChanged")}</option>
              <option value="correct">{t("accounts.property.shareCorrected")}</option>
            </Select>
          </Field>
          {change.how === "changed" && (
            <div className="grid grid-cols-2 gap-3">
              <Field label={t("accounts.property.changedOn")}>
                <Input type="date" value={change.date} onChange={(e) => setC("date", e.target.value)} />
              </Field>
              <Field label={t("accounts.property.paidOrReceivedLabel")} hint={t("accounts.property.paidOrReceivedHint")}>
                <Input inputMode="decimal" value={change.amount} onChange={(e) => setC("amount", e.target.value)} placeholder={t("accounts.property.zeroPlaceholder")} />
              </Field>
            </div>
          )}
        </div>
      )}
      <ErrorText error={dialog.error} />
      <div className="flex justify-end gap-2">
        <Button type="button" onClick={dialog.close} disabled={dialog.busy}>
          {t("terms.actions.cancel")}
        </Button>
        <Button type="submit" variant="primary" disabled={dialog.busy}>
          {t("terms.actions.save")}
        </Button>
      </div>
    </form>
  );
}
