import { useMemo, type ReactNode } from "react";
import type { Dec } from "@/core/model/decimal";
import { advanceTax, type AdvanceTaxEstimate } from "@/core/tax";
import { Badge, Button, Card, Table, Td, Th } from "@/ui/primitives";
import { fmtDate, fmtMoney } from "@/ui/format";
import { t, type StringKey } from "@/strings";
import { exactPercent, financialYear, money } from "@/strings/format";
import { reasonText } from "./reasons";
import type { TaxPanelProps } from "./TaxPage";
import {
  actText,
  advanceCaveatText,
  advanceCodeText,
  amountsAre,
  dueTexts,
  instalmentRows,
  nextText,
  noteCaveats,
  otherCodes,
  sectionTexts,
  soFarRows,
  tdsKindsText,
  type AmountsAre,
  type InstalmentRow,
  type SoFarRow,
} from "./advanceView";

const LABEL = "text-xs font-medium text-neutral-600 dark:text-neutral-400";
const HINT = "text-[11px] text-neutral-500";
const WARN = "text-xs text-amber-700 dark:text-amber-400";

const SO_FAR_KEY: Record<SoFarRow["what"], StringKey> = { gains: "tax.advance.soFar.gains", interest: "tax.advance.soFar.interest", dividends: "tax.advance.soFar.dividends" };
const STATE_KEY: Record<InstalmentRow["state"], StringKey> = { passed: "tax.advance.instalments.passed", next: "tax.advance.instalments.next", coming: "tax.advance.instalments.coming" };

