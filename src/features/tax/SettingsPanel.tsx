import { useMemo, useState, type ReactNode } from "react";
import { useDbMutation } from "@/app/queries";
import { perform } from "@/core/decisions";
import type { Dec } from "@/core/model/decimal";
import { FUND_TAX_KINDS, type FundTaxKind, type TaxSettingChange } from "@/core/tax";
import { suggestFromReturn, type ReturnSuggestions } from "@/core/taxdocs/suggest";
import { t } from "@/strings";
import { exactPercent, financialYear } from "@/strings/format";
import { fmtMoney } from "@/ui/format";
import { Button, Card, Checkbox, ErrorText, Field, Input, Select, Table, Td, Th } from "@/ui/primitives";
import type { TaxPanelProps } from "./TaxPage";
import type { TaxData } from "./useTax";
import { reasonText } from "./reasons";
import {
  filedLosses,
  fundChoices,
  lossChange,
  lossDraft,
  lossesProposalView,
  lossYearOptions,
  noReturnNote,
  openingYearOptions,
  slabProposalView,
  surchargeProposalView,
  typedNumber,
  type FundChoice,
  type LossDraft,
  type LossDraftRow,
  type ProposalView,
} from "./settings";

function Section({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <Card className="mb-4 p-4">
      <h2 className="text-sm font-semibold">{title}</h2>
      {note && <p className="mt-0.5 max-w-4xl text-xs text-neutral-500">{note}</p>}
      <div className="mt-3">{children}</div>
    </Card>
  );
}

/** Every change on this tab is one journalled decision, so it holds after everything is imported again. */
function useTaxSetting() {
  return useDbMutation((db, change: TaxSettingChange) => perform(db, "tax.setting", change));
}

export function SettingsPanel({ tax }: TaxPanelProps) {
  // what the latest filed return on record proposes, beside what is set: shown, never set, until its button is pressed
  const proposed = useMemo(() => suggestFromReturn(tax.docs, tax.settings, tax.today), [tax.docs, tax.settings, tax.today]);
  return (
    <>
      <RatesSection tax={tax} proposed={proposed} />
      <AdvanceSection tax={tax} />
      <FundsSection tax={tax} />
      <LossesSection tax={tax} proposed={proposed} />
    </>
  );
}

/**
 * What the latest filed return proposes for a field: its working in sentences and, when it differs from what is set, the
 * button that takes it. The button sends the same journalled change the field's own Save sends.
 */
export function Proposal({ view, busy, onUse, className = "" }: { view: ProposalView | null; busy: boolean; onUse: (change: TaxSettingChange) => void; className?: string }) {
  if (!view) return null;
  const action = view.action;
  return (
    <div className={`text-xs text-neutral-600 dark:text-neutral-400 ${className}`}>
      {view.lines.map((line, i) => (
        <p key={i} className={i > 0 ? "mt-0.5" : undefined}>
          {line}
        </p>
      ))}
      {action && (
        <Button size="sm" className="mt-1.5" disabled={busy} onClick={() => onUse(action.change)}>
          {action.label}
        </Button>
      )}
    </div>
  );
}

// -- slab rate and surcharge --------------------------------------------------------------------------------------------------

function RatesSection({ tax, proposed }: { tax: TaxData; proposed: ReturnSuggestions }) {
  const change = useTaxSetting();
  const { slabRate, surchargeRate } = tax.settings;
  const noReturn = noReturnNote(proposed);
  return (
    <Section title={t("tax.settings.rates.title")} note={t("tax.settings.rates.note")}>
      <div className="flex flex-wrap items-start gap-x-10 gap-y-4">
        <div>
          {/* keyed by what is kept, so a field starts again from it once a change is saved */}
          <RateField
            key={`slab|${slabRate?.toFixed() ?? ""}`}
            label={t("tax.settings.slab.label")}
            hint={slabRate === null ? t("tax.settings.slab.unset") : t("tax.settings.slab.set", { rate: exactPercent(slabRate) })}
            kept={slabRate}
            busy={change.isPending}
            onSave={(percent) => change.mutate({ what: "slabRate", percent })}
          />
          <Proposal view={slabProposalView(proposed)} busy={change.isPending} onUse={(c) => change.mutate(c)} className="mt-2 w-72" />
        </div>
        <div>
          <RateField
            key={`surcharge|${surchargeRate.toFixed()}`}
            label={t("tax.settings.surcharge.label")}
            hint={surchargeRate.isZero() ? t("tax.settings.surcharge.unset") : t("tax.settings.surcharge.set", { rate: exactPercent(surchargeRate) })}
            kept={surchargeRate.isZero() ? null : surchargeRate}
            busy={change.isPending}
            onSave={(percent) => change.mutate({ what: "surchargeRate", percent })}
          />
          <Proposal view={surchargeProposalView(proposed)} busy={change.isPending} onUse={(c) => change.mutate(c)} className="mt-2 w-72" />
        </div>
      </div>
      {noReturn && <p className="mt-3 max-w-4xl text-xs text-neutral-500">{noReturn}</p>}
      <Failure error={change.error} />
    </Section>
  );
}

