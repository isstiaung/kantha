import type { AmountMapping, ColumnMapping, Grid, TypeRule } from "@/core/importers";
import { DATE_FORMATS, type DateFormat } from "@/core/importers";
import { TRANSACTION_TYPES, type TransactionType } from "@/core/model/enums";
import { Button, Checkbox, Field, Input, Select } from "@/ui/primitives";
import { CurrencySelect } from "@/features/common/CurrencySelect";
import { txnTypeLabel } from "@/ui/labels";
import { t } from "@/strings";

function ColumnSelect({
  value,
  onChange,
  headers,
  allowNone = true,
}: {
  value: string | undefined;
  onChange: (v: string | undefined) => void;
  headers: string[];
  allowNone?: boolean;
}) {
  // A column the mapping does not hold (nothing chosen yet, or a name this file's header lacks) shows as such: without an
  // option of its own the select would show the first header as if it were chosen.
  const held = value !== undefined && value !== "" && headers.includes(value);
  return (
    <Select value={held ? value : ""} onChange={(e) => onChange(e.target.value || undefined)}>
      {allowNone ? (
        <option value="">{t("terms.format.none")}</option>
      ) : (
        !held && (
          <option value="" disabled>
            {value ? t("imports.columns.notInStatement", { column: value }) : t("imports.columns.chooseColumn")}
          </option>
        )
      )}
      {headers.map((h) => (
        <option key={h} value={h}>
          {h}
        </option>
      ))}
    </Select>
  );
}