/** Advance tax on investment income only: the tax so far, whether any is due, the instalments, and the payments counted. */
export function AdvancePanel({ tax, go }: TaxPanelProps) {
  const e = useMemo(
    () => advanceTax(tax.analytics, tax.today, tax.settings, { links: tax.links, fmv2018: tax.options.fmv2018, report: tax.report, income: tax.income }),
    [tax.analytics, tax.today, tax.settings, tax.links, tax.options.fmv2018, tax.report, tax.income],
  );
  const { ctx } = tax.analytics;
  const accountOf = (accountId: string): string => {
    const a = ctx.accounts.get(accountId);
    return a ? `${a.institution} · ${a.name}` : accountId;
  };
  const year = financialYear(e.fy);
  const are = amountsAre(e);
  const next = nextText(e);
  const tdsKinds = tdsKindsText(e);
  const reasons = [...new Set<string>([...(e.gains.settlement?.reasons ?? []), ...e.incomeReasons])];
  const setSlab = (
    <Button size="sm" onClick={() => go("settings")}>
      {t("tax.advance.soFar.setSlab")}
    </Button>
  );
  /** A tax total: the figure, "At least" before it when tax at the slab rate is missing from it. */
  const total = (v: Dec): string => (e.complete ? fmtMoney(v) : t("tax.advance.soFar.atLeast", { amount: fmtMoney(v) }));

  return (
    <>
      <div role="note" className="mb-4 rounded-lg border-2 border-amber-400 bg-amber-50 px-4 py-3 dark:border-amber-600 dark:bg-amber-950">
        <div className="text-base font-semibold text-amber-900 dark:text-amber-200">{t("tax.advance.scope.title")}</div>
        <div className="mt-1 text-sm text-amber-900 dark:text-amber-200">{t("tax.advance.scope.body")}</div>
      </div>

      <Card className="mb-4 p-4">
        <div className={`mb-2 ${LABEL}`}>{t("tax.advance.soFar.title", { year, day: e.day })}</div>
        <Table>
          <thead>
            <tr>
              <Th>{t("tax.advance.soFar.what")}</Th>
              <Th right>{t("terms.amount")}</Th>
              <Th right>{t("tax.advance.soFar.tax")}</Th>
            </tr>
          </thead>
          <tbody>
            {soFarRows(e).map((row) => (
              <tr key={row.what}>
                <Td>{t(SO_FAR_KEY[row.what])}</Td>
                <Td right>{fmtMoney(row.amount)}</Td>
                <Td right>
                  {row.tax === null ? <span className={WARN}>{t("tax.advance.soFar.needsSlab")}</span> : fmtMoney(row.tax)}
                  {!row.slabLeftOut.isZero() && <div className={WARN}>{t("tax.advance.soFar.gainsSlab", { amount: money(row.slabLeftOut) })}</div>}
                </Td>
              </tr>
            ))}
            <tr>
              <Td>{t("tax.advance.soFar.before")}</Td>
              <Td />
              <Td right>{total(e.taxBeforeTds)}</Td>
            </tr>
            <tr>
              <Td>
                <div>{t("tax.advance.soFar.tds")}</div>
                {tdsKinds !== null && <div className={HINT}>{tdsKinds}</div>}
              </Td>
              <Td />
              <Td right>{fmtMoney(e.tds.total)}</Td>
            </tr>
            <tr>
              <Td className="font-medium">{t("tax.advance.soFar.after")}</Td>
              <Td />
              <Td right className="font-medium">
                {/* a floor that TDS has taken to nothing says nothing: the figure waits for the slab rate */}
                {!e.complete && e.taxAfterTds.isZero() ? <span className={`font-normal ${WARN}`}>{t("tax.advance.soFar.needsSlab")}</span> : total(e.taxAfterTds)}
              </Td>
            </tr>
          </tbody>
        </Table>
        {!e.complete && (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <span className={WARN}>{t("tax.advance.soFar.slabNote")}</span>
            {setSlab}
          </div>
        )}
        <div className="mt-2 flex flex-col gap-0.5 text-xs text-neutral-500">
          <span>{t("tax.advance.soFar.included")}</span>
          {e.complete && e.tds.total.gt(e.taxBeforeTds) && <span>{t("tax.advance.soFar.notBelowZero")}</span>}
          {!e.foreignTaxWithheld.isZero() && <span>{t("tax.advance.soFar.foreignTax", { amount: money(e.foreignTaxWithheld) })}</span>}
        </div>
      </Card>

      <Card className="mb-4 p-4">
        <div className="flex flex-col gap-1 text-sm">
          {dueTexts(e).map((line) => (
            <p key={line}>{line}</p>
          ))}
        </div>
        {are === "unknown" && e.threshold !== null && <div className="mt-2">{setSlab}</div>}
        {next !== null && <div className="mt-3 text-lg font-semibold">{next}</div>}
      </Card>

      {e.instalments.length > 0 && (
        <Card className="mb-4 p-4">
          <div className={`mb-2 ${LABEL}`}>{t("tax.advance.instalments.title")}</div>
          {e.oneInstalment && <p className="mb-2 text-sm">{t("tax.advance.instalments.oneInstalment")}</p>}
          {are === "floor" && <p className={`mb-2 ${WARN}`}>{t("tax.advance.instalments.floor")}</p>}
          {are === "unknown" && <p className={`mb-2 ${WARN}`}>{t("tax.advance.instalments.unknown")}</p>}
          <Instalments e={e} are={are} />
          <div className="mt-2 flex flex-col gap-0.5 text-xs text-neutral-500">
            <span>{t("tax.advance.instalments.yearEndNote")}</span>
            {(are === "known" || are === "floor") && !e.lateInterest.isZero() && <span>{t("tax.advance.instalments.lateTotal", { amount: money(e.lateInterest) })}</span>}
          </div>
        </Card>
      )}

      <Card className="mb-4 p-4">
        <div className={`mb-2 ${LABEL}`}>{t("tax.advance.payments.title")}</div>
        {e.paid.payments.length === 0 ? (
          <div className="text-sm text-neutral-500">{t("tax.advance.payments.none", { year, day: e.day })}</div>
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>{t("terms.date")}</Th>
                <Th>{t("terms.account")}</Th>
                <Th right>{t("terms.amount")}</Th>
              </tr>
            </thead>
            <tbody>
              {e.paid.payments.map((p) => (
                <tr key={p.txnId}>
                  <Td className="whitespace-nowrap">{fmtDate(p.date)}</Td>
                  <Td>{accountOf(p.accountId)}</Td>
                  <Td right>{fmtMoney(p.amount)}</Td>
                </tr>
              ))}
              <tr>
                <Td className="font-medium">{t("tax.advance.payments.total")}</Td>
                <Td />
                <Td right className="font-medium">
                  {fmtMoney(e.paid.total)}
                </Td>
              </tr>
            </tbody>
          </Table>
        )}
        <p className="mt-2 text-xs text-neutral-500">{advanceCaveatText("payments_taken_as_advance_tax", e)}</p>
      </Card>

      <Card className="mb-4 p-4">
        <div className={`mb-2 ${LABEL}`}>{t("tax.advance.notes.title")}</div>
        <ul className="flex list-disc flex-col gap-1 pl-5 text-sm">
          {otherCodes(e).map((code) => (
            <li key={code} className="text-amber-700 dark:text-amber-400">
              {advanceCodeText(code, e)}
            </li>
          ))}
          {noteCaveats(e).map((c) => (
            <li key={c}>{advanceCaveatText(c, e)}</li>
          ))}
        </ul>
        {reasons.length > 0 && (
          <>
            <div className={`mb-1 mt-3 ${LABEL}`}>{t("tax.advance.notes.notSure")}</div>
            <ul className="flex list-disc flex-col gap-1 pl-5 text-sm text-amber-700 dark:text-amber-400">
              {reasons.map((code) => (
                <li key={code}>{reasonText(code)}</li>
              ))}
            </ul>
          </>
        )}
        <div className={`mt-3 ${HINT}`}>
          <span className="font-medium">{t("tax.advance.sections.title", { act: actText(e) })}</span>
          <ul className="mt-0.5 flex flex-wrap gap-x-3 gap-y-0.5">
            {sectionTexts(e).map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </div>
      </Card>
    </>
  );
}

/** The instalments and the year's end: what is due by each day, what was paid by then, and what is short. */
function Instalments({ e, are }: { e: AdvanceTaxEstimate; are: AmountsAre }) {
  const none = t("terms.format.none");
  const nil = <span className="text-neutral-500">{t("tax.advance.instalments.nil")}</span>;
  /** An amount that depends on the tax counted: the figure, nil when nothing is due, a dash when it cannot be known yet. */
  const amount = (v: Dec): ReactNode => (are === "unknown" ? none : are === "nil" || v.isZero() ? nil : fmtMoney(v));
  return (
    <Table>
      <thead>
        <tr>
          <Th>{t("tax.advance.instalments.due")}</Th>
          <Th right>{t("tax.advance.instalments.share")}</Th>
          <Th right>{t("tax.advance.instalments.amountDue")}</Th>
          <Th right>{t("tax.advance.instalments.paid")}</Th>
          <Th right>{t("tax.advance.instalments.short")}</Th>
          <Th right>{t("tax.advance.instalments.late")}</Th>
        </tr>
      </thead>
      <tbody>
        {instalmentRows(e).map((i) => (
          <tr key={`${i.kind}|${i.due}`} className={i.state === "passed" ? "text-neutral-500" : ""}>
            <Td>
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="whitespace-nowrap font-medium">{fmtDate(i.due)}</span>
                <Badge tone={i.state === "next" ? "blue" : "neutral"}>{t(STATE_KEY[i.state])}</Badge>
                {i.kind === "year_end" && <Badge>{t("tax.advance.instalments.yearEnd")}</Badge>}
              </div>
            </Td>
            <Td right>
              {exactPercent(i.percent)}
              {(are === "known" || are === "floor") && <div className={HINT}>{t("tax.advance.instalments.ofTax", { amount: money(i.taxCounted) })}</div>}
            </Td>
            <Td right>{amount(i.amountDue)}</Td>
            <Td right>{i.paid.isZero() ? nil : fmtMoney(i.paid)}</Td>
            <Td right className={are !== "unknown" && are !== "nil" && i.shortfall.gt(0) ? "font-medium" : ""}>
              {amount(i.shortfall)}
            </Td>
            <Td right>
              {i.lateInterest === null || are === "unknown" ? none : are === "nil" || i.lateInterest.isZero() ? nil : fmtMoney(i.lateInterest)}
              {i.withinSafeMargin && <div className={HINT}>{t("tax.advance.instalments.withinMargin")}</div>}
            </Td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}
