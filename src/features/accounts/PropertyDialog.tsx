// A property owned in whole or in part: an account of its own, a holding whose units are the user's share of it, and the
// whole property's value as dated estimates entered now and then. Net worth counts share × the latest estimate. How it came to
// the user and the original purchase are optional: they matter for capital gains and returns, never for net worth.
// Every step is a decision, so it replays after Start over.
import { useState } from "react";
import type { Account, Transaction } from "@/core/db/schema";
import type { Db } from "@/core/db/drizzle";
import { perform } from "@/core/decisions";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import { today } from "@/core/model/dates";
import { parseMoneyInput } from "@/core/model/moneyInput";
import * as repo from "@/core/repo";
import { useDbMutation } from "@/app/queries";
import { Button, ErrorText, Field, Input, Select } from "@/ui/primitives";
import { ManualPriceList } from "@/features/market/ManualPriceDialog";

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
  if (d === null || d.isNegative()) throw new Error(`${label}: write it as a number, with digits, commas and a decimal point (a ₹ or Rs. in front is fine), not in words`);
  return d;
}

/** A percentage as typed: digits and one decimal point, a % after it allowed. Empty → null. */
function percent(label: string, typed: string): Dec | null {
  const s = typed.trim().replace(/[\s%]/g, "");
  if (!s) return null;
  if (!/^\d+(\.\d+)?$/.test(s)) throw new Error(`${label}: write it as a plain number, such as 12.5`);
  return D(s);
}

/** The share as units of the holding: a half is 0.5. */
const shareUnits = (pct: string) => {
  const p = percent("Your share (%)", pct);
  if (p === null) throw new Error("Your share is a percentage above 0 and at most 100");
  return p.div(100).toDecimalPlaces(8);
};

