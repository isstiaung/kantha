import { useMemo, useState } from "react";
import type { Account } from "@/core/db/schema";
import { D, type Dec } from "@/core/model/decimal";
import { today } from "@/core/model/dates";
import {
  COMPOUNDINGS,
  COUPON_FREQUENCIES,
  PAYOUTS,
  fdValueOn,
  maturityValue,
  parseTerms,
  type Booking,
  type Compounding,
  type CouponFrequency,
  type FixedIncomeKind,
  type FixedIncomeTerms,
  type Payout,
} from "@/core/fixedincome";
import { Button, ErrorText, Field, Input, Select, Textarea } from "@/ui/primitives";
import { fmtMoney } from "@/ui/format";
import type { FixedIncomeHolding } from "./hooks";

export interface FixedIncomeFormOutput {
  kind: FixedIncomeKind;
  name: string;
  isin: string | null;
  accountId: string;
  units: Dec;
  booking: Booking;
  terms: FixedIncomeTerms;
  notes: string | null;
}

interface Draft {
  kind: FixedIncomeKind;
  name: string;
  issuer: string;
  platform: string;
  accountId: string;
  isin: string;
  principal: string;
  rate: string;
  startDate: string;
  maturityDate: string;
  compounding: Compounding;
  payout: Payout;
  faceValue: string;
  units: string;
  couponRate: string;
  couponFrequency: CouponFrequency;
  booking: Booking;
  notes: string;
}

const COMPOUNDING_LABELS: Record<Compounding, string> = { monthly: "Monthly", quarterly: "Quarterly", half_yearly: "Half-yearly", yearly: "Yearly", simple: "Simple interest" };
const PAYOUT_LABELS: Record<Payout, string> = { cumulative: "Cumulative (reinvested)", monthly: "Monthly payout", quarterly: "Quarterly payout", half_yearly: "Half-yearly payout", yearly: "Yearly payout", at_maturity: "At maturity" };
const COUPON_LABELS: Record<CouponFrequency, string> = { monthly: "Monthly", quarterly: "Quarterly", half_yearly: "Half-yearly", yearly: "Yearly", at_maturity: "At maturity" };

function draftFrom(initial: FixedIncomeHolding | undefined, accounts: Account[]): Draft {
  const t = initial?.terms;
  return {
    kind: t?.kind ?? (initial?.instrument.kind === "bond" || initial?.instrument.kind === "sdi" ? "bond" : "fd"),
    name: initial?.instrument.name ?? "",
    issuer: t?.issuer ?? "",
    platform: t?.platform ?? "",
    accountId: initial?.account?.id ?? accounts[0]?.id ?? "",
    isin: initial?.instrument.isin ?? "",
    principal: t?.principal.toFixed() ?? "",
    rate: t?.rate.toFixed() ?? "",
    startDate: t?.startDate ?? today(),
    maturityDate: t?.maturityDate ?? "",
    compounding: t?.compounding ?? "quarterly",
    payout: t?.payout ?? "cumulative",
    faceValue: t?.faceValue?.toFixed() ?? "",
    units: initial ? initial.quantity.toFixed() : "1",
    couponRate: t?.couponRate?.toFixed() ?? "",
    couponFrequency: t?.couponFrequency ?? "half_yearly",
    booking: "opening_balance",
    notes: initial?.instrument.notes ?? "",
  };
}

/** Draft → terms, or null while the essentials are incomplete. Goes through parseTerms so the form and the importer agree on validity. */
function termsFromDraft(f: Draft): FixedIncomeTerms | null {
  const ids: Record<string, string> = {
    kind: f.kind,
    principal: f.principal.replace(/[,\s]/g, ""),
    rate: f.rate.trim(),
    startDate: f.startDate,
    maturityDate: f.maturityDate,
    compounding: f.compounding,
    payout: f.payout,
  };
  if (f.issuer.trim()) ids.issuer = f.issuer.trim();
  if (f.platform.trim()) ids.platform = f.platform.trim();
  if (f.kind === "bond") {
    if (f.faceValue.trim()) ids.faceValue = f.faceValue.replace(/[,\s]/g, "");
    if (f.couponRate.trim()) ids.couponRate = f.couponRate.trim();
    ids.couponFrequency = f.couponFrequency;
  }
  try {
    return parseTerms(ids, f.kind);
  } catch {
    return null;
  }
}

