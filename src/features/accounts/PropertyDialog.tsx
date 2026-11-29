// A property owned in whole or in part: an account of its own, a holding whose units are the user's share of it, and the
// whole property's value as dated estimates entered now and then. Net worth counts share × the latest estimate. How it came to
// the user and the original purchase are optional: they matter for capital gains and returns, never for net worth.
// Every step is a decision, so it replays after Start over.
import { useState } from "react";
import type { Account, Transaction } from "@/core/db/schema";
import type { Db } from "@/core/db/drizzle";
import { perform } from "@/core/decisions";
import { D, ZERO } from "@/core/model/decimal";
import { today } from "@/core/model/dates";
import * as repo from "@/core/repo";
import { useDbMutation } from "@/app/queries";
import { Button, ErrorText, Field, Input, Select } from "@/ui/primitives";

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
}

/** The share as units of the holding: a half is 0.5. */
const shareUnits = (pct: string) => D(pct.replace(/[%\s,]/g, "")).div(100).toDecimalPlaces(8);

export async function addProperty(db: Db, f: NewProperty): Promise<void> {
  const share = shareUnits(f.sharePct);
  if (!share.gt(0) || share.gt(1)) throw new Error("Your share is a percentage above 0 and at most 100");
  const name = f.name.trim();
  if (!name) throw new Error("Give the property a name");
  const account = await perform(db, "account.create", { institution: PROPERTY_INSTITUTION, name, type: "property", currency: "INR", country: "IN" });
  const instrument = await perform(db, "instrument.create", { kind: "real_estate", name, symbol: null, isin: null, exchange: null, currency: "INR", assetClass: "real_estate", subClass: null, geography: "india", liquidity: "illiquid", identifiers: {}, priceSource: "manual", manualValued: false, notes: null });
  // the share received: in kind, at the share of the original price when it is known (the previous owner's cost, as tax treats
  // an inheritance), held from the original purchase for the holding period
  const cost = f.originalPrice.trim() ? D(f.originalPrice.replace(/,/g, "")).times(share).toDecimalPlaces(2) : ZERO;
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
  if (f.value.trim() && f.valueDate) await perform(db, "price.manual.add", { instrumentId: instrument.id, date: f.valueDate, price: f.value.replace(/,/g, ""), currency: "INR" });
}

/** The holding row a property's share was entered with. */
export async function propertyShareRow(db: Db, accountId: string): Promise<Transaction | null> {
  const rows = (await repo.listTransactions(db, { accountId, type: "DEPOSIT" }, { limit: 50, offset: 0 })).rows;
  return rows.find((t) => t.instrumentId !== null && t.quantity !== null) ?? null;
}

export function NewPropertyForm({ onDone, onCancel }: { onDone: () => void; onCancel: () => void }) {
  const [f, setF] = useState<NewProperty>({ name: "", sharePct: "", value: "", valueDate: today(), how: "bought", cameOn: "", originalDate: "", originalPrice: "" });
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

/** A new estimate of a property's value, or a new share (a partition, a gift): each a decision. */
export function PropertyUpdateForm({ account, instrumentId, currentShare, onDone, onCancel }: { account: Account; instrumentId: string; currentShare: string | null; onDone: () => void; onCancel: () => void }) {
  const [value, setValue] = useState("");
  const [valueDate, setValueDate] = useState(today());
  const [sharePct, setSharePct] = useState(currentShare ? D(currentShare).times(100).toDecimalPlaces(4).toFixed() : "");
  const save = useDbMutation(async (db, input: { value: string; valueDate: string; sharePct: string }) => {
    if (input.value.trim()) await perform(db, "price.manual.add", { instrumentId, date: input.valueDate, price: input.value.replace(/,/g, ""), currency: "INR" });
    const row = await propertyShareRow(db, account.id);
    if (row && input.sharePct.trim()) {
      const share = shareUnits(input.sharePct);
      if (!share.gt(0) || share.gt(1)) throw new Error("Your share is a percentage above 0 and at most 100");
      if (!share.eq(row.quantity!)) {
        // the cost moves with the share it is for
        const cost = row.quantity && !row.quantity.isZero() ? row.amount.times(share).div(row.quantity).toDecimalPlaces(2) : row.amount;
        await perform(db, "txn.update", { id: row.id, patch: { quantity: share, amount: cost } });
      }
    }
  });
  return (
    <form
      className="flex flex-col gap-3 text-sm"
      onSubmit={(e) => {
        e.preventDefault();
        save.mutate({ value, valueDate, sharePct }, { onSuccess: onDone });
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
      <Field label="Your share (%)">
        <Input inputMode="decimal" value={sharePct} onChange={(e) => setSharePct(e.target.value)} />
      </Field>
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
