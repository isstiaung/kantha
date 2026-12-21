import { useState } from "react";
import type { Instrument } from "@/core/db/schema";
import { ASSET_CLASSES, GEOGRAPHIES, INSTRUMENT_KINDS, LIQUIDITIES, type InstrumentKind } from "@/core/model/enums";
import type { InstrumentInput } from "@/core/repo";
import { Button, Checkbox, ErrorText, Field, Input, Select, Textarea } from "@/ui/primitives";
import { ASSET_CLASS_LABELS, GEO_LABELS, KIND_LABELS, LIQUIDITY_LABELS } from "@/ui/labels";
import { CurrencySelect } from "@/features/common/CurrencySelect";
import { parseMoneyInput } from "@/core/model/moneyInput";
import { isIsoDate, today } from "@/core/model/dates";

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
  const fairError = f.kind === "option_grant" && fair.price.trim() !== "" && (fairPrice === null || fairPrice.lt(0) || !isIsoDate(fair.date)) ? "Fair value: a figure of 0 or more and a date" : null;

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
        <Field label="Kind">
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
        <Field label="Name" className="col-span-2">
          <Input required value={f.name} onChange={(e) => set("name", e.target.value)} placeholder="Infosys Ltd" />
        </Field>
        <Field label="Symbol">
          <Input value={f.symbol ?? ""} onChange={(e) => set("symbol", e.target.value.toUpperCase())} placeholder="INFY" />
        </Field>
        <Field label="ISIN">
          <Input value={f.isin ?? ""} onChange={(e) => set("isin", e.target.value.toUpperCase())} placeholder="INE009A01021" />
        </Field>
        <Field label="Exchange">
          <Input value={f.exchange ?? ""} onChange={(e) => set("exchange", e.target.value.toUpperCase())} placeholder="NSE" />
        </Field>
        <Field label="Priced in">
          <CurrencySelect required value={f.currency} onChange={(c) => set("currency", c)} />
        </Field>
        <Field label="Asset class">
          <Select value={f.assetClass} onChange={(e) => set("assetClass", e.target.value as InstrumentInput["assetClass"])}>
            {ASSET_CLASSES.map((c) => (
              <option key={c} value={c}>
                {ASSET_CLASS_LABELS[c]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Sub-class" hint="e.g. India direct, US direct, Debt MF, FD">
          <Input value={f.subClass ?? ""} onChange={(e) => set("subClass", e.target.value)} />
        </Field>
        <Field label="Geography">
          <Select value={f.geography} onChange={(e) => set("geography", e.target.value as InstrumentInput["geography"])}>
            {GEOGRAPHIES.map((g) => (
              <option key={g} value={g}>
                {GEO_LABELS[g]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Liquidity">
          <Select value={f.liquidity ?? "liquid"} onChange={(e) => set("liquidity", e.target.value as InstrumentInput["liquidity"])}>
            {LIQUIDITIES.map((l) => (
              <option key={l} value={l}>
                {LIQUIDITY_LABELS[l]}
              </option>
            ))}
          </Select>
        </Field>
        {f.kind === "gold_physical" && (
          <Field label="Purity" hint="Held in grams; priced daily from the gold rate at this purity">
            {/* an unset purity shows as unset: showing 24k would make picking 24k no change, and nothing would be saved */}
            <Select value={ids.gold ?? ""} onChange={(e) => setId("gold", e.target.value)}>
              <option value="">Not set (valued as 24 carat, assumed)</option>
              <option value="24k">24 carat (999)</option>
              <option value="22k">22 carat (916, most jewellery)</option>
              <option value="18k">18 carat (750)</option>
            </Select>
          </Field>
        )}
        {f.kind === "option_grant" && (
          <>
            <Field label="Fair value per share" hint={`In ${f.currency ?? "the grant's currency"}; vested options count at this less the strike`}>
              <Input inputMode="decimal" value={fair.price} onChange={(e) => setFair((p) => ({ ...p, price: e.target.value }))} />
            </Field>
            <Field label="Fair value as of">
              <Input type="date" value={fair.date} onChange={(e) => setFair((p) => ({ ...p, date: e.target.value }))} />
            </Field>
          </>
        )}
        <Field label="Yahoo symbol" hint="INFY.NS, AAPL">
          <Input value={ids.yahoo ?? ""} onChange={(e) => setId("yahoo", e.target.value)} />
        </Field>
        <Field label="AMFI scheme code" hint="mfapi.in scheme code">
          <Input value={ids.amfi ?? ""} onChange={(e) => setId("amfi", e.target.value)} />
        </Field>
      </div>
      <Checkbox
        label="No price feed: valued at the prices you add on Market data (Add manual price)"
        checked={!!f.manualValued}
        onChange={(e) => set("manualValued", e.target.checked)}
      />
      <Field label="Notes">
        <Textarea value={f.notes ?? ""} onChange={(e) => set("notes", e.target.value)} />
      </Field>
      <ErrorText error={fairError ?? error} />
      <div className="flex justify-end gap-2 pt-1">
        <Button onClick={onCancel}>Cancel</Button>
        <Button variant="primary" type="submit" disabled={pending}>
          {initial ? "Save" : "Create"}
        </Button>
      </div>
    </form>
  );
}