/** One rate: type it and save; remove takes it back to not set. */
function RateField({ label, hint, kept, busy, onSave }: { label: string; hint: string; kept: Dec | null; busy: boolean; onSave: (percent: string | null) => void }) {
  const [text, setText] = useState(kept === null ? "" : kept.toFixed());
  const typed = typedNumber(text);
  const unchanged = typed === (kept === null ? "" : kept.toFixed());
  return (
    <Field label={label} hint={hint} className="w-72">
      <div className="flex items-center gap-1">
        <Input className="w-24" inputMode="decimal" value={text} onChange={(e) => setText(e.target.value)} />
        <Button size="sm" variant="primary" disabled={busy || typed === "" || unchanged} onClick={() => onSave(typed)}>
          {t("terms.actions.save")}
        </Button>
        {kept !== null && (
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => onSave(null)}>
            {t("terms.actions.remove")}
          </Button>
        )}
      </div>
    </Field>
  );
}

const Failure = ({ error }: { error: unknown }) =>
  error ? (
    <div className="mt-3">
      <ErrorText error={error} />
    </div>
  ) : null;

// -- advance tax in one instalment --------------------------------------------------------------------------------------------

function AdvanceSection({ tax }: { tax: TaxData }) {
  const change = useTaxSetting();
  return (
    <Section title={t("tax.settings.advance.title")} note={t("tax.settings.advance.note")}>
      <Checkbox label={t("tax.settings.advance.oneInstalment")} checked={tax.settings.oneInstalment} disabled={change.isPending} onChange={(e) => change.mutate({ what: "oneInstalment", on: e.target.checked })} />
      <Failure error={change.error} />
    </Section>
  );
}

// -- how a fund is taxed ------------------------------------------------------------------------------------------------------

/** The select's value for "let the app decide". */
const APP_DECIDES = "";

