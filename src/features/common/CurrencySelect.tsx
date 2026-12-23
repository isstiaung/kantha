// One currency picker for every form: a typed code is a typo waiting to break FX conversion, so codes are chosen.
import { useMemo } from "react";
import { useAccounts, useInstruments } from "@/app/queries";
import { t } from "@/strings";
import { Input, Select } from "@/ui/primitives";

/** Currencies offered everywhere, before those already in use. */
export const COMMON_CURRENCIES = ["INR", "USD", "SGD", "EUR", "GBP", "AED", "JPY", "AUD", "CAD", "CHF", "HKD", "CNY"] as const;

export function CurrencySelect({
  value,
  onChange,
  required,
  className = "",
  allowEmpty,
}: {
  value: string;
  onChange: (code: string) => void;
  required?: boolean;
  className?: string;
  /** Label of an empty choice (e.g. "The account's currency"); without it a currency must be chosen. */
  allowEmpty?: string;
}) {
  const accounts = useAccounts();
  const instruments = useInstruments();
  const options = useMemo(() => {
    const inUse = [...(accounts.data ?? []).map((a) => a.currency), ...(instruments.data ?? []).map((i) => i.currency)].map((c) => c.toUpperCase()).filter(Boolean);
    return [...new Set<string>([...COMMON_CURRENCIES, ...[...new Set(inUse)].sort()])];
  }, [accounts.data, instruments.data]);
  const code = value.toUpperCase();
  const known = code === "" ? allowEmpty !== undefined : options.includes(code);
  return (
    <div className={className}>
      <Select required={required} value={known ? code : "__other"} onChange={(e) => onChange(e.target.value === "__other" ? "" : e.target.value)}>
        {allowEmpty !== undefined && <option value="">{allowEmpty}</option>}
        {options.map((c) => (
          <option key={c} value={c}>
            {c}
          </option>
        ))}
        <option value="__other">{t("app.currency.other")}</option>
      </Select>
      {!known && (
        <Input className="mt-1" required={required} placeholder={t("app.currency.codePlaceholder")} value={code} onChange={(e) => onChange(e.target.value.toUpperCase().replace(/[^A-Z]/g, "").slice(0, 5))} />
      )}
    </div>
  );
}
