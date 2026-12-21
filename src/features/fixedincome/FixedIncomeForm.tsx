import { useMemo, useState } from "react";
import type { Account } from "@/core/db/schema";
import { D, type Dec } from "@/core/model/decimal";
import { today } from "@/core/model/dates";
import { moneyText, parseMoneyInput } from "@/core/model/moneyInput";
import {
  COMPOUNDINGS,
  CONVENTIONS,
  COUPON_FREQUENCIES,
  PAYOUTS,
  ROUNDINGS,
  conventionOf,
  depositTerm,
  fitConvention,
  institutionConvention,
  maturityGap,
  maturityValue,
  parseTerms,
  roundingOf,
  serialiseTerms,
  fdValueOn,
  type AssumableKey,
  type Booking,
  type Compounding,
  type Convention,
  type CouponFrequency,
  type FixedIncomeKind,
  type FixedIncomeTerms,
  type MaturityRounding,
  type Payout,
} from "@/core/fixedincome";
import { Button, Checkbox, ErrorText, Field, Input, Select, Textarea } from "@/ui/primitives";
import { fmtMoney } from "@/ui/format";
import type { FixedIncomeHolding } from "./hooks";
import { CONVENTION_LABELS, ROUNDING_LABELS } from "./labels";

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
  autoRenew: boolean;
  /** "" = the institution's default convention / rounding (an assumption). */
  convention: Convention | "";
  rounding: MaturityRounding | "";
  /** The bank's printed maturity amount (deposit advice / summary), what the convention is checked against. */
  maturityAmount: string;
  /** Term an auto-renewing deposit renews by. */
  termMonths: string;
  /** The deposit's number as the bank prints it: an RD's instalment debits carry it, so the scanner links them to this deposit. */
  reference: string;
  /** RD schedule. */
  instalment: string;
  months: string;
  /** Values that are assumptions; editing one makes it the user's. */
  assumed: AssumableKey[];
}

const COMPOUNDING_LABELS: Record<Compounding, string> = { monthly: "Monthly", quarterly: "Quarterly", half_yearly: "Half-yearly", yearly: "Yearly", simple: "Simple interest" };
const PAYOUT_LABELS: Record<Payout, string> = { cumulative: "Cumulative (reinvested)", monthly: "Monthly payout", quarterly: "Quarterly payout", half_yearly: "Half-yearly payout", yearly: "Yearly payout", at_maturity: "At maturity" };
const COUPON_LABELS: Record<CouponFrequency, string> = { monthly: "Monthly", quarterly: "Quarterly", half_yearly: "Half-yearly", yearly: "Yearly", at_maturity: "At maturity" };

function draftFrom(initial: FixedIncomeHolding | undefined, accounts: Account[]): Draft {
  const t = initial?.terms;
  const term = t?.autoRenew ? depositTerm(t) : null;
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
    autoRenew: t?.autoRenew ?? false,
    convention: t?.convention ?? "",
    rounding: t?.rounding ?? "",
    maturityAmount: t?.maturityAmount?.toFixed() ?? "",
    termMonths: term ? String(term.months || "") : "",
    reference: t?.reference ?? "",
    instalment: t?.instalment?.toFixed() ?? "",
    months: t?.months !== undefined ? String(t.months) : "",
    assumed: t?.assumed ?? (term?.assumed ? ["termMonths"] : []),
  };
}

/**
 * Draft → terms, or null while the essentials are incomplete. Goes through parseTerms so the form and the importer
 * agree on validity; what the form does not edit (the deposit number, the unit model, a day-count term) is kept.
 */
