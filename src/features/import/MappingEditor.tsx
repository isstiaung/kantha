import type { AmountMapping, ColumnMapping, Grid, TypeRule } from "@/core/importers";
import { DATE_FORMATS, type DateFormat } from "@/core/importers";
import { TRANSACTION_TYPES, type TransactionType } from "@/core/model/enums";
import { Button, Checkbox, Field, Input, Select } from "@/ui/primitives";
import { CurrencySelect } from "@/features/common/CurrencySelect";
import { txnTypeLabel } from "@/ui/labels";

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
        <option value="">—</option>
      ) : (
        !held && (
          <option value="" disabled>
            {value ? `“${value}” is not in this file: choose a column` : "Choose a column"}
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
          <Field label="Header row" hint="Detected from the PDF layout">
            <Input value="auto" disabled />
          </Field>
        ) : (
          <Field label="Header row (0-based)" hint="Row in the sheet holding column names">
            <Input type="number" min={0} value={mapping.headerRow} onChange={(e) => onHeaderRowChange(Math.max(0, Number(e.target.value) || 0))} />
          </Field>
        )}
        <Field label="Date column">
          <ColumnSelect value={mapping.date} onChange={(v) => set("date", v ?? "")} headers={headers} allowNone={false} />
        </Field>
        <Field label="Date format">
          <Select value={mapping.dateFormat} onChange={(e) => set("dateFormat", e.target.value as DateFormat)}>
            {DATE_FORMATS.map((f) => (
              <option key={f} value={f}>
                {f === "auto" ? "Work it out from the dates" : f === "excel-serial" ? "Excel day number" : f}
              </option>
            ))}
          </Select>
        </Field>
      </div>

      <div className="rounded-md border border-neutral-200 p-3 dark:border-neutral-800">
        <div className="mb-2 flex items-center gap-4 text-xs">
          <span className="font-medium text-neutral-600 dark:text-neutral-400">Amount</span>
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
              {m === "debit_credit" ? "Debit + credit columns" : m === "signed" ? "One signed column" : "Amount + Dr/Cr column"}
            </label>
          ))}
        </div>
        <div className="grid grid-cols-3 gap-3">
          {mapping.amount.mode === "debit_credit" && (
            <>
              <Field label="Debit / withdrawal column">
                <ColumnSelect value={mapping.amount.debit} onChange={(v) => setAmount({ mode: "debit_credit", debit: v ?? "", credit: (mapping.amount as { credit: string }).credit })} headers={headers} />
              </Field>
              <Field label="Credit / deposit column">
                <ColumnSelect value={mapping.amount.credit} onChange={(v) => setAmount({ mode: "debit_credit", debit: (mapping.amount as { debit: string }).debit, credit: v ?? "" })} headers={headers} />
              </Field>
            </>
          )}
          {mapping.amount.mode === "signed" && (
            <>
              <Field label="Amount column">
                <ColumnSelect value={mapping.amount.column} onChange={(v) => setAmount({ ...(mapping.amount as { mode: "signed"; debitIsNegative: boolean }), column: v ?? "" })} headers={headers} />
              </Field>
              <div className="flex items-end pb-1.5">
                <Checkbox
                  label="Negative values are debits"
                  checked={mapping.amount.debitIsNegative}
                  onChange={(e) => setAmount({ ...(mapping.amount as { mode: "signed"; column: string }), debitIsNegative: e.target.checked })}
                />
              </div>
            </>
          )}
          {mapping.amount.mode === "typed" && (
            <>
              <Field label="Amount column">
                <ColumnSelect value={mapping.amount.column} onChange={(v) => setAmount({ ...(mapping.amount as Extract<AmountMapping, { mode: "typed" }>), column: v ?? "" })} headers={headers} />
              </Field>
              <Field label="Dr/Cr column">
                <ColumnSelect value={mapping.amount.typeColumn} onChange={(v) => setAmount({ ...(mapping.amount as Extract<AmountMapping, { mode: "typed" }>), typeColumn: v ?? "" })} headers={headers} />
              </Field>
              <Field label="Values meaning debit" hint="comma-separated">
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
        <Field label="Narration">
          <ColumnSelect value={mapping.narration} onChange={(v) => set("narration", v)} headers={headers} />
        </Field>
        <Field label="Running balance">
          <ColumnSelect value={mapping.balance} onChange={(v) => set("balance", v)} headers={headers} />
        </Field>
        <Field label="Fees">
          <ColumnSelect value={mapping.fees} onChange={(v) => set("fees", v)} headers={headers} />
        </Field>
        <Field label="Taxes">
          <ColumnSelect value={mapping.taxes} onChange={(v) => set("taxes", v)} headers={headers} />
        </Field>
        <Field label="Quantity">
          <ColumnSelect value={mapping.quantity} onChange={(v) => set("quantity", v)} headers={headers} />
        </Field>
        <Field label="Price">
          <ColumnSelect value={mapping.price} onChange={(v) => set("price", v)} headers={headers} />
        </Field>
        <Field label="Symbol">
          <ColumnSelect value={mapping.symbol} onChange={(v) => set("symbol", v)} headers={headers} />
        </Field>
        <Field label="ISIN">
          <ColumnSelect value={mapping.isin} onChange={(v) => set("isin", v)} headers={headers} />
        </Field>
        <Field label="Currency">
          <CurrencySelect required value={mapping.currency} onChange={(c) => set("currency", c)} />
        </Field>
        <Field label="Skip rows matching (a regular expression)" className="col-span-3">
          <Input value={mapping.skipRowPattern ?? ""} onChange={(e) => set("skipRowPattern", e.target.value || undefined)} placeholder="e.g. ^Opening Balance" />
        </Field>
      </div>

      <div>
        <div className="mb-1 flex items-center justify-between">
          <span className="text-xs font-medium text-neutral-600 dark:text-neutral-400">Type rules (a regular expression on the description → the type; the first that matches wins)</span>
          <Button size="sm" onClick={() => setRules([...rules, { pattern: "", type: "INTEREST" }])}>
            + Rule
          </Button>
        </div>
        {rules.length === 0 && <div className="text-xs text-neutral-500">Default: credits are deposits, debits are withdrawals (on a card: card payments and card spends).</div>}
        <div className="flex flex-col gap-1">
          {rules.map((r, idx) => (
            <div key={idx} className="grid grid-cols-[1fr_180px_auto] gap-2">
              <Input
                aria-label={`Rule ${idx + 1} pattern`}
                value={r.pattern}
                placeholder="e.g. INT\.PD|INTEREST"
                onChange={(e) => setRules(rules.map((x, i) => (i === idx ? { ...x, pattern: e.target.value } : x)))}
              />
              <Select aria-label={`Rule ${idx + 1} type`} value={r.type} onChange={(e) => setRules(rules.map((x, i) => (i === idx ? { ...x, type: e.target.value as TransactionType } : x)))}>
                {TRANSACTION_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {txnTypeLabel(t)}
                  </option>
                ))}
              </Select>
              <Button size="sm" variant="ghost" aria-label={`Remove rule ${idx + 1}`} onClick={() => setRules(rules.filter((_, i) => i !== idx))}>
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
      {grid.rows.length > limit && <div className="px-2 py-1 text-[11px] text-neutral-500">… {grid.rows.length - limit} more rows</div>}
    </div>
  );
}