export function FixedIncomeForm({
  initial,
  accounts,
  onSubmit,
  onCancel,
  pending,
  error,
}: {
  initial?: FixedIncomeHolding;
  accounts: Account[];
  onSubmit: (out: FixedIncomeFormOutput) => void;
  onCancel: () => void;
  pending?: boolean;
  error?: unknown;
}) {
  const [f, setF] = useState<Draft>(() => draftFrom(initial, accounts));
  const [localError, setLocalError] = useState<string | null>(null);
  const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setF((p) => ({ ...p, [k]: v }));
  const isBond = f.kind === "bond";
  const editing = initial !== undefined;

  const terms = useMemo(() => termsFromDraft(f), [f]);
  const units = useMemo(() => {
    try {
      const u = D(f.units || 1);
      return u.gt(0) ? u : D(1);
    } catch {
      return D(1);
    }
  }, [f.units]);
  const preview = useMemo(() => {
    if (!terms) return null;
    const asOf = today();
    if (terms.kind === "fd") return { today: fdValueOn(terms, asOf), maturity: maturityValue(terms) };
    return { today: null, maturity: maturityValue(terms).times(units) };
  }, [terms, units]);

  function submit() {
    setLocalError(null);
    if (!f.name.trim()) return setLocalError("Give the holding a name");
    if (!editing && !f.accountId) return setLocalError("Pick the account it is held in");
    if (f.rate.trim() !== "" && Number(f.rate) < 0) return setLocalError("Rate cannot be negative");
    if (isBond && !/^\d+$/.test(f.units.trim() || "1")) return setLocalError("Units must be a whole number above zero");
    if (isBond && Number(f.units.trim() || "1") <= 0) return setLocalError("Units must be a whole number above zero");
    if (!terms) return setLocalError("Check principal, rate and dates: maturity must be after the start date");
    onSubmit({
      kind: f.kind,
      name: f.name.trim(),
      isin: f.isin.trim() ? f.isin.trim().toUpperCase() : null,
      accountId: f.accountId,
      units: isBond ? units : D(1),
      booking: f.booking,
      terms,
      notes: f.notes.trim() ? f.notes.trim() : null,
    });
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
        <Field label="Kind">
          <Select value={f.kind} disabled={editing} onChange={(e) => set("kind", e.target.value as FixedIncomeKind)}>
            <option value="fd">Fixed deposit</option>
            <option value="bond">Bond / NCD / SDI</option>
          </Select>
        </Field>
        <Field label="Name" className="col-span-2">
          <Input required value={f.name} onChange={(e) => set("name", e.target.value)} placeholder={isBond ? "Sample NBFC 9.5% NCD 2027" : "Sample Bank FD 24M"} />
        </Field>
        <Field label="Issuer" hint="Bank or borrower">
          <Input value={f.issuer} onChange={(e) => set("issuer", e.target.value)} />
        </Field>
        <Field label="Platform" hint="Stable Money, Wint Wealth, branch">
          <Input value={f.platform} onChange={(e) => set("platform", e.target.value)} />
        </Field>
        <Field label="Account">
          <Select value={f.accountId} disabled={editing} onChange={(e) => set("accountId", e.target.value)}>
            <option value="">{accounts.length === 0 ? "No FD/bond/bank accounts yet" : "Pick an account"}</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.institution} · {a.name}
              </option>
            ))}
          </Select>
        </Field>

        <Field label={isBond ? "Amount invested" : "Principal"} hint="INR">
          <Input required inputMode="decimal" value={f.principal} onChange={(e) => set("principal", e.target.value)} placeholder="100000" />
        </Field>
        <Field label={isBond ? "Yield % p.a." : "Interest rate % p.a."}>
          <Input required inputMode="decimal" value={f.rate} onChange={(e) => set("rate", e.target.value)} placeholder="8.25" />
        </Field>
        <div />
        <Field label={isBond ? "Purchase date" : "Start date"}>
          <Input required type="date" value={f.startDate} onChange={(e) => set("startDate", e.target.value)} />
        </Field>
        <Field label="Maturity date">
          <Input required type="date" value={f.maturityDate} onChange={(e) => set("maturityDate", e.target.value)} />
        </Field>
        <div />

        {!isBond && (
          <>
            <Field label="Payout">
              <Select value={f.payout} onChange={(e) => set("payout", e.target.value as Payout)}>
                {PAYOUTS.map((p) => (
                  <option key={p} value={p}>
                    {PAYOUT_LABELS[p]}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Compounding" hint="Used for cumulative deposits">
              <Select value={f.compounding} onChange={(e) => set("compounding", e.target.value as Compounding)}>
                {COMPOUNDINGS.map((c) => (
                  <option key={c} value={c}>
                    {COMPOUNDING_LABELS[c]}
                  </option>
                ))}
              </Select>
            </Field>
          </>
        )}

        {isBond && (
          <>
            <Field label="Units" hint="Number of bonds">
              <Input inputMode="decimal" value={f.units} disabled={editing} onChange={(e) => set("units", e.target.value)} />
            </Field>
            <Field label="Face value per unit" hint="Defaults to amount ÷ units">
              <Input inputMode="decimal" value={f.faceValue} onChange={(e) => set("faceValue", e.target.value)} placeholder="1000" />
            </Field>
            <Field label="ISIN">
              <Input value={f.isin} onChange={(e) => set("isin", e.target.value.toUpperCase())} placeholder="INE000000000" />
            </Field>
            <Field label="Coupon % p.a." hint="On face value; defaults to yield">
              <Input inputMode="decimal" value={f.couponRate} onChange={(e) => set("couponRate", e.target.value)} />
            </Field>
            <Field label="Coupon frequency">
              <Select value={f.couponFrequency} onChange={(e) => set("couponFrequency", e.target.value as CouponFrequency)}>
                {COUPON_FREQUENCIES.map((c) => (
                  <option key={c} value={c}>
                    {COUPON_LABELS[c]}
                  </option>
                ))}
              </Select>
            </Field>
          </>
        )}
      </div>

      {!editing && (
        <Field label="Booking" hint="Opening balance records the position at cost with no cash leg (the bank statement already shows the money leaving). Buy also debits the account's cash, for platforms that hold a wallet.">
          <Select value={f.booking} onChange={(e) => set("booking", e.target.value as Booking)}>
            <option value="opening_balance">Opening balance at cost</option>
            <option value="buy">Buy from account cash</option>
          </Select>
        </Field>
      )}

      <div className="rounded-md bg-neutral-50 px-3 py-2 text-xs text-neutral-600 dark:bg-neutral-800/60 dark:text-neutral-300">
        {preview ? (
          <>
            {preview.today && (
              <span>
                Value today <span className="num font-medium">{fmtMoney(preview.today)}</span> ·{" "}
              </span>
            )}
            <span>
              At maturity <span className="num font-medium">{fmtMoney(preview.maturity)}</span>
              {isBond && " (face value; coupons are paid out)"}
            </span>
          </>
        ) : (
          <span>Enter principal, rate, start and maturity to preview the accrual.</span>
        )}
      </div>

      <Field label="Notes">
        <Textarea value={f.notes} onChange={(e) => set("notes", e.target.value)} />
      </Field>
      <ErrorText error={localError ?? error} />
      <div className="flex justify-end gap-2 pt-1">
        <Button onClick={onCancel}>Cancel</Button>
        <Button variant="primary" type="submit" disabled={pending}>
          {editing ? "Save" : "Add"}
        </Button>
      </div>
    </form>
  );
}