export async function addProperty(db: Db, f: NewProperty): Promise<void> {
  const share = shareUnits(f.sharePct);
  if (!share.gt(0) || share.gt(1)) throw new Error("Your share is a percentage above 0 and at most 100");
  const name = f.name.trim();
  if (!name) throw new Error("Give the property a name");
  // every figure is read before the first write, so a figure the form cannot read leaves nothing half-created
  const value = figure("Whole property's value", f.value);
  const valueThen = figure("Worth then", f.valueThen);
  const originalPrice = figure("Bought for", f.originalPrice);
  if (value !== null && !value.gt(0)) throw new Error("Whole property's value: give a figure above zero, or leave it empty");
  if (valueThen !== null && !valueThen.gt(0)) throw new Error("Worth then: give a figure above zero, or leave it empty");
  if (value !== null && f.valueDate && f.valueDate > today()) throw new Error("The value's date is in the future");
  // the share is held from this date: a date to come would leave it out of net worth until then
  if (f.cameOn && f.cameOn > today()) throw new Error("The date it came to you is in the future");
  const account = await perform(db, "account.create", { institution: PROPERTY_INSTITUTION, name, type: "property", currency: "INR", country: "IN" });
  const instrument = await perform(db, "instrument.create", { kind: "real_estate", name, symbol: null, isin: null, exchange: null, currency: "INR", assetClass: "real_estate", subClass: null, geography: "india", liquidity: "illiquid", identifiers: {}, priceSource: "manual", manualValued: false, notes: null });
  // the share received: in kind, at the share of the original price when it is known (the previous owner's cost, as tax treats
  // an inheritance), held from the original purchase for the holding period
  const cost = originalPrice !== null ? originalPrice.times(share).toDecimalPlaces(2) : ZERO;
  await perform(db, "txn.create", {
    accountId: account.id,
    instrumentId: instrument.id,
    type: "DEPOSIT",
    tradeDate: f.cameOn || today(),
    quantity: share,
    price: null,
    amount: cost,
    fees: ZERO,
    taxes: ZERO,
    currency: "INR",
    narration: `${f.how === "inherited" ? "Inherited" : "Bought"}: ${share.times(100).toDecimalPlaces(4).toFixed()}% of ${name}`,
    notes: null,
    raw: { property: f.how, ...(f.originalDate ? { acquiredDate: f.originalDate } : {}) },
  });
  if (value !== null && f.valueDate) await perform(db, "price.manual.add", { instrumentId: instrument.id, date: f.valueDate, price: value.toFixed(), currency: "INR" });
  // without it, the years before the first estimate are counted at that estimate
  if (valueThen !== null && f.cameOn && f.cameOn !== f.valueDate) await perform(db, "price.manual.add", { instrumentId: instrument.id, date: f.cameOn, price: valueThen.toFixed(), currency: "INR" });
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

/** A share change checked and worked out, not yet written: a correction of the first row, or a dated arrival or departure. */
export type SharePlan =
  | { how: "correct"; id: string; quantity: Dec; amount: Dec }
  | { how: "changed"; instrumentId: string; diff: Dec; date: string; amount: Dec; pct: string };

/** Every check of a share change, before anything is written: null when the share stays as it is. */
export async function planShareChange(db: Db, accountId: string, c: ShareChange): Promise<SharePlan | null> {
  const share = shareUnits(c.sharePct);
  if (!share.gt(0) || share.gt(1)) throw new Error("Your share is a percentage above 0 and at most 100");
  const held = propertyHolding(await repo.allTransactions(db), accountId);
  const first = await propertyShareRow(db, accountId);
  if (!held || !first) throw new Error("This account holds no property");
  const diff = share.minus(held.share);
  if (diff.isZero()) return null;
  if (c.how === "correct") {
    const q = first.quantity!.plus(diff);
    if (!q.gt(0)) throw new Error("A correction cannot take the first share to nothing: record the change with its date instead");
    // the cost moves with the share it is for
    const cost = first.quantity!.isZero() ? first.amount : first.amount.times(q).div(first.quantity!).toDecimalPlaces(2);
    return { how: "correct", id: first.id, quantity: q, amount: cost };
  }
  if (!c.date) throw new Error("Give the date the share changed");
  if (c.date > today()) throw new Error("The date the share changed is in the future");
  if (c.date < first.tradeDate) throw new Error(`The share came to you on ${first.tradeDate}: a change is after that`);
  const amount = figure("Paid or received", c.amount) ?? ZERO;
  return { how: "changed", instrumentId: held.instrumentId, diff, date: c.date, amount, pct: share.times(100).toDecimalPlaces(4).toFixed() };
}

async function applyShareChange(db: Db, accountId: string, p: SharePlan): Promise<void> {
  if (p.how === "correct") {
    await perform(db, "txn.update", { id: p.id, patch: { quantity: p.quantity, amount: p.amount } });
    return;
  }
  await perform(db, "txn.create", {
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

export function NewPropertyForm({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const [f, setF] = useState<NewProperty>({ name: "", sharePct: "", value: "", valueDate: today(), how: "bought", cameOn: "", originalDate: "", originalPrice: "", valueThen: "" });
  const set = <K extends keyof NewProperty>(k: K, v: NewProperty[K]) => setF((x) => ({ ...x, [k]: v }));
  const save = useDbMutation((db, input: NewProperty) => addProperty(db, input));
  return (
    <form
      className="flex flex-col gap-3 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate(f, { onSuccess: onDone });
      }}
    >
      <p className="text-neutral-600 dark:text-neutral-400">Net worth counts your share of the property's value. The history below is optional: it matters for capital gains and returns, not for net worth.</p>
      <Field label="Name">
        <Input required value={f.name} onChange={(e) => set("name", e.target.value)} placeholder="My flat" />
      </Field>
      <Field label="Your share (%)" hint="100 if it is all yours; change it any time">
        <Input required inputMode="decimal" value={f.sharePct} onChange={(e) => set("sharePct", e.target.value)} placeholder="50" />
      </Field>
      <div className="grid grid-cols-2 gap-3">
        <Field label="Whole property's value (₹)" hint="An estimate: local rate per sq ft × area, or a valuation">
          <Input inputMode="decimal" value={f.value} onChange={(e) => set("value", e.target.value)} placeholder="0" />
        </Field>
        <Field label="As of">
          <Input type="date" value={f.valueDate} onChange={(e) => set("valueDate", e.target.value)} />
        </Field>
      </div>
      <details className="rounded border border-neutral-200 p-2 dark:border-neutral-800">
        <summary className="cursor-pointer text-neutral-600 dark:text-neutral-400">History (optional)</summary>
        <div className="mt-2 grid grid-cols-2 gap-3">
          <Field label="How it came to you">
            <Select value={f.how} onChange={(e) => set("how", e.target.value as NewProperty["how"])}>
              <option value="inherited">Inherited</option>
              <option value="bought">Bought</option>
            </Select>
          </Field>
          <Field label="When">
            <Input type="date" value={f.cameOn} onChange={(e) => set("cameOn", e.target.value)} />
          </Field>
          <Field label="Worth then (₹, whole property)" hint="A rough figure is fine. Without it, past years count it at today's value">
            <Input inputMode="decimal" value={f.valueThen} onChange={(e) => set("valueThen", e.target.value)} placeholder="0" disabled={!f.cameOn} />
          </Field>
          <div />
          <Field label={f.how === "inherited" ? "Originally bought on" : "Bought on"} hint={f.how === "inherited" ? "By the previous owner" : undefined}>
            <Input type="date" value={f.originalDate} onChange={(e) => set("originalDate", e.target.value)} />
          </Field>
          <Field label="For (₹, whole property)">
            <Input inputMode="decimal" value={f.originalPrice} onChange={(e) => set("originalPrice", e.target.value)} placeholder="0" />
          </Field>
        </div>
      </details>
      {save.error ? <ErrorText error={save.error} /> : null}
      <div className="flex justify-end gap-2">
        <Button type="button" onClick={onCancel} disabled={save.isPending}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" disabled={save.isPending || !f.name || !f.sharePct}>
          Add property
        </Button>
      </div>
    </form>
  );
}

/** "Update property": a new estimate and a new share, each checked in full before either is written, so a refused share saves no
 * estimate. `was` is the share as the form showed it (a percentage); a share left as shown or empty is no change. */
export async function updateProperty(db: Db, accountId: string, instrumentId: string, was: string, input: { value: string; valueDate: string; change: ShareChange }): Promise<void> {
  const v = figure("New estimate", input.value);
  if (v !== null && !v.gt(0)) throw new Error("New estimate: give a figure above zero, or leave it empty");
  if (v !== null && input.valueDate > today()) throw new Error("The estimate's date is in the future");
  const moves = input.change.sharePct.trim() !== "" && input.change.sharePct.trim() !== was;
  const plan = moves ? await planShareChange(db, accountId, input.change) : null;
  if (v !== null) await perform(db, "price.manual.add", { instrumentId, date: input.valueDate, price: v.toFixed(), currency: "INR" });
  if (plan) await applyShareChange(db, accountId, plan);
}

/** A new estimate of a property's value, or a new share: each a decision. */
export function PropertyUpdateForm({ account, instrumentId, currentShare, onDone, onCancel }: { account: Account; instrumentId: string; currentShare: string | null; onDone: () => void; onCancel: () => void }) {
  const [value, setValue] = useState("");
  const [valueDate, setValueDate] = useState(today());
  const was = currentShare ? D(currentShare).times(100).toDecimalPlaces(4).toFixed() : "";
  const [change, setChange] = useState<ShareChange>({ sharePct: was, how: "changed", date: today(), amount: "" });
  const setC = <K extends keyof ShareChange>(k: K, v: ShareChange[K]) => setChange((x) => ({ ...x, [k]: v }));
  const shareMoved = change.sharePct.trim() !== "" && change.sharePct.trim() !== was;
  const save = useDbMutation((db, input: { value: string; valueDate: string; change: ShareChange }) => updateProperty(db, account.id, instrumentId, was, input));
  return (
    <form
      className="flex flex-col gap-3 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate({ value, valueDate, change }, { onSuccess: onDone });
      }}
    >
      <div className="grid grid-cols-2 gap-3">
        <Field label="New estimate of the whole property (₹)">
          <Input inputMode="decimal" value={value} onChange={(e) => setValue(e.target.value)} placeholder="leave empty to keep the last" />
        </Field>
        <Field label="As of">
          <Input type="date" value={valueDate} onChange={(e) => setValueDate(e.target.value)} />
        </Field>
      </div>
      <ManualPriceList instrumentId={instrumentId} what="estimate" />
      <Field label="Your share (%)">
        <Input inputMode="decimal" value={change.sharePct} onChange={(e) => setC("sharePct", e.target.value)} />
      </Field>
      {shareMoved && (
        <div className="flex flex-col gap-3 rounded border border-neutral-200 p-2 dark:border-neutral-800">
          <Field label="What happened">
            <Select value={change.how} onChange={(e) => setC("how", e.target.value as ShareChange["how"])}>
              <option value="changed">My share changed on a date (a part bought, sold or given)</option>
              <option value="correct">I entered it wrong: it was always this</option>
            </Select>
          </Field>
          {change.how === "changed" && (
            <div className="grid grid-cols-2 gap-3">
              <Field label="On">
                <Input type="date" value={change.date} onChange={(e) => setC("date", e.target.value)} />
              </Field>
              <Field label="Paid or received (₹)" hint="Empty for a gift or an inheritance">
                <Input inputMode="decimal" value={change.amount} onChange={(e) => setC("amount", e.target.value)} placeholder="0" />
              </Field>
            </div>
          )}
        </div>
      )}
      {save.error ? <ErrorText error={save.error} /> : null}
      <div className="flex justify-end gap-2">
        <Button type="button" onClick={onCancel} disabled={save.isPending}>
          Cancel
        </Button>
        <Button type="submit" variant="primary" disabled={save.isPending}>
          Save
        </Button>
      </div>
    </form>
  );
}
