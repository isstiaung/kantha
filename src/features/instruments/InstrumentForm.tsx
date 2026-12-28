import { useState } from "react";
import type { Instrument } from "@/core/db/schema";
import { ASSET_CLASSES, GEOGRAPHIES, INSTRUMENT_KINDS, LIQUIDITIES, type InstrumentKind } from "@/core/model/enums";
import type { InstrumentInput } from "@/core/repo";
import { Button, Checkbox, ErrorText, Field, Input, Select, Textarea, NAME_MAX } from "@/ui/primitives";
import { ASSET_CLASS_LABELS, GEO_LABELS, KIND_LABELS, LIQUIDITY_LABELS } from "@/ui/labels";
import { CurrencySelect } from "@/features/common/CurrencySelect";
import { parseMoneyInput } from "@/core/model/moneyInput";
import { isIsoDate, today } from "@/core/model/dates";
import { t } from "@/strings";

/** An ESOP grant's fair value per share as typed on its form: saved as the grant's price for that day. */
export interface GrantFairValue {
  date: string;
  price: string;
}

/** Sensible defaults when the user picks a kind. */
const KIND_DEFAULTS: Record<InstrumentKind, Partial<InstrumentInput>> = {
  equity: { assetClass: "equity", geography: "india", currency: "INR", liquidity: "liquid", manualValued: false },
  etf: { assetClass: "equity", geography: "india", currency: "INR", liquidity: "liquid", manualValued: false },
  mf: { assetClass: "equity", geography: "india", currency: "INR", liquidity: "liquid", manualValued: false },
  sgb: { assetClass: "gold", geography: "india", currency: "INR", liquidity: "locked", manualValued: false },
  bond: { assetClass: "debt", geography: "india", currency: "INR", liquidity: "illiquid", manualValued: true },
  sdi: { assetClass: "debt", geography: "india", currency: "INR", liquidity: "illiquid", manualValued: true },
  fd: { assetClass: "debt", geography: "india", currency: "INR", liquidity: "locked", manualValued: true },
  option_grant: { assetClass: "projected", geography: "us", currency: "USD", liquidity: "illiquid", manualValued: false },
  gold_physical: { assetClass: "gold", geography: "india", currency: "INR", liquidity: "illiquid", manualValued: false },
  real_estate: { assetClass: "real_estate", geography: "india", currency: "INR", liquidity: "illiquid", manualValued: false, priceSource: "manual" },
  nps_scheme: { assetClass: "debt", geography: "india", currency: "INR", liquidity: "locked", manualValued: false },
  cash: { assetClass: "cash", geography: "india", currency: "INR", liquidity: "liquid", manualValued: false },
  index: { assetClass: "equity", geography: "india", currency: "INR", liquidity: "liquid", manualValued: false },
};

