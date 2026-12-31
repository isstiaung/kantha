// By year: the app's own figures beside the Income Tax Department's documents on record. One table: this app, on record
// (the TIS; the AIS for who reported it and for tax paid), as filed (the return), as computed (the intimation). A figure a
// column does not have is a dash that says why; a real difference is said in words under the row; what a row is made of, who
// reported it and why two figures may rightly differ open with the row. Nothing here changes a figure of the app.
import { Fragment, useMemo } from "react";
import { ZERO, type Dec } from "@/core/model/decimal";
import type { IncomeYear, TaxYear } from "@/core/tax";
import {
  COMPARE_COLUMNS,
  COMPARE_GROUPS,
  compareYear,
  type CompareCell,
  type CompareColumn,
  type CompareDifference,
  type CompareFact,
  type CompareNote,
  type ComparePart,
  type CompareRow,
  type DocOnRecord,
  type YearComparison,
} from "@/core/taxdocs/compare";
import { TAX_DOC_KINDS, type TaxDocKind } from "@/core/taxdocs/types";
import { Button, Card, Table, Td, Th } from "@/ui/primitives";
import { fmtMoney } from "@/ui/format";
import { t } from "@/strings";
import { financialYear, list, money } from "@/strings/format";
import type { TaxData } from "./useTax";
import type { Names } from "./yearNames";
import { useViewState } from "@/app/viewState";

const rupees = (v: Dec): string => fmtMoney(v.abs().lt(1) ? ZERO : v, "INR", 0);

/** The words for a reason two figures may differ by, or for what a figure is. */
export function compareReasonText(n: CompareNote): string {
  return t(`tax.onRecordText.reason.${n.code}`, { amount: n.amount ? money(n.amount) : "", count: n.count ?? 0, days: n.days ?? 0 });
}

function factText(f: CompareFact): string {
  if (f.code === "return_filing") return t("tax.onRecordText.fact.return_filing", { filing: t(`tax.onRecord.filing.${f.filing}`) });
  if (f.code === "regime") return t("tax.onRecordText.fact.regime", { regime: t(`tax.onRecord.regime.${f.regime}`) });
  return t(`tax.onRecordText.fact.${f.code}`);
}

/** A document that stands, in a few words: what it is and its own day. */
function docText(d: DocOnRecord): string {
  if (d.kind === "ais") return d.asOf ? t("tax.onRecord.doc.ais", { day: d.asOf }) : t("tax.onRecord.doc.aisUndated");
  if (d.kind === "tis") return d.asOf ? t("tax.onRecord.doc.tis", { day: d.asOf }) : t("tax.onRecord.doc.tisUndated");
  if (d.kind === "itr") {
    const form = d.form ?? t("tax.onRecord.doc.formUnknown");
    const filing = t(`tax.onRecord.filing.${d.filing ?? "original"}`);
    return d.asOf ? t("tax.onRecord.doc.itr", { form, filing, day: d.asOf }) : t("tax.onRecord.doc.itrUndated", { form, filing });
  }
  const section = d.form ?? "143(1)";
  return d.asOf ? t("tax.onRecord.doc.intimation", { section, day: d.asOf }) : t("tax.onRecord.doc.intimationUndated", { section });
}

const NONE_KEY = { ais: "tax.onRecord.doc.aisNone", tis: "tax.onRecord.doc.tisNone", itr: "tax.onRecord.doc.itrNone", intimation: "tax.onRecord.doc.intimationNone" } as const;

function DocsLine({ cmp }: { cmp: YearComparison }) {
  const have = TAX_DOC_KINDS.map((k) => cmp.docs[k]).filter((d): d is DocOnRecord => d !== null);
  const lack = TAX_DOC_KINDS.filter((k: TaxDocKind) => cmp.docs[k] === null);
  const earlier = have.reduce((n, d) => n + d.earlier, 0);
  return (
    <div className="mb-3 space-y-0.5 text-xs text-neutral-600 dark:text-neutral-400">
      <p>{t("tax.onRecord.doc.onRecord", { year: financialYear(cmp.fy), documents: list(have.map(docText)) })}</p>
      {lack.length > 0 && <p>{t("tax.onRecord.doc.missing", { documents: list(lack.map((k) => t(NONE_KEY[k]))) })}</p>}
      {earlier > 0 && <p>{t("tax.onRecord.doc.earlier", { count: earlier })}</p>}
      {cmp.facts.map((f) => (
        <p key={f.code}>{factText(f)}</p>
      ))}
    </div>
  );
}

