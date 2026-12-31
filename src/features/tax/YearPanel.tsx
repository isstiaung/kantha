import { Fragment, useMemo, type ReactNode } from "react";
import { D, ZERO, type Dec } from "@/core/model/decimal";
import { TDS_KINDS, type IncomeYear, type TaxLine, type TaxYear } from "@/core/tax";
import { Badge, Button, Card, EmptyState, Select, SortTh, Table, Td, Th, sortRows, type SortState } from "@/ui/primitives";
import { fmtDate, fmtMoney } from "@/ui/format";
import { t } from "@/strings";
import { days, exactPercent, financialYear, list, money, quantity } from "@/strings/format";
import type { TaxPanelProps } from "./TaxPage";
import type { TaxData } from "./useTax";
import { reasonText } from "./reasons";
import { OnRecordSection } from "./OnRecordSection";
import { useNames, type Names } from "./yearNames";
import {
  GAIN_NOTES,
  bucketKeyText,
  bucketText,
  classText,
  defaultYear,
  estimateParts,
  fundsToClass,
  gainsByHolding,
  isDust,
  lineRuleText,
  lineSaleValue,
  lossRows,
  needItems,
  notCapitalGroups,
  notCapitalText,
  sectionOf,
  setOffSteps,
  setOffText,
  shownBuckets,
  termText,
  unsureItems,
  yearsNewestFirst,
  type HoldingGains,
} from "./year";
import { useViewState } from "@/app/viewState";

/** A number of things, grouped as the app groups numbers. */
const count = (n: number): string => quantity(D(n));

/** Whole rupees in a column, a loss in red; with `paise`, to the paisa. In whole rupees, less than a rupee either way is nothing. */
function Rupees({ value, signed = false, paise = false }: { value: Dec; signed?: boolean; paise?: boolean }) {
  if (paise) return <span className={signed && value.lt(0) ? "text-red-700 dark:text-red-400" : ""}>{fmtMoney(value, "INR", 2)}</span>;
  return <span className={signed && value.lt(0) && !isDust(value) ? "text-red-700 dark:text-red-400" : ""}>{fmtMoney(isDust(value) ? ZERO : value, "INR", 0)}</span>;
}

function Section({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <Card className="mb-4 p-4">
      <div className="mb-2">
        <h2 className="text-sm font-semibold">{title}</h2>
        {note && <p className="mt-0.5 text-xs text-neutral-500">{note}</p>}
      </div>
      {children}
    </Card>
  );
}

const Quiet = ({ children }: { children: ReactNode }) => <div className="text-sm text-neutral-500">{children}</div>;
const Note = ({ children }: { children: ReactNode }) => <p className="mt-2 text-xs text-neutral-600 dark:text-neutral-400">{children}</p>;

export function YearPanel({ tax, go }: TaxPanelProps) {
  // a year the statements have nothing in is still listed when a tax document is about it
  const years = useMemo(() => yearsNewestFirst(tax.report, tax.income, { years: tax.docs }), [tax.report, tax.income, tax.docs]);
  const [picked, setPicked] = useViewState<number | null>("year.picked", null);
  const names = useNames(tax);
  const fy = picked !== null && years.includes(picked) ? picked : defaultYear(years, tax.today);
  if (fy === null) return <EmptyState title={t("tax.year.none.title")} hint={t("tax.year.none.hint")} />;
  const year = tax.report.years.find((y) => y.fy === fy) ?? null;
  const income = tax.income.years.find((y) => y.fy === fy) ?? null;

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center gap-3">
        <Select aria-label={t("tax.year.pick")} className="w-40" value={fy} onChange={(e) => setPicked(Number(e.target.value))}>
          {years.map((y) => (
            <option key={y} value={y}>
              {financialYear(y)}
            </option>
          ))}
        </Select>
        <span className="text-xs text-neutral-500">{days(`${fy}-04-01`, `${fy + 1}-03-31`)}</span>
        <Badge tone="amber">{t("tax.year.estimateBadge")}</Badge>
      </div>

      {year ? (
        <>
          <GainsSection year={year} go={go} />
          {shownBuckets(year).length > 0 && <EstimateSection year={year} tax={tax} go={go} />}
          <SetOffSection year={year} go={go} />
          {/* keyed by the year, so a holding opened in one year is not left open in another */}
          <HoldingsSection key={fy} year={year} names={names} />
          <NotCapitalSection year={year} />
        </>
      ) : (
        <Section title={t("tax.year.gains.title")}>
          <Quiet>{t("tax.year.gains.empty")}</Quiet>
        </Section>
      )}
      <IncomeSections income={income} names={names} />
      <OnRecordSection key={`onRecord|${fy}`} tax={tax} fy={fy} year={year} income={income} names={names} />
      <UnsureSection year={year} income={income} names={names} go={go} />
      <Section title={t("tax.year.assumptions.title")}>
        <ul className="list-disc space-y-0.5 pl-5 text-xs text-neutral-600 dark:text-neutral-400">
          {[...tax.report.assumptions, ...tax.income.assumptions].map((code) => (
            <li key={code}>{reasonText(code)}</li>
          ))}
        </ul>
      </Section>
    </>
  );
}