export function InstrumentForm({
  initial,
  onSubmit,
  onCancel,
  pending,
  error,
}: {
  initial?: Instrument;
  onSubmit: (input: InstrumentInput, fairValue?: GrantFairValue) => void;
  onCancel: () => void;
  pending?: boolean;
  error?: unknown;
}) {
  const [f, setF] = useState<InstrumentInput>({
    kind: initial?.kind ?? "equity",
    name: initial?.name ?? "",
    symbol: initial?.symbol ?? null,
    isin: initial?.isin ?? null,
    exchange: initial?.exchange ?? null,
    currency: initial?.currency ?? "INR",
    assetClass: initial?.assetClass ?? "equity",
    subClass: initial?.subClass ?? null,
    geography: initial?.geography ?? "india",
    liquidity: initial?.liquidity ?? "liquid",
    identifiers: initial?.identifiers ?? {},
    priceSource: initial?.priceSource ?? null,
    manualValued: initial?.manualValued ?? false,
    notes: initial?.notes ?? null,
  });
  const set = <K extends keyof InstrumentInput>(k: K, v: InstrumentInput[K]) => setF((p) => ({ ...p, [k]: v }));
  const ids = f.identifiers ?? {};
  const setId = (k: string, v: string) => {
    const next = { ...ids };
    if (v) next[k] = v;
    else delete next[k];
    set("identifiers", next);
  };
  const nul = (s: string | null | undefined) => (s && s.trim() ? s.trim() : null);
  // an option grant's fair value per share: what its vested options are worth over the strike
  const [fair, setFair] = useState<{ price: string; date: string }>({ price: "", date: today() });
  const fairPrice = fair.price.trim() ? parseMoneyInput(fair.price) : null;
  const fairError = f.kind === "option_grant" && fair.price.trim() !== "" && (fairPrice === null || fairPrice.lt(0) || !isIsoDate(fair.date)) ? t("instruments.form.fairValueInvalid") : null;

  return (
    <form
      className="flex flex-col gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        if (fairError) return;
        onSubmit({
          ...f,
          symbol: nul(f.symbol),
          isin: nul(f.isin),
          exchange: nul(f.exchange),
          subClass: nul(f.subClass),
          priceSource: nul(f.priceSource),
          notes: nul(f.notes),
        }, f.kind === "option_grant" && fairPrice !== null ? { date: fair.date, price: fairPrice.toFixed() } : undefined);
      }}
    >
      <div className="grid grid-cols-3 gap-3">
        <Field label={t("instruments.fields.kind")}>
          <Select
            value={f.kind}
            onChange={(e) => {
              const kind = e.target.value as InstrumentKind;
              setF((p) => {
                // The identifier that only makes sense for the other kind would otherwise be persisted invisibly.
                const identifiers = { ...(p.identifiers ?? {}) };
                if (kind !== "mf") delete identifiers.amfi;
                return { ...p, kind, identifiers, ...(initial ? {} : KIND_DEFAULTS[kind]) };
              });
            }}
          >
            {INSTRUMENT_KINDS.map((k) => (
              <option key={k} value={k}>
                {KIND_LABELS[k]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t("instruments.fields.name")} className="col-span-2">
          <Input maxLength={NAME_MAX} required value={f.name} onChange={(e) => set("name", e.target.value)} placeholder={t("instruments.form.namePlaceholder")} />
        </Field>
        <Field label={t("instruments.fields.symbol")}>
          <Input value={f.symbol ?? ""} onChange={(e) => set("symbol", e.target.value.toUpperCase())} placeholder={t("instruments.form.symbolPlaceholder")} />
        </Field>
        <Field label={t("instruments.fields.isin")}>
          <Input value={f.isin ?? ""} onChange={(e) => set("isin", e.target.value.toUpperCase())} placeholder={t("instruments.form.isinPlaceholder")} />
        </Field>
        <Field label={t("instruments.fields.exchange")}>
          <Input value={f.exchange ?? ""} onChange={(e) => set("exchange", e.target.value.toUpperCase())} placeholder={t("instruments.form.exchangePlaceholder")} />
        </Field>
        <Field label={t("terms.currency")}>
          <CurrencySelect required value={f.currency} onChange={(c) => set("currency", c)} />
        </Field>
        <Field label={t("terms.assetClass")}>
          <Select value={f.assetClass} onChange={(e) => set("assetClass", e.target.value as InstrumentInput["assetClass"])}>
            {ASSET_CLASSES.map((c) => (
              <option key={c} value={c}>
                {ASSET_CLASS_LABELS[c]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t("instruments.fields.subClass")} hint={t("instruments.form.subClassHint")}>
          <Input value={f.subClass ?? ""} onChange={(e) => set("subClass", e.target.value)} />
        </Field>
        <Field label={t("instruments.fields.geography")}>
          <Select value={f.geography} onChange={(e) => set("geography", e.target.value as InstrumentInput["geography"])}>
            {GEOGRAPHIES.map((g) => (
              <option key={g} value={g}>
                {GEO_LABELS[g]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label={t("instruments.fields.liquidity")}>
          <Select value={f.liquidity ?? "liquid"} onChange={(e) => set("liquidity", e.target.value as InstrumentInput["liquidity"])}>
            {LIQUIDITIES.map((l) => (
              <option key={l} value={l}>
                {LIQUIDITY_LABELS[l]}
              </option>
            ))}
          </Select>
        </Field>
        {f.kind === "gold_physical" && (
          <Field label={t("instruments.form.purity")} hint={t("instruments.form.purityHint")}>
            {/* an unset purity shows as unset: showing 24k would make picking 24k no change, and nothing would be saved */}
            <Select value={ids.gold ?? ""} onChange={(e) => setId("gold", e.target.value)}>
              <option value="">{t("instruments.form.purityNotSet")}</option>
              <option value="24k">{t("instruments.form.purity24")}</option>
              <option value="22k">{t("instruments.form.purity22")}</option>
              <option value="18k">{t("instruments.form.purity18")}</option>
            </Select>
          </Field>
        )}
        {f.kind === "option_grant" && (
          <>
            <Field label={t("instruments.form.fairValue")} hint={f.currency ? t("instruments.form.fairValueHint", { currency: f.currency }) : t("instruments.form.fairValueHintNoCurrency")}>
              <Input inputMode="decimal" value={fair.price} onChange={(e) => setFair((p) => ({ ...p, price: e.target.value }))} />
            </Field>
            <Field label={t("instruments.form.fairValueDate")}>
              <Input type="date" value={fair.date} onChange={(e) => setFair((p) => ({ ...p, date: e.target.value }))} />
            </Field>
          </>
        )}
        <Field label={t("instruments.form.yahooSymbol")} hint={t("instruments.form.yahooSymbolHint")}>
          <Input value={ids.yahoo ?? ""} onChange={(e) => setId("yahoo", e.target.value)} />
        </Field>
        <Field label={t("instruments.form.amfiCode")} hint={t("instruments.form.amfiCodeHint")}>
          <Input value={ids.amfi ?? ""} onChange={(e) => setId("amfi", e.target.value)} />
        </Field>
      </div>
      <Checkbox
        label={t("instruments.form.noPriceSource")}
        checked={!!f.manualValued}
        onChange={(e) => set("manualValued", e.target.checked)}
      />
      <Field label={t("instruments.fields.notes")}>
        <Textarea value={f.notes ?? ""} onChange={(e) => set("notes", e.target.value)} />
      </Field>
      <ErrorText error={fairError ?? error} />
      <div className="flex justify-end gap-2 pt-1">
        <Button onClick={onCancel} disabled={pending}>{t("terms.actions.cancel")}</Button>
        <Button variant="primary" type="submit" disabled={pending}>
          {initial ? t("terms.actions.save") : t("terms.actions.add")}
        </Button>
      </div>
    </form>
  );
}