function Cell({ cell }: { cell: CompareCell }) {
  if (cell.amount === null) {
    const why = cell.why === "no_document" ? t("tax.onRecordText.missing.no_document", { document: t(`tax.onRecord.document.${cell.wants ?? "itr"}`) }) : t(`tax.onRecordText.missing.${cell.why}`);
    return (
      <span className="cursor-help text-neutral-400" title={why} aria-label={why}>
        —
      </span>
    );
  }
  return (
    <>
      <span className={cell.otherFiling ? "text-neutral-500" : ""}>{rupees(cell.amount)}</span>
      {cell.accepted && <div className="text-xs text-neutral-500">{t("tax.onRecord.cell.accepted", { amount: money(cell.accepted) })}</div>}
      {cell.withUpdated && <div className="text-xs text-neutral-500">{t("tax.onRecord.cell.withUpdated", { amount: money(cell.withUpdated) })}</div>}
      {cell.otherFiling && <div className="text-xs text-neutral-500">{t("tax.onRecord.cell.otherFiling")}</div>}
      {cell.filedThen && <div className="text-xs text-neutral-500">{t("tax.onRecord.cell.filedThen", { amount: money(cell.filedThen) })}</div>}
    </>
  );
}

/** A difference in words: which figure is more or less than which, by how much. Rounding is not said. */
function differenceText(d: CompareDifference): string {
  const of = t(`tax.onRecord.columnStart.${d.of}`);
  const from = t(`tax.onRecord.columnInText.${d.from}`);
  const amount = money(d.amount.abs());
  return d.amount.lt(0) ? t("tax.onRecord.diff.less", { of, from, amount }) : t("tax.onRecord.diff.more", { of, from, amount });
}

/** A part's name; a challan's own printed kind, or the return's own name for a gain, is said after it, as the document has it. */
const partText = (p: ComparePart): string => {
  const name = t(`tax.onRecordText.part.${p.id}`, { section: p.section ?? "", label: p.label ?? "" });
  return (p.id === "challan" || p.id === "otherGains") && p.label ? `${name} · ${p.label}` : name;
};
const hasMore = (r: CompareRow): boolean => r.reasons.length > 0 || r.parts.length > 0 || (r.reporters?.lines.length ?? 0) > 0 || r.appPayers.length > 0;