export function MappingEditor({
  grid,
  mapping,
  onChange,
  onHeaderRowChange,
  hideHeaderRow = false,
}: {
  grid: Grid;
  mapping: ColumnMapping;
  onChange: (m: ColumnMapping) => void;
  onHeaderRowChange: (row: number) => void;
  /** PDFs locate their own header from the page geometry; a sheet row number means nothing there. */
  hideHeaderRow?: boolean;
}) {
  const headers = grid.headers;
  const set = <K extends keyof ColumnMapping>(k: K, v: ColumnMapping[K]) => onChange({ ...mapping, [k]: v });
  const setAmount = (a: AmountMapping) => onChange({ ...mapping, amount: a });
  const rules = mapping.typeRules ?? [];
  const setRules = (r: TypeRule[]) => set("typeRules", r.length ? r : undefined);

  return (
    <div className="flex flex-col gap-4">
      <div className="grid grid-cols-3 gap-3">
        {hideHeaderRow ? (
          <Field label={t("imports.columns.headerRow")} hint={t("imports.columns.headerRowPdfHint")}>
            <Input value={t("imports.columns.headerRowFound")} disabled />
          </Field>
        ) : (
          <Field label={t("imports.columns.headerRow")} hint={t("imports.columns.headerRowHint")}>
            <Input type="number" min={0} value={mapping.headerRow} onChange={(e) => onHeaderRowChange(Math.max(0, Number(e.target.value) || 0))} />
          </Field>
        )}
        <Field label={t("imports.columns.dateColumn")}>
          <ColumnSelect value={mapping.date} onChange={(v) => set("date", v ?? "")} headers={headers} allowNone={false} />
        </Field>
        <Field label={t("imports.columns.dateFormat")}>
          <Select value={mapping.dateFormat} onChange={(e) => set("dateFormat", e.target.value as DateFormat)}>
            {DATE_FORMATS.map((f) => (
              <option key={f} value={f}>
                {f === "auto" ? t("imports.columns.dateFormatAuto") : f === "excel-serial" ? t("imports.columns.dateFormatExcel") : f}
              </option>
            ))}
          </Select>
        </Field>
      </div>

      <div className="rounded-md border border-neutral-200 p-3 dark:border-neutral-800">
        <div className="mb-2 flex items-center gap-4 text-xs">
          <span className="font-medium text-neutral-600 dark:text-neutral-400">{t("terms.amount")}</span>
          {(["debit_credit", "signed", "typed"] as const).map((m) => (
            <label key={m} className="flex items-center gap-1">
              <input
                type="radio"
                name="amountMode"
                checked={mapping.amount.mode === m}
                onChange={() => {
                  if (m === "debit_credit") setAmount({ mode: m, debit: "", credit: "" });
                  else if (m === "signed") setAmount({ mode: m, column: "", debitIsNegative: true });
                  else setAmount({ mode: m, column: "", typeColumn: "", debitValues: ["DR", "D", "DEBIT"] });
                }}
              />
              {m === "debit_credit" ? t("imports.columns.modeDebitCredit") : m === "signed" ? t("imports.columns.modeSigned") : t("imports.columns.modeTyped")}
            </label>
          ))}
        </div>
        <div className="grid grid-cols-3 gap-3">
          {mapping.amount.mode === "debit_credit" && (
            <>
              <Field label={t("imports.columns.debitColumn")}>
                <ColumnSelect value={mapping.amount.debit} onChange={(v) => setAmount({ mode: "debit_credit", debit: v ?? "", credit: (mapping.amount as { credit: string }).credit })} headers={headers} />
              </Field>
              <Field label={t("imports.columns.creditColumn")}>
                <ColumnSelect value={mapping.amount.credit} onChange={(v) => setAmount({ mode: "debit_credit", debit: (mapping.amount as { debit: string }).debit, credit: v ?? "" })} headers={headers} />
              </Field>
            </>
          )}
          {mapping.amount.mode === "signed" && (
            <>
              <Field label={t("imports.columns.amountColumn")}>
                <ColumnSelect value={mapping.amount.column} onChange={(v) => setAmount({ ...(mapping.amount as { mode: "signed"; debitIsNegative: boolean }), column: v ?? "" })} headers={headers} />
              </Field>
              <div className="flex items-end pb-1.5">
                <Checkbox
                  label={t("imports.columns.negativeIsDebit")}
                  checked={mapping.amount.debitIsNegative}
                  onChange={(e) => setAmount({ ...(mapping.amount as { mode: "signed"; column: string }), debitIsNegative: e.target.checked })}
                />
              </div>
            </>
          )}
          {mapping.amount.mode === "typed" && (
            <>
              <Field label={t("imports.columns.amountColumn")}>
                <ColumnSelect value={mapping.amount.column} onChange={(v) => setAmount({ ...(mapping.amount as Extract<AmountMapping, { mode: "typed" }>), column: v ?? "" })} headers={headers} />
              </Field>
              <Field label={t("imports.columns.drCrColumn")}>
                <ColumnSelect value={mapping.amount.typeColumn} onChange={(v) => setAmount({ ...(mapping.amount as Extract<AmountMapping, { mode: "typed" }>), typeColumn: v ?? "" })} headers={headers} />
              </Field>
              <Field label={t("imports.columns.debitValues")} hint={t("imports.columns.debitValuesHint")}>
                <Input
                  value={mapping.amount.debitValues.join(", ")}
                  onChange={(e) =>
                    setAmount({
                      ...(mapping.amount as Extract<AmountMapping, { mode: "typed" }>),
                      debitValues: e.target.value.split(",").map((s) => s.trim()).filter(Boolean),
                    })
                  }
                />
              </Field>
            </>
          )}
        </div>
      </div>

      <div className="grid grid-cols-4 gap-3">
        <Field label={t("terms.narration")}>
          <ColumnSelect value={mapping.narration} onChange={(v) => set("narration", v)} headers={headers} />
        </Field>
        <Field label={t("imports.columns.runningBalance")}>
          <ColumnSelect value={mapping.balance} onChange={(v) => set("balance", v)} headers={headers} />
        </Field>
        <Field label={t("imports.columns.fees")}>
          <ColumnSelect value={mapping.fees} onChange={(v) => set("fees", v)} headers={headers} />
        </Field>
        <Field label={t("imports.columns.taxes")}>
          <ColumnSelect value={mapping.taxes} onChange={(v) => set("taxes", v)} headers={headers} />
        </Field>
        <Field label={t("terms.quantity")}>
          <ColumnSelect value={mapping.quantity} onChange={(v) => set("quantity", v)} headers={headers} />
        </Field>
        <Field label={t("terms.price")}>
          <ColumnSelect value={mapping.price} onChange={(v) => set("price", v)} headers={headers} />
        </Field>
        <Field label={t("imports.th.symbol")}>
          <ColumnSelect value={mapping.symbol} onChange={(v) => set("symbol", v)} headers={headers} />
        </Field>
        <Field label={t("imports.th.isin")}>
          <ColumnSelect value={mapping.isin} onChange={(v) => set("isin", v)} headers={headers} />
        </Field>
        <Field label={t("terms.currency")}>
          <CurrencySelect required value={mapping.currency} onChange={(c) => set("currency", c)} />
        </Field>
        <Field label={t("imports.columns.skipRows")} className="col-span-3">
          <Input value={mapping.skipRowPattern ?? ""} onChange={(e) => set("skipRowPattern", e.target.value || undefined)} placeholder={t("imports.columns.skipRowsExample")} />
        </Field>
      </div>

      <div>
        <div className="mb-1 flex items-center justify-between">
          <span className="text-xs font-medium text-neutral-600 dark:text-neutral-400">{t("imports.columns.typeRules")}</span>
          <Button size="sm" onClick={() => setRules([...rules, { pattern: "", type: "INTEREST" }])}>
            {t("imports.columns.addRule")}
          </Button>
        </div>
        {rules.length === 0 && <div className="text-xs text-neutral-500">{t("imports.columns.noRules")}</div>}
        <div className="flex flex-col gap-1">
          {rules.map((r, idx) => (
            <div key={idx} className="grid grid-cols-[1fr_180px_auto] gap-2">
              <Input
                aria-label={t("imports.columns.rulePattern", { number: idx + 1 })}
                value={r.pattern}
                placeholder={t("imports.columns.rulePatternExample")}
                onChange={(e) => setRules(rules.map((x, i) => (i === idx ? { ...x, pattern: e.target.value } : x)))}
              />
              <Select aria-label={t("imports.columns.ruleType", { number: idx + 1 })} value={r.type} onChange={(e) => setRules(rules.map((x, i) => (i === idx ? { ...x, type: e.target.value as TransactionType } : x)))}>
                {TRANSACTION_TYPES.map((type) => (
                  <option key={type} value={type}>
                    {txnTypeLabel(type)}
                  </option>
                ))}
              </Select>
              <Button size="sm" variant="ghost" aria-label={t("imports.columns.removeRule", { number: idx + 1 })} onClick={() => setRules(rules.filter((_, i) => i !== idx))}>
                ✕
              </Button>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

/** First rows of the parsed sheet, header highlighted. */
export function GridPreview({ grid, limit = 10 }: { grid: Grid; limit?: number }) {
  const rows = grid.rows.slice(0, limit);
  return (
    <div className="overflow-x-auto rounded-md border border-neutral-200 dark:border-neutral-800">
      <table className="text-xs">
        <thead>
          <tr>
            {grid.headers.map((h, i) => (
              <th key={i} className="whitespace-nowrap border-b border-neutral-200 bg-neutral-50 px-2 py-1 text-left font-medium dark:border-neutral-800 dark:bg-neutral-900">
                {h}
              </th>
            ))}
          </tr>
        </thead>
        <tbody>
          {rows.map((r, ri) => (
            <tr key={ri}>
              {grid.headers.map((_, ci) => (
                <td key={ci} className="max-w-64 truncate whitespace-nowrap border-b border-neutral-100 px-2 py-1 dark:border-neutral-800/60">
                  {r[ci] ?? ""}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {grid.rows.length > limit && <div className="px-2 py-1 text-[11px] text-neutral-500">{t("imports.count.moreRows", { count: grid.rows.length - limit })}</div>}
    </div>
  );
}