function termsFromDraft(f: Draft, initial: FixedIncomeTerms | null): FixedIncomeTerms | null {
  const carried = initial ? serialiseTerms(initial) : {};
  const ids: Record<string, string> = {
    ...Object.fromEntries(["reference", "unit", "termMonths", "termDays"].filter((k) => carried[k] !== undefined).map((k) => [k, carried[k]!])),
    kind: f.kind,
    principal: moneyText(f.principal),
    rate: f.rate.trim(),
    startDate: f.startDate,
    maturityDate: f.maturityDate,
    compounding: f.compounding,
    payout: f.payout,
  };
  if (f.issuer.trim()) ids.issuer = f.issuer.trim();
  if (f.kind !== "bond") {
    if (f.reference.trim()) ids.reference = f.reference.trim();
    else delete ids.reference;
  }
  if (f.platform.trim()) ids.platform = f.platform.trim();
  if (f.kind !== "bond") {
    if (f.autoRenew) {
      ids.autoRenew = "true";
      if (/^\d+$/.test(f.termMonths.trim()) && Number(f.termMonths) > 0 && f.termMonths.trim() !== carried.termMonths) {
        ids.termMonths = f.termMonths.trim();
        delete ids.termDays;
      }
    }
    if (f.convention) ids.convention = f.convention;
    if (f.rounding) ids.rounding = f.rounding;
    if (f.maturityAmount.trim()) ids.maturityAmount = moneyText(f.maturityAmount);
    if (f.assumed.length > 0) ids.assumed = f.assumed.join(",");
  }
  if (f.kind === "rd") {
    ids.instalment = moneyText(f.instalment);
    ids.months = f.months.trim();
    const instalment = parseMoneyInput(f.instalment);
    if (instalment && /^\d+$/.test(ids.months)) ids.principal = instalment.times(Number(ids.months)).toFixed();
    ids.unit = "rupee";
  }
  if (f.kind === "bond") {
    if (f.faceValue.trim()) ids.faceValue = moneyText(f.faceValue);
    if (f.couponRate.trim()) ids.couponRate = f.couponRate.trim();
    ids.couponFrequency = f.couponFrequency;
  }
  try {
    const t = parseTerms(ids, f.kind);
    // a printed maturity amount with no convention chosen picks the one that reproduces it
    return t && !f.convention && t.maturityAmount ? fitConvention(t) : t;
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
  // editing an assumed value makes it the user's own
  const setOwn = <K extends keyof Draft>(k: K, v: Draft[K], key: AssumableKey) => setF((p) => ({ ...p, [k]: v, assumed: p.assumed.filter((x) => x !== key) }));
  const isBond = f.kind === "bond";
  const isRd = f.kind === "rd";
  const editing = initial !== undefined;
  const assumed = (k: AssumableKey) => f.assumed.includes(k);

  const terms = useMemo(() => termsFromDraft(f, initial?.terms ?? null), [f, initial?.terms]);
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
    if (terms.kind === "bond") return { today: null, maturity: maturityValue(terms).times(units), gap: null };
    // the whole deposit (an RD's value needs the instalments actually paid, which the form does not know)
    const today_ = terms.kind === "rd" ? null : fdValueOn(terms, asOf);
    return { today: today_, maturity: maturityValue(terms), gap: maturityGap(terms) };
  }, [terms, units]);
  const defaults = institutionConvention(f.issuer.trim() || undefined);

  function submit() {
    setLocalError(null);
    if (!f.name.trim()) return setLocalError("Give the holding a name");
    if (!editing && !f.accountId) return setLocalError("Pick the account it is held in");
    if (f.rate.trim() !== "" && Number(f.rate) < 0) return setLocalError("Rate cannot be negative");
    if (isBond && !/^\d+$/.test(f.units.trim() || "1")) return setLocalError("Units must be a whole number above zero");
    if (isBond && Number(f.units.trim() || "1") <= 0) return setLocalError("Units must be a whole number above zero");
    if (f.autoRenew && f.termMonths.trim() !== "" && !/^\d+$/.test(f.termMonths.trim())) return setLocalError("The renewal term is a whole number of months");
    if (!terms) return setLocalError(isRd ? "Check instalment, months, rate and dates: maturity must be after the start date" : "Check principal, rate and dates: maturity must be after the start date");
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

  const assumedHint = (k: AssumableKey, what: string) => (assumed(k) ? `${what} is assumed: no bank figure gave it. Edit it from the deposit advice.` : undefined);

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
            <option value="rd">Recurring deposit</option>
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

        {!isBond && (
          <Field label={isRd ? "RD number" : "Deposit number"} hint={isRd ? "As the bank prints it: its instalment debits carry it, so they are linked to this RD in Deposits found" : "Optional: as the bank prints it"}>
            <Input value={f.reference} onChange={(e) => set("reference", e.target.value)} placeholder="optional" />
          </Field>
        )}
        {isRd ? (
          <>
            <Field label="Monthly instalment" hint="INR">
              <Input required inputMode="decimal" value={f.instalment} onChange={(e) => set("instalment", e.target.value)} />
            </Field>
            <Field label="Instalments" hint="Number of months">
              <Input required inputMode="numeric" value={f.months} onChange={(e) => set("months", e.target.value)} />
            </Field>
          </>
        ) : (
          <Field label={isBond ? "Amount invested" : "Principal"} hint="INR">
            <Input required inputMode="decimal" value={f.principal} onChange={(e) => set("principal", e.target.value)} placeholder="100000" />
          </Field>
        )}
        <Field label={isBond ? "Yield % p.a." : "Interest rate % p.a."} hint={assumedHint("rate", "This rate")}>
          <Input required inputMode="decimal" value={f.rate} onChange={(e) => setOwn("rate", e.target.value, "rate")} placeholder="8.25" />
        </Field>
        {!isRd && <div />}
        <Field label={isBond ? "Purchase date" : "Start date"}>
          <Input required type="date" value={f.startDate} onChange={(e) => set("startDate", e.target.value)} />
        </Field>
        <Field label="Maturity date" hint={assumedHint("maturityDate", "This date")}>
          <Input required type="date" value={f.maturityDate} onChange={(e) => setOwn("maturityDate", e.target.value, "maturityDate")} />
        </Field>
        <div className="flex flex-col gap-2">
          {!isBond && (
            <Checkbox label="Renews automatically at maturity (the date rolls to the next term as it passes)" checked={f.autoRenew} onChange={(e) => set("autoRenew", e.target.checked)} />
          )}
          {!isBond && f.autoRenew && (
            <Field label="Renews every (months)" hint={assumed("termMonths") ? "Assumed: the bank's term is not on record. Set it from the deposit advice." : "The term each renewal runs for"}>
              <Input inputMode="numeric" value={f.termMonths} placeholder="12" onChange={(e) => setOwn("termMonths", e.target.value, "termMonths")} />
            </Field>
          )}
        </div>

        {!isBond && (
          <>
            {!isRd && (
              <Field label="Payout">
                <Select value={f.payout} onChange={(e) => set("payout", e.target.value as Payout)}>
                  {PAYOUTS.map((p) => (
                    <option key={p} value={p}>
                      {PAYOUT_LABELS[p]}
                    </option>
                  ))}
                </Select>
              </Field>
            )}
            {!isRd && (
              <Field label="Compounding" hint="Used for cumulative deposits">
                <Select value={f.compounding} onChange={(e) => set("compounding", e.target.value as Compounding)}>
                  {COMPOUNDINGS.map((c) => (
                    <option key={c} value={c}>
                      {COMPOUNDING_LABELS[c]}
                    </option>
                  ))}
                </Select>
              </Field>
            )}
            <Field label="Maturity amount (bank's figure)" hint="From the deposit advice or summary; the way interest is worked out is checked against it">
              <Input inputMode="decimal" value={f.maturityAmount} onChange={(e) => set("maturityAmount", e.target.value)} placeholder="optional" />
            </Field>
            <Field label="How the bank works out interest" hint={f.convention ? undefined : `Assumed: ${defaults.known ? `${f.issuer.trim()}'s usual` : "no bank figure"}${terms?.convention ? ", matched to the maturity amount" : ""}`}>
              <Select value={f.convention} onChange={(e) => set("convention", e.target.value as Convention | "")}>
                <option value="">Default · {CONVENTION_LABELS[terms ? conventionOf(terms) : defaults.convention]}</option>
                {CONVENTIONS.map((c) => (
                  <option key={c} value={c}>
                    {CONVENTION_LABELS[c]}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label="Maturity amount rounding">
              <Select value={f.rounding} onChange={(e) => set("rounding", e.target.value as MaturityRounding | "")}>
                <option value="">Default · {ROUNDING_LABELS[terms ? roundingOf(terms) : defaults.rounding]}</option>
                {ROUNDINGS.map((r) => (
                  <option key={r} value={r}>
                    {ROUNDING_LABELS[r]}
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
        <Field label="How it was paid for" hint="From another account: the deposit is recorded at what was paid, and nothing is taken from this account's cash (that account's statement already shows the money leaving). From this account's cash: for a platform that holds a wallet, the cost is taken from it.">
          <Select value={f.booking} onChange={(e) => set("booking", e.target.value as Booking)}>
            <option value="opening_balance">From another account</option>
            <option value="buy">From this account's cash</option>
          </Select>
        </Field>
      )}

      <div className="rounded-md bg-neutral-50 px-3 py-2 text-xs text-neutral-600 dark:bg-neutral-800/60 dark:text-neutral-300">
        {preview ? (
          <>
            {preview.today && (
              <span>
                By these terms: worth today <span className="num font-medium">{fmtMoney(preview.today)}</span> ·{" "}
              </span>
            )}
            <span>
              At maturity <span className="num font-medium">{fmtMoney(preview.maturity)}</span>
              {isBond && " (face value; coupons are paid out)"}
            </span>
            {preview.gap && !preview.gap.isZero() && (
              <div className="mt-1 text-amber-700 dark:text-amber-400">
                The bank's figure is {fmtMoney(preview.maturity.minus(preview.gap))}: these terms are {fmtMoney(preview.gap.abs())} {preview.gap.gt(0) ? "over" : "under"} it. Check the rate, the dates and how the bank works out interest.
              </div>
            )}
            {preview.gap && preview.gap.isZero() && <div className="mt-1 text-green-700 dark:text-green-400">Matches the bank's maturity amount to the rupee.</div>}
          </>
        ) : (
          <span>Enter {isRd ? "instalment, months" : "principal"}, rate, start and maturity to preview the accrual.</span>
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