// -- capital gains by kind ----------------------------------------------------------------------------------------------------

function GainsSection({ year, go }: { year: TaxYear; go: TaxPanelProps["go"] }) {
  const empty = year.lines.length === 0;
  const buckets = shownBuckets(year);
  return (
    <Section title={t("tax.year.gains.title")} note={t("tax.year.gains.note")}>
      {empty ? (
        <Quiet>{t("tax.year.gains.empty")}</Quiet>
      ) : (
        <>
          {buckets.length > 0 && (
            <Table>
              <thead>
                <tr>
                  <Th>{t("tax.year.gains.kind")}</Th>
                  <Th right>{t("tax.year.gains.gains")}</Th>
                  <Th right>{t("tax.year.gains.losses")}</Th>
                  <Th right>{t("tax.year.gains.setOff")}</Th>
                  <Th right>{t("tax.year.gains.broughtForward")}</Th>
                  <Th right>{t("tax.year.gains.exemption")}</Th>
                  <Th right>{t("tax.year.gains.taxable")}</Th>
                  <Th right>{t("tax.year.gains.tax")}</Th>
                </tr>
              </thead>
              <tbody>
                {buckets.map((b) => (
                  <tr key={b.key}>
                    <Td>{bucketText(b, year.fy)}</Td>
                    <Td right>
                      <Rupees value={b.gains} />
                    </Td>
                    <Td right>
                      <Rupees value={b.losses} />
                    </Td>
                    <Td right>
                      <Rupees value={b.setOffCurrent} />
                    </Td>
                    <Td right>
                      <Rupees value={b.setOffCarried} />
                    </Td>
                    <Td right>
                      <Rupees value={b.exemption} />
                    </Td>
                    <Td right className="font-medium">
                      <Rupees value={b.taxable} />
                    </Td>
                    <Td right>
                      {b.tax !== null ? (
                        <Rupees value={b.tax} />
                      ) : isDust(b.taxable) ? (
                        <Rupees value={b.taxable} />
                      ) : (
                        <button type="button" className="text-xs text-amber-700 underline underline-offset-2 dark:text-amber-400" onClick={() => go("settings")}>
                          {t("tax.year.gains.needsSlab")}
                        </button>
                      )}
                    </Td>
                  </tr>
                ))}
              </tbody>
            </Table>
          )}
          {GAIN_NOTES.map(({ id, text }) => ({ id, said: text(year) })).map(({ id, said }) => said !== null && <Note key={id}>{said}</Note>)}

          <h3 className="mb-1 mt-4 text-xs font-medium text-neutral-600 dark:text-neutral-400">{t("tax.year.byClass.title")}</h3>
          <Table>
            <thead>
              <tr>
                <Th>{t("tax.year.byClass.asset")}</Th>
                <Th>{t("tax.year.byClass.term")}</Th>
                <Th right>{t("tax.year.byClass.lots")}</Th>
                <Th right>{t("tax.year.byClass.saleValue")}</Th>
                <Th right>{t("tax.year.byClass.cost")}</Th>
                <Th right>{t("tax.year.byClass.gain")}</Th>
                <Th right>{t("tax.year.byClass.gainForTax")}</Th>
              </tr>
            </thead>
            <tbody>
              {year.byClass.map((c) => (
                <tr key={`${c.taxClass}|${c.term}`}>
                  <Td>{classText(c.taxClass)}</Td>
                  <Td>{termText(c.term)}</Td>
                  <Td right>{count(c.lines)}</Td>
                  <Td right>
                    <Rupees value={c.proceeds} />
                  </Td>
                  <Td right>
                    <Rupees value={c.cost} />
                  </Td>
                  <Td right>
                    <Rupees value={c.gain} signed />
                  </Td>
                  <Td right className="font-medium">
                    <Rupees value={c.gainForTax} signed />
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </>
      )}
    </Section>
  );
}

// -- the estimate -------------------------------------------------------------------------------------------------------------

function EstimateSection({ year, tax, go }: { year: TaxYear; tax: TaxData; go: TaxPanelProps["go"] }) {
  const e = year.estimate;
  const parts = estimateParts(year);
  const surchargeRate = tax.settings.surchargeRate;
  // gains taxed at the slab rate get their two lines only when there are any
  const slab = !isDust(parts.slabTaxable);
  const row = (label: ReactNode, value: ReactNode, strong = false) => (
    <tr className={strong ? "font-medium" : ""}>
      <Td>{label}</Td>
      <Td right>{value}</Td>
    </tr>
  );
  return (
    <Section title={t("tax.year.estimate.title")} note={t("tax.year.estimate.note")}>
      <div className="max-w-2xl">
        <Table>
          <tbody>
            {row(t("tax.year.estimate.flat"), <Rupees value={parts.flatTax} />)}
            {slab && row(t("tax.year.estimate.slabTaxable"), <Rupees value={parts.slabTaxable} />)}
            {slab &&
              (parts.slabTax !== null && e.slabRate !== null
                ? row(t("tax.year.estimate.slabTax", { rate: exactPercent(e.slabRate) }), <Rupees value={parts.slabTax} />)
                : row(
                    t("tax.year.estimate.slabMissing"),
                    <Button size="sm" onClick={() => go("settings")}>
                      {t("tax.year.estimate.setSlab")}
                    </Button>,
                  ))}
            {row(surchargeRate.isZero() ? t("tax.year.estimate.surchargeNone") : t("tax.year.estimate.surcharge", { rate: exactPercent(surchargeRate) }), <Rupees value={e.surcharge} />)}
            {row(e.cessPercent === null ? t("tax.year.estimate.cessNone") : t("tax.year.estimate.cess", { rate: exactPercent(e.cessPercent) }), <Rupees value={e.cess} />)}
            {row(e.complete ? t("tax.year.estimate.total") : t("tax.year.estimate.totalIncomplete"), <Rupees value={e.total} />, true)}
          </tbody>
        </Table>
      </div>
    </Section>
  );
}

// -- set-off, the yearly exemption, losses carried ----------------------------------------------------------------------------

function SetOffSection({ year, go }: { year: TaxYear; go: TaxPanelProps["go"] }) {
  const steps = setOffSteps(year);
  const losses = lossRows(year);
  const ex = year.exemption;
  const parts = ex.split.filter((p) => !isDust(p.amount));
  return (
    <Section title={t("tax.year.setOff.title")}>
      {steps.length === 0 ? (
        <Quiet>{t("tax.year.setOff.none")}</Quiet>
      ) : (
        <ol className="list-decimal space-y-0.5 pl-5 text-sm">
          {steps.map((s, i) => (
            <li key={i}>{setOffText(s, year.fy)}</li>
          ))}
        </ol>
      )}

      <div className="mt-3 text-sm">
        {ex.limit === null ? (
          <span className="text-neutral-500">{t("tax.year.exemption.none")}</span>
        ) : (
          <>
            {t("tax.year.exemption.used", { section: sectionOf("112A", year.fy) ?? "", used: money(ex.used), limit: money(ex.limit), left: money(ex.limit.minus(ex.used)) })}{" "}
            {parts.length > 1 && parts.map((p) => t("tax.year.exemption.part", { amount: money(p.amount), gains: bucketKeyText(p.bucket, year.fy) })).join(" ")}{" "}
            {!ex.sure && <Badge tone="amber">{t("tax.year.notSure")}</Badge>}
          </>
        )}
      </div>

      <h3 className="mb-1 mt-4 text-xs font-medium text-neutral-600 dark:text-neutral-400">{t("tax.year.losses.title")}</h3>
      {losses.length === 0 ? (
        <Quiet>{t("tax.year.losses.none")}</Quiet>
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>{t("tax.year.losses.of")}</Th>
              <Th>{t("tax.year.byClass.term")}</Th>
              <Th right>{t("tax.year.losses.broughtIn")}</Th>
              <Th right>{t("tax.year.losses.used")}</Th>
              <Th right>{t("tax.year.losses.lapsed")}</Th>
              <Th right>{t("tax.year.losses.arose")}</Th>
              <Th right>{t("tax.year.losses.carriedOut")}</Th>
            </tr>
          </thead>
          <tbody>
            {losses.map((l) => (
              <tr key={`${l.fy}|${l.term}`}>
                <Td>{financialYear(l.fy)}</Td>
                <Td>{termText(l.term)}</Td>
                <Td right>
                  <Rupees value={l.broughtIn} />
                </Td>
                <Td right>
                  <Rupees value={l.used} />
                </Td>
                <Td right>
                  <Rupees value={l.lapsed} />
                </Td>
                <Td right>
                  <Rupees value={l.arose} />
                </Td>
                <Td right className="font-medium">
                  <Rupees value={l.carriedOut} />
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-neutral-600 dark:text-neutral-400">
        <span>{year.losses.asFiled ? t("tax.year.losses.asFiled") : t("tax.year.losses.asWorkedOut")}</span>
        <Button size="sm" variant="ghost" onClick={() => go("settings")}>
          {t("tax.year.losses.enter")}
        </Button>
      </div>
    </Section>
  );
}

// -- gains by holding ---------------------------------------------------------------------------------------------------------

type HoldingCol = "name" | "asset" | "lots" | "short" | "long" | "gainForTax" | "gain";

function HoldingsSection({ year, names }: { year: TaxYear; names: Names }) {
  const holdings = useMemo(() => gainsByHolding(year.lines), [year.lines]);
  const [sort, setSort] = useViewState<SortState<HoldingCol> | null>("year.holdings.sort", null);
  const [open, setOpen] = useViewState<string | null>("year.holdings.open", null);
  // as worked out (largest gain or loss first) until a column is chosen
  const rows = useMemo(() => {
    if (!sort) return holdings;
    return sortRows(holdings, sort, (h, by) => {
      switch (by) {
        case "name":
          return names.instrument(h.instrumentId);
        case "asset":
          return classText(h.taxClass);
        case "lots":
          return h.lines.length;
        case "short":
          return h.short;
        case "long":
          return h.long;
        case "gainForTax":
          return h.gainForTax;
        case "gain":
          return h.gain;
      }
    });
  }, [holdings, sort, names]);
  if (holdings.length === 0) return null;
  const shown: SortState<HoldingCol> = sort ?? { by: "gainForTax", dir: "desc" };
  const th = (col: HoldingCol, label: string, right = false) => (
    <SortTh col={col} sort={shown} onSort={setSort} right={right} defaultDir={right ? "desc" : "asc"}>
      {label}
    </SortTh>
  );
  return (
    <Section title={t("tax.year.holdings.title")} note={t("tax.year.holdings.note")}>
      <Table>
        <thead>
          <tr>
            {th("name", t("terms.holding"))}
            {th("asset", t("tax.year.byClass.asset"))}
            {th("lots", t("tax.year.byClass.lots"), true)}
            {th("short", t("tax.year.term.short"), true)}
            {th("long", t("tax.year.term.long"), true)}
            {th("gainForTax", t("tax.year.byClass.gainForTax"), true)}
            {th("gain", t("tax.year.holdings.gain"), true)}
          </tr>
        </thead>
        <tbody>
          {rows.map((h) => (
            <Fragment key={h.id}>
              <tr>
                <Td>
                  <button type="button" aria-expanded={open === h.id} className="text-left underline decoration-neutral-300 underline-offset-2 hover:decoration-current" onClick={() => setOpen(open === h.id ? null : h.id)}>
                    {names.instrument(h.instrumentId)}
                  </button>
                  <span className="ml-2 inline-flex flex-wrap gap-1 align-middle">
                    {h.unsure > 0 && <Badge tone="amber">{t("tax.year.holdings.notSure", { count: h.unsure })}</Badge>}
                    {!isDust(h.taxFree) && <Badge>{t("tax.year.holdings.taxFree", { amount: money(h.taxFree) })}</Badge>}
                  </span>
                </Td>
                <Td>{classText(h.taxClass)}</Td>
                <Td right>{count(h.lines.length)}</Td>
                <Td right>{h.lines.some((l) => l.term === "short") ? <Rupees value={h.short} signed /> : null}</Td>
                <Td right>{h.lines.some((l) => l.term === "long") ? <Rupees value={h.long} signed /> : null}</Td>
                <Td right className="font-medium">
                  <Rupees value={h.gainForTax} signed />
                </Td>
                <Td right>
                  <Rupees value={h.gain} signed />
                </Td>
              </tr>
              {open === h.id && (
                <tr>
                  <Td colSpan={7} className="bg-neutral-50 dark:bg-neutral-950">
                    <HoldingLines holding={h} />
                  </Td>
                </tr>
              )}
            </Fragment>
          ))}
        </tbody>
      </Table>
    </Section>
  );
}

function costWhy(l: TaxLine): string | null {
  if (l.costForTax === null) return null;
  return l.costBasis === "fmv_2018" ? t("tax.year.line.costFmv") : l.costBasis === "indexed" ? t("tax.year.line.costIndexed") : null;
}

/** The lots of one holding: rendered only while the holding is open. */
export function HoldingLines({ holding }: { holding: HoldingGains }) {
  return (
    <div className="py-1">
      {/* why a lot is not sure is said once for the holding, not on each of what may be a hundred lots */}
      {holding.reasons.length > 0 && (
        <ul className="mb-1 space-y-0.5 px-2 text-[11px] text-amber-700 dark:text-amber-400">
          {holding.reasons.map((code) => (
            <li key={code}>{t("tax.year.line.notSure", { why: reasonText(code) })}</li>
          ))}
        </ul>
      )}
      <table className="w-full text-xs">
        <thead>
          <tr className="text-neutral-500">
            <th className="px-2 py-1 text-left font-medium">{t("tax.year.line.sold")}</th>
            <th className="px-2 py-1 text-left font-medium">{t("tax.year.line.bought")}</th>
            <th className="px-2 py-1 text-right font-medium">{t("terms.quantity")}</th>
            <th className="px-2 py-1 text-right font-medium">{t("tax.year.byClass.saleValue")}</th>
            <th className="px-2 py-1 text-right font-medium">{t("tax.year.byClass.cost")}</th>
            <th className="px-2 py-1 text-right font-medium">{t("tax.year.line.costForTax")}</th>
            <th className="px-2 py-1 text-right font-medium">{t("tax.year.byClass.gainForTax")}</th>
            <th className="px-2 py-1 text-left font-medium">{t("tax.year.byClass.term")}</th>
            <th className="px-2 py-1 text-left font-medium">{t("tax.year.line.rule")}</th>
          </tr>
        </thead>
        <tbody>
          {holding.lines.map((l, i) => {
            const why = costWhy(l);
            return (
              <tr key={`${l.saleTxnId}|${l.acquiredTxnId ?? ""}|${i}`}>
                <td className="num px-2 py-0.5">{fmtDate(l.sold)}</td>
                <td className="num px-2 py-0.5">{l.acquired === null ? t("tax.year.line.noPurchase") : fmtDate(l.acquired)}</td>
                <td className="num px-2 py-0.5 text-right">{quantity(l.units, 4)}</td>
                <td className="num px-2 py-0.5 text-right">
                  <Rupees value={lineSaleValue(l)} paise />
                </td>
                <td className="num px-2 py-0.5 text-right">
                  <Rupees value={l.cost} paise />
                </td>
                <td className="num px-2 py-0.5 text-right">
                  {l.costForTax === null ? (
                    t("terms.format.none")
                  ) : (
                    <>
                      <Rupees value={l.costForTax} paise />
                      {why && <div className="text-[11px] text-neutral-500">{why}</div>}
                    </>
                  )}
                </td>
                <td className="num px-2 py-0.5 text-right font-medium">
                  <Rupees value={l.gainForTax} signed paise />
                </td>
                <td className="px-2 py-0.5">{termText(l.term)}</td>
                <td className="px-2 py-0.5">
                  {lineRuleText(l)}
                  {l.reasons.length > 0 && (
                    <span className="ml-1.5" title={l.reasons.map(reasonText).join(" ")}>
                      <Badge tone="amber">{t("tax.year.notSure")}</Badge>
                    </span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

// -- not capital gains, and the reconciliation to Returns ---------------------------------------------------------------------

function NotCapitalSection({ year }: { year: TaxYear }) {
  const groups = notCapitalGroups(year.notCapital);
  const r = year.reconciliation;
  if (groups.length === 0 && year.lines.length === 0) return null;
  const values = { lines: money(r.lines), other: money(r.notCapital), realised: money(r.realised), year: financialYear(year.fy), difference: money(r.difference.abs()) };
  return (
    <Section title={t("tax.year.notCapital.title")} note={t("tax.year.notCapital.note")}>
      {groups.length === 0 ? (
        <Quiet>{t("tax.year.notCapital.none")}</Quiet>
      ) : (
        <div className="max-w-3xl">
          <Table>
            <thead>
              <tr>
                <Th>{t("tax.year.notCapital.what")}</Th>
                <Th right>{t("tax.year.notCapital.sales")}</Th>
                <Th right>{t("terms.amount")}</Th>
              </tr>
            </thead>
            <tbody>
              {groups.map((g) => (
                <tr key={g.kind}>
                  <Td>{notCapitalText(g.kind)}</Td>
                  <Td right>{count(g.sales)}</Td>
                  <Td right>
                    <Rupees value={g.amount} signed />
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </div>
      )}
      <Note>{isDust(r.difference) ? t("tax.year.reconcile.agree", { ...values }) : t("tax.year.reconcile.differ", { ...values })}</Note>
    </Section>
  );
}

// -- income other than gains --------------------------------------------------------------------------------------------------

function IncomeSections({ income, names }: { income: IncomeYear | null; names: Names }) {
  if (!income) {
    return (
      <Section title={t("tax.year.interest.title")}>
        <Quiet>{t("tax.year.income.none")}</Quiet>
      </Section>
    );
  }
  const { interest, dividends, tds, taxPaid } = income;
  const payerName = (p: { instrumentId: string | null; accountId: string }) => (p.instrumentId !== null ? names.instrument(p.instrumentId) : names.account(p.accountId));
  const anyDividend = !isDust(dividends.indian) || !isDust(dividends.foreign);
  const tdsTotal = interest.payers.reduce((acc, p) => acc.plus(p.tds), ZERO);
  return (
    <>
      <Section title={t("tax.year.interest.title")} note={t("tax.year.interest.note")}>
        {interest.payers.length === 0 ? (
          <Quiet>{t("tax.year.interest.none")}</Quiet>
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>{t("tax.year.interest.payer")}</Th>
                <Th right>{t("tax.year.interest.amount")}</Th>
                <Th right>{t("tax.year.interest.tds")}</Th>
                <Th />
              </tr>
            </thead>
            <tbody>
              {interest.payers.map((p) => (
                <tr key={`${p.kind}|${p.instrumentId ?? p.accountId}`}>
                  <Td>{payerName(p)}</Td>
                  <Td right>
                    <Rupees value={p.amount} signed />
                  </Td>
                  <Td right>{p.tds.isZero() ? null : <Rupees value={p.tds} />}</Td>
                  <Td>
                    <div className="flex flex-wrap gap-1">
                      {!p.asReceived.isZero() && <Badge tone="amber">{p.asReceived.eq(p.amount) ? t("tax.year.interest.asReceivedAll") : t("tax.year.interest.asReceivedPart", { amount: money(p.asReceived) })}</Badge>}
                      {!p.atMaturity.isZero() && <Badge>{p.atMaturity.eq(p.amount) ? t("tax.year.interest.atMaturityAll") : t("tax.year.interest.atMaturityPart", { amount: money(p.atMaturity) })}</Badge>}
                      {p.foreign && <Badge>{t("tax.year.interest.foreign")}</Badge>}
                    </div>
                  </Td>
                </tr>
              ))}
              <tr className="font-medium">
                <Td>{t("terms.total")}</Td>
                <Td right>
                  <Rupees value={interest.total} signed />
                </Td>
                <Td right>
                  <Rupees value={tdsTotal} />
                </Td>
                <Td />
              </tr>
            </tbody>
          </Table>
        )}
        {!interest.asReceived.isZero() && <Note>{t("tax.year.interest.asReceivedNote", { amount: money(interest.asReceived), why: reasonText("interest_booked_as_received") })}</Note>}
        {!interest.atMaturity.isZero() && <Note>{reasonText("fd_interest_at_maturity")}</Note>}
        {!isDust(interest.retirement) && <Note>{t("tax.year.interest.retirement", { amount: money(interest.retirement) })}</Note>}
      </Section>

      <Section title={t("tax.year.dividends.title")} note={t("tax.year.dividends.note")}>
        {!anyDividend ? (
          <Quiet>{t("tax.year.dividends.none")}</Quiet>
        ) : (
          <div className="max-w-3xl">
            <Table>
              <thead>
                <tr>
                  <Th>{t("terms.period")}</Th>
                  <Th right>{t("tax.year.dividends.indian")}</Th>
                  <Th right>{t("tax.year.dividends.foreign")}</Th>
                </tr>
              </thead>
              <tbody>
                {dividends.periods.map((p) => (
                  <tr key={p.from}>
                    <Td className="num">{days(p.from, p.to)}</Td>
                    <Td right>
                      <Rupees value={p.indian} signed />
                    </Td>
                    <Td right>
                      <Rupees value={p.foreign} signed />
                    </Td>
                  </tr>
                ))}
                <tr className="font-medium">
                  <Td>{t("terms.total")}</Td>
                  <Td right>
                    <Rupees value={dividends.indian} signed />
                  </Td>
                  <Td right>
                    <Rupees value={dividends.foreign} signed />
                  </Td>
                </tr>
              </tbody>
            </Table>
          </div>
        )}
        {!isDust(dividends.foreignTaxWithheld) && <Note>{t("tax.year.dividends.foreignTax", { amount: money(dividends.foreignTaxWithheld) })}</Note>}
        {!isDust(dividends.exemptBefore2020) && <Note>{t("tax.year.dividends.exempt", { amount: money(dividends.exemptBefore2020) })}</Note>}
      </Section>

      <Section title={t("tax.year.tds.title")} note={t("tax.year.tds.note")}>
        {tds.byPayer.length === 0 ? (
          <Quiet>{t("tax.year.tds.none")}</Quiet>
        ) : (
          <div className="max-w-3xl">
            <Table>
              <thead>
                <tr>
                  <Th>{t("tax.year.tds.on")}</Th>
                  <Th>{t("tax.year.tds.by")}</Th>
                  <Th right>{t("terms.amount")}</Th>
                </tr>
              </thead>
              <tbody>
                {TDS_KINDS.filter((kind) => tds.byPayer.some((p) => p.kind === kind)).map((kind) => (
                  <Fragment key={kind}>
                    {tds.byPayer
                      .filter((p) => p.kind === kind)
                      .map((p) => (
                        <tr key={`${kind}|${p.instrumentId ?? p.accountId}`}>
                          <Td>{t(`tax.year.tds.kind.${kind}`)}</Td>
                          <Td>{payerName(p)}</Td>
                          <Td right>
                            <Rupees value={p.amount} />
                          </Td>
                        </tr>
                      ))}
                    <tr className="font-medium">
                      <Td colSpan={2}>{t("tax.year.tds.kindTotal", { what: t(`tax.year.tds.kind.${kind}`) })}</Td>
                      <Td right>
                        <Rupees value={tds.byKind[kind]} />
                      </Td>
                    </tr>
                  </Fragment>
                ))}
                <tr className="font-medium">
                  <Td colSpan={2}>{t("terms.total")}</Td>
                  <Td right>
                    <Rupees value={tds.total} />
                  </Td>
                </tr>
              </tbody>
            </Table>
          </div>
        )}
        {tds.unvalued > 0 && <Note>{t("tax.year.tds.unvalued", { count: tds.unvalued })}</Note>}
      </Section>

      <Section title={t("tax.year.taxPaid.title")} note={t("tax.year.taxPaid.note")}>
        {taxPaid.payments.length === 0 && isDust(taxPaid.incomeTaxRefunds) && isDust(taxPaid.gst) ? (
          <Quiet>{t("tax.year.taxPaid.none")}</Quiet>
        ) : (
          <div className="max-w-3xl">
            <Table>
              <tbody>
                {taxPaid.payments.map((p) => (
                  <tr key={p.txnId}>
                    <Td className="num">{fmtDate(p.date)}</Td>
                    <Td>{names.account(p.accountId)}</Td>
                    <Td right>
                      <Rupees value={p.amount} />
                    </Td>
                  </tr>
                ))}
                <tr className="font-medium">
                  <Td colSpan={2}>{t("tax.year.taxPaid.paid")}</Td>
                  <Td right>
                    <Rupees value={taxPaid.incomeTax} />
                  </Td>
                </tr>
                {!isDust(taxPaid.incomeTaxRefunds) && (
                  <tr>
                    <Td colSpan={2}>{t("tax.year.taxPaid.refunds")}</Td>
                    <Td right>
                      <Rupees value={taxPaid.incomeTaxRefunds} />
                    </Td>
                  </tr>
                )}
                {!isDust(taxPaid.gst) && (
                  <tr>
                    <Td colSpan={2}>{t("tax.year.taxPaid.gst")}</Td>
                    <Td right>
                      <Rupees value={taxPaid.gst} signed />
                    </Td>
                  </tr>
                )}
              </tbody>
            </Table>
          </div>
        )}
        {income.rewards.rows > 0 && <Note>{t("tax.year.rewards", { count: income.rewards.rows, amount: money(income.rewards.amount) })}</Note>}
      </Section>
    </>
  );
}

// -- not sure, and needed -----------------------------------------------------------------------------------------------------

function UnsureSection({ year, income, names, go }: { year: TaxYear | null; income: IncomeYear | null; names: Names; go: TaxPanelProps["go"] }) {
  const items = unsureItems(year, income);
  const needs = needItems(year?.needs ?? []);
  const funds = fundsToClass(year?.lines ?? []);
  return (
    <Section title={t("tax.year.unsure.title")} note={t("tax.year.unsure.note")}>
      {items.length === 0 ? (
        <Quiet>{t("tax.year.unsure.none")}</Quiet>
      ) : (
        <ul className="space-y-1.5 text-sm">
          {items.map((item) => (
            <li key={item.code} className="flex items-start gap-2">
              <span className="shrink-0">
                <Badge tone="amber">{item.lines > 0 ? t("tax.year.unsure.lots", { count: item.lines }) : t("tax.year.unsure.wholeYear")}</Badge>
              </span>
              <span>{reasonText(item.code)}</span>
            </li>
          ))}
        </ul>
      )}

      {(needs.length > 0 || funds.length > 0) && (
        <>
          <h3 className="mb-1 mt-4 text-xs font-medium text-neutral-600 dark:text-neutral-400">{t("tax.year.needed.title")}</h3>
          <ul className="space-y-2 text-sm">
            {needs.map((n) => (
              <li key={`${n.kind}|${n.instrumentId}`} className="flex items-start justify-between gap-3">
                <div>
                  <div className="font-medium">
                    {names.instrument(n.instrumentId)} <span className="font-normal text-neutral-500">{t("tax.year.unsure.lots", { count: n.lots })}</span>
                  </div>
                  <div className="text-xs text-neutral-600 dark:text-neutral-400">
                    {reasonText(n.kind)}
                    {n.indexYears.length > 0 && <> {t("tax.year.needed.indexYears", { years: list(n.indexYears.map(financialYear)) })}</>}
                  </div>
                </div>
                {n.fix === "schedule" && (
                  <Button size="sm" onClick={() => go("schedule")}>
                    {t("tax.year.needed.fixSchedule")}
                  </Button>
                )}
              </li>
            ))}
            {funds.map((f) => (
              <li key={`fund|${f.instrumentId}`} className="flex items-start justify-between gap-3">
                <div>
                  <div className="font-medium">
                    {names.instrument(f.instrumentId)} <span className="font-normal text-neutral-500">{t("tax.year.unsure.lots", { count: f.lines })}</span>
                  </div>
                  <div className="text-xs text-neutral-600 dark:text-neutral-400">{reasonText(f.code)}</div>
                </div>
                <Button size="sm" onClick={() => go("settings")}>
                  {t("tax.year.needed.fixSettings")}
                </Button>
              </li>
            ))}
          </ul>
        </>
      )}
    </Section>
  );
}
