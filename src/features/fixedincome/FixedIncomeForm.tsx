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
import { Button, Checkbox, ErrorText, Field, Input, Select, Textarea, NAME_MAX } from "@/ui/primitives";
import { fmtMoney } from "@/ui/format";
import { money } from "@/strings/format";
import type { FixedIncomeHolding } from "./hooks";
import { conventionLabel, roundingLabel } from "./labels";
import { t, type StringKey } from "@/strings";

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

const COMPOUNDING_KEY: Record<Compounding, StringKey> = { monthly: "fixedincome.form.monthly", quarterly: "fixedincome.form.quarterly", half_yearly: "fixedincome.form.halfYearly", yearly: "fixedincome.form.yearly", simple: "fixedincome.form.simple" };
const PAYOUT_KEY: Record<Payout, StringKey> = {
  cumulative: "fixedincome.form.paidOutCumulative",
  monthly: "fixedincome.form.paidOutMonthly",
  quarterly: "fixedincome.form.paidOutQuarterly",
  half_yearly: "fixedincome.form.paidOutHalfYearly",
  yearly: "fixedincome.form.paidOutYearly",
  at_maturity: "fixedincome.form.paidOutAtMaturity",
};
const COUPON_KEY: Record<CouponFrequency, StringKey> = { monthly: "fixedincome.form.monthly", quarterly: "fixedincome.form.quarterly", half_yearly: "fixedincome.form.halfYearly", yearly: "fixedincome.form.yearly", at_maturity: "fixedincome.form.atMaturity" };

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
    if (!f.name.trim()) return setLocalError(t("fixedincome.form.errorName"));
    if (!editing && !f.accountId) return setLocalError(t("fixedincome.form.errorAccount"));
    if (f.rate.trim() !== "" && Number(f.rate) < 0) return setLocalError(isBond ? t("fixedincome.form.errorYieldNegative") : t("fixedincome.form.errorRateNegative"));
    if (isBond && !/^\d+$/.test(f.units.trim() || "1")) return setLocalError(t("fixedincome.form.errorUnits"));
    if (isBond && Number(f.units.trim() || "1") <= 0) return setLocalError(t("fixedincome.form.errorUnits"));
    if (f.autoRenew && f.termMonths.trim() !== "" && !/^\d+$/.test(f.termMonths.trim())) return setLocalError(t("fixedincome.form.errorRenewalTerm"));
    if (!terms) return setLocalError(isRd ? t("fixedincome.form.errorTermsRd") : isBond ? t("fixedincome.form.errorTermsBond") : t("fixedincome.form.errorTermsFd"));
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

  const assumedHint = (k: "rate" | "maturityDate") => (assumed(k) ? (k === "rate" ? t("fixedincome.form.rateEstimated") : t("fixedincome.form.maturityEstimated")) : undefined);
  const issuer = f.issuer.trim();
  const fitted = terms?.convention !== undefined;
  const conventionHint = defaults.known ? (fitted ? t("fixedincome.form.conventionUsualFitted", { issuer }) : t("fixedincome.form.conventionUsual", { issuer })) : fitted ? t("fixedincome.form.conventionNoFigureFitted") : t("fixedincome.form.conventionNoFigure");

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        submit();
      }}
    >
      <div className="grid grid-cols-3 gap-3">
        <Field label={t("fixedincome.form.kind")}>
          <Select value={f.kind} disabled={editing} onChange={(e) => set("kind", e.target.value as FixedIncomeKind)}>
            <option value="fd">{t("fixedincome.form.kindFd")}</option>
            <option value="rd">{t("fixedincome.form.kindRd")}</option>
            <option value="bond">{t("fixedincome.form.kindBond")}</option>
          </Select>
        </Field>
        <Field label={t("fixedincome.form.name")} className="col-span-2">
          <Input maxLength={NAME_MAX} required value={f.name} onChange={(e) => set("name", e.target.value)} placeholder={isBond ? t("fixedincome.form.namePlaceholderBond") : t("fixedincome.form.namePlaceholderDeposit")} />
        </Field>
        <Field label={t("fixedincome.form.issuer")} hint={t("fixedincome.form.issuerHint")}>
          <Input maxLength={NAME_MAX} value={f.issuer} onChange={(e) => set("issuer", e.target.value)} />
        </Field>
        <Field label={t("fixedincome.form.platform")} hint={t("fixedincome.form.platformHint")}>
          <Input value={f.platform} onChange={(e) => set("platform", e.target.value)} />
        </Field>
        <Field label={t("terms.account")}>
          <Select value={f.accountId} disabled={editing} onChange={(e) => set("accountId", e.target.value)}>
            <option value="">{accounts.length === 0 ? t("fixedincome.form.noAccounts") : t("fixedincome.form.chooseAccount")}</option>
            {accounts.map((a) => (
              <option key={a.id} value={a.id}>
                {a.institution} · {a.name}
              </option>
            ))}
          </Select>
        </Field>

        {!isBond && (
          <Field label={isRd ? t("fixedincome.form.rdNumber") : t("fixedincome.form.depositNumber")} hint={isRd ? t("fixedincome.form.rdNumberHint") : t("fixedincome.form.depositNumberHint")}>
            <Input value={f.reference} onChange={(e) => set("reference", e.target.value)} placeholder={t("fixedincome.form.optional")} />
          </Field>
        )}
        {isRd ? (
          <>
            <Field label={t("fixedincome.form.instalment")} hint={t("fixedincome.form.inInr")}>
              <Input required inputMode="decimal" value={f.instalment} onChange={(e) => set("instalment", e.target.value)} />
            </Field>
            <Field label={t("fixedincome.form.instalments")} hint={t("fixedincome.form.instalmentsHint")}>
              <Input required inputMode="numeric" value={f.months} onChange={(e) => set("months", e.target.value)} />
            </Field>
          </>
        ) : (
          <Field label={isBond ? t("fixedincome.form.amountInvested") : t("fixedincome.form.principal")} hint={t("fixedincome.form.inInr")}>
            <Input required inputMode="decimal" value={f.principal} onChange={(e) => set("principal", e.target.value)} placeholder={t("fixedincome.form.principalPlaceholder")} />
          </Field>
        )}
        <Field label={isBond ? t("fixedincome.form.yield") : t("fixedincome.form.interestRate")} hint={assumedHint("rate")}>
          <Input required inputMode="decimal" value={f.rate} onChange={(e) => setOwn("rate", e.target.value, "rate")} placeholder={t("fixedincome.form.ratePlaceholder")} />
        </Field>
        {!isRd && <div />}
        <Field label={isBond ? t("fixedincome.form.purchaseDate") : t("fixedincome.form.startDate")}>
          <Input required type="date" value={f.startDate} onChange={(e) => set("startDate", e.target.value)} />
        </Field>
        <Field label={t("fixedincome.form.maturityDate")} hint={assumedHint("maturityDate")}>
          <Input required type="date" value={f.maturityDate} onChange={(e) => setOwn("maturityDate", e.target.value, "maturityDate")} />
        </Field>
        <div className="flex flex-col gap-2">
          {!isBond && (
            <Checkbox label={t("fixedincome.form.autoRenew")} checked={f.autoRenew} onChange={(e) => set("autoRenew", e.target.checked)} />
          )}
          {!isBond && f.autoRenew && (
            <Field label={t("fixedincome.form.renewsEvery")} hint={assumed("termMonths") ? t("fixedincome.form.renewsEveryEstimated") : t("fixedincome.form.renewsEveryHint")}>
              <Input inputMode="numeric" value={f.termMonths} placeholder={t("fixedincome.form.renewsEveryPlaceholder")} onChange={(e) => setOwn("termMonths", e.target.value, "termMonths")} />
            </Field>
          )}
        </div>

        {!isBond && (
          <>
            {!isRd && (
              <Field label={t("fixedincome.form.interestPaidOut")}>
                <Select value={f.payout} onChange={(e) => set("payout", e.target.value as Payout)}>
                  {PAYOUTS.map((p) => (
                    <option key={p} value={p}>
                      {t(PAYOUT_KEY[p])}
                    </option>
                  ))}
                </Select>
              </Field>
            )}
            {!isRd && (
              <Field label={t("fixedincome.form.compounding")} hint={t("fixedincome.form.compoundingHint")}>
                <Select value={f.compounding} onChange={(e) => set("compounding", e.target.value as Compounding)}>
                  {COMPOUNDINGS.map((c) => (
                    <option key={c} value={c}>
                      {t(COMPOUNDING_KEY[c])}
                    </option>
                  ))}
                </Select>
              </Field>
            )}
            <Field label={t("fixedincome.form.maturityAmount")} hint={t("fixedincome.form.maturityAmountHint")}>
              <Input inputMode="decimal" value={f.maturityAmount} onChange={(e) => set("maturityAmount", e.target.value)} placeholder={t("fixedincome.form.optional")} />
            </Field>
            <Field label={t("fixedincome.form.convention")} hint={f.convention ? undefined : conventionHint}>
              <Select value={f.convention} onChange={(e) => set("convention", e.target.value as Convention | "")}>
                <option value="">{t("fixedincome.form.defaultChoice", { choice: conventionLabel(terms ? conventionOf(terms) : defaults.convention) })}</option>
                {CONVENTIONS.map((c) => (
                  <option key={c} value={c}>
                    {conventionLabel(c)}
                  </option>
                ))}
              </Select>
            </Field>
            <Field label={t("fixedincome.form.rounding")}>
              <Select value={f.rounding} onChange={(e) => set("rounding", e.target.value as MaturityRounding | "")}>
                <option value="">{t("fixedincome.form.defaultChoice", { choice: roundingLabel(terms ? roundingOf(terms) : defaults.rounding) })}</option>
                {ROUNDINGS.map((r) => (
                  <option key={r} value={r}>
                    {roundingLabel(r)}
                  </option>
                ))}
              </Select>
            </Field>
          </>
        )}

        {isBond && (
          <>
            <Field label={t("fixedincome.form.units")} hint={t("fixedincome.form.unitsHint")}>
              <Input inputMode="decimal" value={f.units} disabled={editing} onChange={(e) => set("units", e.target.value)} />
            </Field>
            <Field label={t("fixedincome.form.faceValue")} hint={t("fixedincome.form.faceValueHint")}>
              <Input inputMode="decimal" value={f.faceValue} onChange={(e) => set("faceValue", e.target.value)} placeholder={t("fixedincome.form.faceValuePlaceholder")} />
            </Field>
            <Field label={t("fixedincome.form.isin")}>
              <Input value={f.isin} onChange={(e) => set("isin", e.target.value.toUpperCase())} placeholder={t("fixedincome.form.isinPlaceholder")} />
            </Field>
            <Field label={t("fixedincome.form.coupon")} hint={t("fixedincome.form.couponHint")}>
              <Input inputMode="decimal" value={f.couponRate} onChange={(e) => set("couponRate", e.target.value)} />
            </Field>
            <Field label={t("fixedincome.form.couponFrequency")}>
              <Select value={f.couponFrequency} onChange={(e) => set("couponFrequency", e.target.value as CouponFrequency)}>
                {COUPON_FREQUENCIES.map((c) => (
                  <option key={c} value={c}>
                    {t(COUPON_KEY[c])}
                  </option>
                ))}
              </Select>
            </Field>
          </>
        )}
      </div>

      {!editing && (
        <Field label={t("fixedincome.form.paidFor")} hint={t("fixedincome.form.paidForHint")}>
          <Select value={f.booking} onChange={(e) => set("booking", e.target.value as Booking)}>
            <option value="opening_balance">{t("fixedincome.form.paidFromOther")}</option>
            <option value="buy">{t("fixedincome.form.paidFromThis")}</option>
          </Select>
        </Field>
      )}

      <div className="rounded-md bg-neutral-50 px-3 py-2 text-xs text-neutral-600 dark:bg-neutral-800/60 dark:text-neutral-300">
        {preview ? (
          <>
            {preview.today && (
              <span>
                {t("fixedincome.form.previewToday")} <span className="num font-medium">{fmtMoney(preview.today)}</span> ·{" "}
              </span>
            )}
            <span>
              {t("fixedincome.form.previewMaturity")} <span className="num font-medium">{fmtMoney(preview.maturity)}</span>
              {isBond && ` ${t("fixedincome.form.previewBond")}`}
            </span>
            {preview.gap && !preview.gap.isZero() && (
              <div className="mt-1 text-amber-700 dark:text-amber-400">
                {preview.gap.gt(0)
                  ? t("fixedincome.form.previewOver", { bank: money(preview.maturity.minus(preview.gap)), difference: money(preview.gap.abs()) })
                  : t("fixedincome.form.previewUnder", { bank: money(preview.maturity.minus(preview.gap)), difference: money(preview.gap.abs()) })}
              </div>
            )}
            {preview.gap && preview.gap.isZero() && <div className="mt-1 text-green-700 dark:text-green-400">{t("fixedincome.form.previewAgrees")}</div>}
          </>
        ) : (
          <span>{isRd ? t("fixedincome.form.previewEmptyRd") : isBond ? t("fixedincome.form.previewEmptyBond") : t("fixedincome.form.previewEmptyFd")}</span>
        )}
      </div>

      <Field label={t("fixedincome.form.notes")}>
        <Textarea value={f.notes} onChange={(e) => set("notes", e.target.value)} />
      </Field>
      <ErrorText error={localError ?? error} />
      <div className="flex justify-end gap-2 pt-1">
        <Button onClick={onCancel} disabled={pending}>{t("terms.actions.cancel")}</Button>
        <Button variant="primary" type="submit" disabled={pending}>
          {editing ? t("terms.actions.save") : t("terms.actions.add")}
        </Button>
      </div>
    </form>
  );
}