function More({ row, names }: { row: CompareRow; names: Names }) {
  const payer = (p: { instrumentId: string | null; accountId: string }) => (p.instrumentId !== null ? names.instrument(p.instrumentId) : names.account(p.accountId));
  const sub = "mb-1 mt-3 text-xs font-medium text-neutral-600 first:mt-0 dark:text-neutral-400";
  return (
    <div className="px-2 py-2 text-xs">
      {row.reasons.length > 0 && (
        <ul className="list-disc space-y-0.5 pl-5 text-neutral-600 dark:text-neutral-400">
          {row.reasons.map((n, i) => (
            <li key={`${n.code}|${i}`}>{compareReasonText(n)}</li>
          ))}
        </ul>
      )}
      {row.parts.length > 0 && (
        <>
          <h4 className={sub}>{t("tax.onRecord.parts.title")}</h4>
          <Table>
            <thead>
              <tr>
                <Th>{t("tax.onRecord.parts.part")}</Th>
                <Th>{t("tax.onRecord.parts.day")}</Th>
                {COMPARE_COLUMNS.map((c) => (
                  <Th key={c} right>
                    {t(`tax.onRecord.column.${c}`)}
                  </Th>
                ))}
              </tr>
            </thead>
            <tbody>
              {row.parts.map((p, i) => (
                <tr key={`${p.id}|${i}`}>
                  <Td>{partText(p)}</Td>
                  <Td className="whitespace-nowrap">{p.date ? t("tax.onRecord.parts.dayOf", { day: p.date }) : p.appDate ? t("tax.onRecord.parts.dayOf", { day: p.appDate }) : null}</Td>
                  {COMPARE_COLUMNS.map((c) => (
                    <Td key={c} right>
                      {p[c] ? rupees(p[c]) : null}
                    </Td>
                  ))}
                </tr>
              ))}
            </tbody>
          </Table>
        </>
      )}
      {row.reporters && row.reporters.lines.length > 0 && (
        <>
          <h4 className={sub}>{t(`tax.onRecord.reporters.${row.reporters.from}`)}</h4>
          <Table>
            <thead>
              <tr>
                <Th>{t("tax.onRecord.reporters.who")}</Th>
                <Th>{t("tax.onRecord.reporters.code")}</Th>
                <Th right>{t("tax.onRecord.reporters.amount")}</Th>
                <Th right>{t("tax.onRecord.reporters.tds")}</Th>
              </tr>
            </thead>
            <tbody>
              {row.reporters.lines.map((l, i) => (
                <tr key={`${l.party}|${l.code}|${i}`}>
                  <Td>{l.party}</Td>
                  <Td>{l.code}</Td>
                  <Td right>{rupees(l.amount)}</Td>
                  <Td right>{l.tax && !l.tax.isZero() ? rupees(l.tax) : null}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </>
      )}
      {row.appPayers.length > 0 && (
        <>
          <h4 className={sub}>{t("tax.onRecord.appPayers.title")}</h4>
          <Table>
            <thead>
              <tr>
                <Th>{t("tax.onRecord.appPayers.who")}</Th>
                <Th right>{t("tax.onRecord.appPayers.amount")}</Th>
              </tr>
            </thead>
            <tbody>
              {row.appPayers.map((p, i) => (
                <tr key={`${p.instrumentId ?? p.accountId}|${i}`}>
                  <Td>{payer(p)}</Td>
                  <Td right>{rupees(p.amount)}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
        </>
      )}
    </div>
  );
}

/** The comparison as a table. `open` starts every row closed; a test opens them all. */
export function OnRecordTable({ cmp, names, openAll = false }: { cmp: YearComparison; names: Names; openAll?: boolean }) {
  const [open, setOpen] = useViewState<ReadonlySet<string>>("onRecord.open", new Set());
  const toggle = (id: string) =>
    setOpen((was) => {
      const next = new Set(was);
      if (!next.delete(id)) next.add(id);
      return next;
    });
  const span = COMPARE_COLUMNS.length + 2;
  return (
    <Table>
      <thead>
        <tr>
          <Th>{t("tax.onRecord.column.figure")}</Th>
          {COMPARE_COLUMNS.map((c: CompareColumn) => (
            <Th key={c} right>
              {t(`tax.onRecord.column.${c}`)}
            </Th>
          ))}
          <Th />
        </tr>
      </thead>
      <tbody>
        {COMPARE_GROUPS.map((g) => {
          const rows = cmp.rows.filter((r) => r.group === g);
          if (rows.length === 0) return null;
          return (
            <Fragment key={g}>
              <tr>
                <Td colSpan={span} className="pt-3 text-xs font-medium uppercase tracking-wide text-neutral-500">
                  {t(`tax.onRecordText.group.${g}`)}
                </Td>
              </tr>
              {rows.map((r) => {
                const name = t(`tax.onRecordText.row.${r.id}`);
                const real = r.differences.filter((d) => !d.rounding);
                const shown = openAll || open.has(r.id);
                return (
                  <Fragment key={r.id}>
                    <tr>
                      <Td>
                        {name}
                        {real.map((d) => (
                          <div key={`${d.of}|${d.from}`} className="text-xs text-amber-700 dark:text-amber-400">
                            {differenceText(d)}
                          </div>
                        ))}
                      </Td>
                      {COMPARE_COLUMNS.map((c) => (
                        <Td key={c} right className="align-top">
                          <Cell cell={r[c]} />
                        </Td>
                      ))}
                      <Td right className="align-top">
                        {hasMore(r) && (
                          <Button size="sm" variant="ghost" aria-expanded={shown} aria-label={t("tax.onRecord.more.aria", { row: name })} onClick={() => toggle(r.id)}>
                            {shown ? t("tax.onRecord.more.hide") : t("tax.onRecord.more.show")}
                          </Button>
                        )}
                      </Td>
                    </tr>
                    {shown && hasMore(r) && (
                      <tr>
                        <Td colSpan={span} className="bg-neutral-50 dark:bg-neutral-900/40">
                          <More row={r} names={names} />
                        </Td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </Fragment>
          );
        })}
      </tbody>
    </Table>
  );
}

export function OnRecordSection({ tax, fy, year, income, names, openAll = false }: { tax: TaxData; fy: number; year: TaxYear | null; income: IncomeYear | null; names: Names; openAll?: boolean }) {
  const cmp = useMemo(() => compareYear(fy, { income, year, docs: tax.docs, taxPaid: tax.income.taxPaid }), [fy, income, year, tax.docs, tax.income.taxPaid]);
  return (
    <Card className="mb-4 p-4">
      <h2 className="mb-2 text-sm font-semibold">{t("tax.onRecord.title")}</h2>
      {!cmp.any ? (
        <div className="text-sm text-neutral-500">
          <p className="font-medium">{t("tax.onRecord.empty.title", { year: financialYear(fy) })}</p>
          <p className="mt-1 text-xs">{t("tax.onRecord.empty.hint")}</p>
        </div>
      ) : (
        <>
          <p className="mb-2 text-xs text-neutral-500">{t("tax.onRecord.note")}</p>
          <DocsLine cmp={cmp} />
          <OnRecordTable cmp={cmp} names={names} openAll={openAll} />
        </>
      )}
    </Card>
  );
}