function FundsSection({ tax }: { tax: TaxData }) {
  const change = useTaxSetting();
  const funds = useMemo(() => fundChoices(tax.analytics, tax.settings.fundKinds), [tax.analytics, tax.settings.fundKinds]);
  const choose = (f: FundChoice, value: string) => change.mutate({ what: "fundKind", key: f.key, name: f.name, kind: value === APP_DECIDES ? null : (value as FundTaxKind) });
  return (
    <Section title={t("tax.settings.funds.title")} note={t("tax.settings.funds.note")}>
      {funds.length === 0 ? (
        <div className="text-sm text-neutral-500">{t("tax.settings.funds.none")}</div>
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>{t("tax.settings.funds.fund")}</Th>
              <Th>{t("tax.settings.funds.appReads")}</Th>
              <Th>{t("tax.settings.funds.taxedAs")}</Th>
            </tr>
          </thead>
          <tbody>
            {funds.map((f) => (
              <tr key={f.key}>
                <Td>{f.name}</Td>
                <Td className="max-w-md text-xs">
                  {f.appKind === null ? (
                    <span className="text-neutral-500">{t("tax.settings.funds.notInApp")}</span>
                  ) : (
                    <>
                      <div>{t(`tax.settings.funds.kindName.${f.appKind}`)}</div>
                      {f.reason && <div className="text-amber-700 dark:text-amber-400">{reasonText(f.reason)}</div>}
                    </>
                  )}
                </Td>
                <Td>
                  <Select aria-label={t("tax.settings.funds.taxedAsFor", { name: f.name })} className="w-[28rem] max-w-full" value={f.chosen ?? APP_DECIDES} disabled={change.isPending} onChange={(e) => choose(f, e.target.value)}>
                    <option value={APP_DECIDES}>{t("tax.settings.funds.appDecides")}</option>
                    {FUND_TAX_KINDS.map((kind) => (
                      <option key={kind} value={kind}>
                        {t(`tax.settings.funds.kind.${kind}`)}
                      </option>
                    ))}
                  </Select>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      <Failure error={change.error} />
    </Section>
  );
}

// -- losses brought forward as filed ------------------------------------------------------------------------------------------

function LossesSection({ tax, proposed }: { tax: TaxData; proposed: ReturnSuggestions }) {
  const change = useTaxSetting();
  const filed = useMemo(() => filedLosses(tax.settings.openingLosses), [tax.settings.openingLosses]);
  const openYears = useMemo(() => openingYearOptions(tax.report, tax.today), [tax.report, tax.today]);
  // the form, while one is open; `isNew` says whether the year had losses entered before
  const [draft, setDraft] = useState<(LossDraft & { isNew: boolean }) | null>(null);
  const open = (openFy: number) => setDraft({ ...lossDraft(openFy, tax.settings.openingLosses, tax.report), isNew: tax.settings.openingLosses[openFy] === undefined });
  const firstFree = openYears.find((fy) => tax.settings.openingLosses[fy] === undefined) ?? openYears[0];

  return (
    <Section title={t("tax.settings.losses.title")} note={t("tax.settings.losses.note")}>
      {/* not while the form is open: one change at a time */}
      <Proposal view={lossesProposalView(proposed)} busy={change.isPending || draft !== null} onUse={(c) => change.mutate(c)} className="mb-3 max-w-2xl" />
      {filed.length === 0 && draft === null && <div className="mb-3 text-sm text-neutral-500">{t("tax.settings.losses.none")}</div>}
      {filed.map(({ openFy, losses }) => (
        <div key={openFy} className="mb-3 max-w-2xl">
          <div className="mb-1 flex items-center justify-between gap-2">
            <div className="text-xs font-medium text-neutral-600 dark:text-neutral-400">{t("tax.settings.losses.into", { year: financialYear(openFy) })}</div>
            <div className="flex gap-1">
              <Button size="sm" variant="ghost" disabled={change.isPending || draft !== null} onClick={() => open(openFy)}>
                {t("tax.settings.losses.edit")}
              </Button>
              <Button size="sm" variant="ghost" disabled={change.isPending || draft !== null} onClick={() => change.mutate({ what: "openingLosses", fy: openFy, losses: null })}>
                {t("terms.actions.remove")}
              </Button>
            </div>
          </div>
          {losses.length === 0 ? (
            <div className="text-sm text-neutral-500">{t("tax.settings.losses.noneInto")}</div>
          ) : (
            <Table>
              <thead>
                <tr>
                  <Th>{t("tax.settings.losses.of")}</Th>
                  <Th right>{t("tax.settings.losses.shortTerm")}</Th>
                  <Th right>{t("tax.settings.losses.longTerm")}</Th>
                </tr>
              </thead>
              <tbody>
                {losses.map((l) => (
                  <tr key={l.fy}>
                    <Td>{financialYear(l.fy)}</Td>
                    <Td right>{fmtMoney(l.shortTerm)}</Td>
                    <Td right>{fmtMoney(l.longTerm)}</Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
        </div>
      ))}

      {draft === null ? (
        firstFree !== undefined && (
          <Button disabled={change.isPending} onClick={() => open(firstFree)}>
            {t("tax.settings.losses.add")}
          </Button>
        )
      ) : (
        <LossForm
          draft={draft}
          openYears={draft.isNew ? openYears.filter((fy) => tax.settings.openingLosses[fy] === undefined) : [draft.openFy]}
          busy={change.isPending}
          onYear={open}
          onRows={(rows) => setDraft({ ...draft, rows })}
          onCancel={() => {
            change.reset();
            setDraft(null);
          }}
          onSave={() => change.mutate(lossChange(draft), { onSuccess: () => setDraft(null) })}
        />
      )}
      <Failure error={change.error} />
    </Section>
  );
}

export interface LossFormProps {
  draft: LossDraft & { isNew: boolean };
  openYears: number[];
  busy: boolean;
  onYear: (openFy: number) => void;
  onRows: (rows: LossDraftRow[]) => void;
  onCancel: () => void;
  onSave: () => void;
}

export function LossForm({ draft, openYears, busy, onYear, onRows, onCancel, onSave }: LossFormProps) {
  const lossYears = lossYearOptions(draft.openFy);
  const setRow = (at: number, patch: Partial<LossDraftRow>) => onRows(draft.rows.map((r, i) => (i === at ? { ...r, ...patch } : r)));
  return (
    <div className="max-w-2xl rounded-md border border-neutral-200 p-3 dark:border-neutral-800">
      <Field label={t("tax.settings.losses.intoLabel")} hint={t("tax.settings.losses.intoHint")} className="mb-3 w-72">
        <Select value={draft.openFy} disabled={busy || !draft.isNew} onChange={(e) => onYear(Number(e.target.value))}>
          {openYears.map((fy) => (
            <option key={fy} value={fy}>
              {financialYear(fy)}
            </option>
          ))}
        </Select>
      </Field>
      <table className="w-full text-sm">
        <thead>
          <tr className="text-left text-xs text-neutral-600 dark:text-neutral-400">
            <th className="pb-1 pr-2 font-medium">{t("tax.settings.losses.of")}</th>
            <th className="pb-1 pr-2 font-medium">{t("tax.settings.losses.shortTerm")}</th>
            <th className="pb-1 pr-2 font-medium">{t("tax.settings.losses.longTerm")}</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {draft.rows.map((r, i) => (
            <tr key={i}>
              <td className="pb-1 pr-2">
                <Select aria-label={t("tax.settings.losses.of")} value={r.fy ?? ""} disabled={busy} onChange={(e) => setRow(i, { fy: e.target.value === "" ? null : Number(e.target.value) })}>
                  <option value="">{t("terms.actions.choose")}</option>
                  {/* a year entered before that is older than the list goes back is still shown, so it can be seen and removed */}
                  {[...new Set([...lossYears, ...(r.fy === null ? [] : [r.fy])])]
                    .sort((x, y) => y - x)
                    .map((fy) => (
                      <option key={fy} value={fy}>
                        {financialYear(fy)}
                      </option>
                    ))}
                </Select>
              </td>
              <td className="pb-1 pr-2">
                <Input aria-label={t("tax.settings.losses.shortTerm")} inputMode="decimal" placeholder="0" value={r.shortTerm} disabled={busy} onChange={(e) => setRow(i, { shortTerm: e.target.value })} />
              </td>
              <td className="pb-1 pr-2">
                <Input aria-label={t("tax.settings.losses.longTerm")} inputMode="decimal" placeholder="0" value={r.longTerm} disabled={busy} onChange={(e) => setRow(i, { longTerm: e.target.value })} />
              </td>
              <td className="pb-1">
                <Button size="sm" variant="ghost" disabled={busy} onClick={() => onRows(draft.rows.filter((_, at) => at !== i))}>
                  {t("terms.actions.remove")}
                </Button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="mt-2 flex flex-wrap items-center gap-2">
        <Button size="sm" disabled={busy || draft.rows.length >= lossYears.length} onClick={() => onRows([...draft.rows, { fy: null, shortTerm: "", longTerm: "" }])}>
          {t("tax.settings.losses.addYear")}
        </Button>
        <span className="flex-1" />
        <Button size="sm" variant="ghost" disabled={busy} onClick={onCancel}>
          {t("terms.actions.cancel")}
        </Button>
        <Button size="sm" variant="primary" disabled={busy} onClick={onSave}>
          {draft.isNew ? t("terms.actions.add") : t("terms.actions.save")}
        </Button>
      </div>
      {draft.rows.length === 0 && <p className="mt-2 text-xs text-neutral-500">{t("tax.settings.losses.emptyMeans", { year: financialYear(draft.openFy) })}</p>}
    </div>
  );
}
