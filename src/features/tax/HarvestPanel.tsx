import { Fragment, useMemo, type ReactNode } from "react";
import type { Dec } from "@/core/model/decimal";
import { harvest, type GainHarvest, type HarvestSale, type LossHarvest } from "@/core/tax";
import { Badge, Button, Card, Table, Td, Th } from "@/ui/primitives";
import { fmtMoney } from "@/ui/format";
import { t } from "@/strings";
import { financialYear, quantity } from "@/strings/format";
import { reasonText } from "./reasons";
import type { TaxPanelProps } from "./TaxPage";
import { combinationTexts, firstRows, gainDetail, harvestCaveatText, harvestCaveats, harvestSkipText, harvestSkips, lossDetail, lossesTogetherTexts } from "./harvestView";
import { useViewState } from "@/app/viewState";

const LABEL = "text-xs font-medium text-neutral-600 dark:text-neutral-400";
const HINT = "text-[11px] text-neutral-500";
const WARN = "text-xs text-amber-700 dark:text-amber-400";
const LINK = "text-xs text-neutral-500 underline underline-offset-2";

const rowKey = (s: HarvestSale): string => `${s.accountId}|${s.instrumentId}`;

/** Harvesting: what the yearly tax-free limit could still cover, and the losses that could be booked, as of today. */
export function HarvestPanel({ tax, go }: TaxPanelProps) {
  const report = useMemo(() => harvest(tax.analytics, tax.today, tax.options), [tax.analytics, tax.today, tax.options]);
  const [allGains, setAllGains] = useViewState("harvest.allGains", false);
  const [allLosses, setAllLosses] = useViewState("harvest.allLosses", false);
  const { ctx } = tax.analytics;
  const nameOf = (instrumentId: string): string => ctx.instruments.get(instrumentId)?.name ?? instrumentId;
  const accountOf = (accountId: string): string => {
    const a = ctx.accounts.get(accountId);
    return a ? `${a.institution} · ${a.name}` : accountId;
  };
  const year = financialYear(report.fy);
  const { exemption, combination } = report;
  const skips = harvestSkips(report);
  const caveats = harvestCaveats(report);
  const together = lossesTogetherTexts(report);
  const slabNeeded = caveats.includes("slab_rate_needed") || !report.lossesTogether.complete;

  return (
    <>
      <div className="mb-4 flex flex-col gap-1 text-sm text-neutral-600 dark:text-neutral-400">
        <p>{t("tax.harvest.intro.gains")}</p>
        <p>{t("tax.harvest.intro.losses")}</p>
        <p className="font-medium text-neutral-900 dark:text-neutral-100">{t("tax.harvest.intro.notAdvice", { day: report.day })}</p>
      </div>

      <Card className="mb-4 p-4">
        <div className={`mb-2 ${LABEL}`}>{t("tax.harvest.limit.title", { year })}</div>
        {exemption.limit === null ? (
          <div className="text-sm text-neutral-500">{t("tax.harvest.limit.noLimit", { year })}</div>
        ) : (
          <>
            <div className="grid grid-cols-3 gap-4">
              <Stat label={t("tax.harvest.limit.limit")} value={fmtMoney(exemption.limit)} />
              <Stat label={t("tax.harvest.limit.used")} value={fmtMoney(exemption.used)} />
              <Stat label={t("tax.harvest.limit.left")} value={fmtMoney(exemption.unused)} />
            </div>
            {report.year.reasons.length > 0 && (
              <ul className={`mt-2 flex flex-col gap-0.5 ${WARN}`}>
                {report.year.reasons.map((code) => (
                  <li key={code}>{reasonText(code)}</li>
                ))}
              </ul>
            )}
            <p className="mt-3 text-xs text-neutral-500">{t("tax.harvest.limit.how")}</p>

            {report.gains.length === 0 ? (
              <div className="mt-3 text-sm text-neutral-500">{exemption.unused.isZero() ? t("tax.harvest.limit.usedUp") : t("tax.harvest.limit.nothing")}</div>
            ) : (
              <>
                {combination.picks.length > 0 && (
                  <>
                    <div className={`mb-1 mt-4 ${LABEL}`}>{t("tax.harvest.together.title")}</div>
                    <div className="mb-2 flex flex-col gap-0.5 text-sm">
                      {combinationTexts(report).map((line) => (
                        <span key={line}>{line}</span>
                      ))}
                    </div>
                    <Gains rows={combination.picks} nameOf={nameOf} accountOf={accountOf} />
                  </>
                )}
                <div className="mb-1 mt-4 flex items-baseline justify-between gap-3">
                  <div className={LABEL}>{t("tax.harvest.alone.title")}</div>
                  <div className={HINT}>{t("tax.harvest.alone.note")}</div>
                </div>
                <Gains rows={firstRows(report.gains, allGains)} nameOf={nameOf} accountOf={accountOf} />
                {!allGains && firstRows(report.gains, false).length < report.gains.length && (
                  <button type="button" className={`mt-2 ${LINK}`} onClick={() => setAllGains(true)}>
                    {t("terms.actions.showAll", { count: report.gains.length })}
                  </button>
                )}
              </>
            )}
          </>
        )}
      </Card>

      <Card className="mb-4 p-4">
        <div className="mb-2 flex items-baseline justify-between gap-3">
          <div className={LABEL}>{t("tax.harvest.losses.title")}</div>
          <div className={HINT}>{t("tax.harvest.losses.note")}</div>
        </div>
        {report.losses.length === 0 ? (
          <div className="text-sm text-neutral-500">{t("tax.harvest.losses.none")}</div>
        ) : (
          <>
            <Losses rows={firstRows(report.losses, allLosses)} nameOf={nameOf} accountOf={accountOf} />
            {!allLosses && firstRows(report.losses, false).length < report.losses.length && (
              <button type="button" className={`mt-2 ${LINK}`} onClick={() => setAllLosses(true)}>
                {t("terms.actions.showAll", { count: report.losses.length })}
              </button>
            )}
            {together.length > 0 && (
              <div className="mt-3 flex flex-col gap-0.5 text-sm">
                {together.map((line) => (
                  <span key={line}>{line}</span>
                ))}
              </div>
            )}
          </>
        )}
      </Card>

      <Card className="mb-4 p-4">
        <div className={`mb-2 ${LABEL}`}>{t("tax.harvest.left.title")}</div>
        <ul className="flex list-disc flex-col gap-1 pl-5 text-sm">
          <li>{t("tax.harvest.left.looked", { count: report.holdings })}</li>
          {skips.length === 0 ? <li>{t("tax.harvest.left.none")}</li> : skips.map((row) => <li key={row.code}>{harvestSkipText(row, nameOf)}</li>)}
          {report.rowsAfterDay > 0 && <li>{t("tax.harvest.left.rowsAfterDay", { count: report.rowsAfterDay, day: report.day })}</li>}
        </ul>
      </Card>

      <Card className="mb-4 p-4">
        <div className={`mb-2 ${LABEL}`}>{t("tax.harvest.keep.title")}</div>
        <ul className="flex list-disc flex-col gap-1 pl-5 text-sm">
          <li>{t("tax.harvest.keep.separately")}</li>
          {caveats.map((c) => (
            <li key={c}>{harvestCaveatText(c)}</li>
          ))}
        </ul>
        {(caveats.includes("fmv_2018_missing") || slabNeeded) && (
          <div className="mt-2 flex flex-wrap gap-2">
            {caveats.includes("fmv_2018_missing") && (
              <Button size="sm" onClick={() => go("schedule")}>
                {t("tax.harvest.keep.openSchedule")}
              </Button>
            )}
            {slabNeeded && (
              <Button size="sm" onClick={() => go("settings")}>
                {t("tax.harvest.keep.setSlab")}
              </Button>
            )}
          </div>
        )}
      </Card>
    </>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div>
      <div className="text-xs text-neutral-500">{label}</div>
      <div className="num mt-1 text-xl font-semibold">{value}</div>
    </div>
  );
}

/** A holding's name over its account, with what is so of the suggestion as badges. */
function HoldingCell({ s, nameOf, accountOf, children }: { s: HarvestSale; nameOf: (id: string) => string; accountOf: (id: string) => string; children?: ReactNode }) {
  return (
    <>
      <div className="font-medium">{nameOf(s.instrumentId)}</div>
      <div className={HINT}>{accountOf(s.accountId)}</div>
      <div className="mt-0.5 flex flex-wrap gap-1">
        {!s.sure && <Badge tone="amber">{t("tax.harvest.notSure")}</Badge>}
        {children}
      </div>
    </>
  );
}

/** What a row says when it is opened: its sentences, its caveats, and why it is not sure. */
function Detail({ lines, s, span }: { lines: string[]; s: HarvestSale; span: number }) {
  return (
    <tr>
      <Td colSpan={span} className="bg-neutral-50 dark:bg-neutral-900/60">
        <ul className="flex flex-col gap-0.5 text-xs text-neutral-600 dark:text-neutral-400">
          {lines.map((line) => (
            <li key={line}>{line}</li>
          ))}
          {s.caveats.map((c) => (
            <li key={c}>{harvestCaveatText(c)}</li>
          ))}
        </ul>
        {s.reasons.length > 0 && (
          <>
            <div className={`mb-0.5 mt-2 ${LABEL}`}>{t("tax.harvest.notSureWhy")}</div>
            <ul className={`flex flex-col gap-0.5 ${WARN}`}>
              {s.reasons.map((code) => (
                <li key={code}>{reasonText(code)}</li>
              ))}
            </ul>
          </>
        )}
      </Td>
    </tr>
  );
}

function DetailsButton({ open, onClick }: { open: boolean; onClick: () => void }) {
  return (
    <button type="button" className={LINK} aria-expanded={open} onClick={onClick}>
      {open ? t("tax.harvest.hideDetails") : t("tax.harvest.details")}
    </button>
  );
}

/** Nothing is "Nil", as a return writes it; anything else is the amount. */
function NilOr({ value }: { value: Dec }) {
  return value.isZero() ? <span className="text-neutral-500">{t("tax.harvest.nil")}</span> : <>{fmtMoney(value)}</>;
}

function Gains({ rows, nameOf, accountOf }: { rows: GainHarvest[]; nameOf: (id: string) => string; accountOf: (id: string) => string }) {
  const [open, setOpen] = useViewState<string | null>("harvest.gains.open", null);
  return (
    <Table>
      <thead>
        <tr>
          <Th>{t("terms.holding")}</Th>
          <Th right>{t("tax.harvest.columns.sell")}</Th>
          <Th right>{t("tax.harvest.columns.saleValue")}</Th>
          <Th right>{t("tax.harvest.columns.gain")}</Th>
          <Th right>{t("tax.harvest.columns.taxNow")}</Th>
          <Th right>{t("tax.harvest.columns.futureTax")}</Th>
          <Th />
        </tr>
      </thead>
      <tbody>
        {rows.map((g) => (
          <Fragment key={rowKey(g)}>
            <tr>
              <Td>
                <HoldingCell s={g} nameOf={nameOf} accountOf={accountOf} />
              </Td>
              <Td right>{quantity(g.units)}</Td>
              <Td right>{fmtMoney(g.proceeds)}</Td>
              <Td right>{fmtMoney(g.gain)}</Td>
              <Td right>
                <NilOr value={g.taxAdded} />
              </Td>
              <Td right className="font-medium">
                {fmtMoney(g.futureTaxSaved)}
              </Td>
              <Td right>
                <DetailsButton open={open === rowKey(g)} onClick={() => setOpen(open === rowKey(g) ? null : rowKey(g))} />
              </Td>
            </tr>
            {open === rowKey(g) && <Detail lines={gainDetail(g)} s={g} span={7} />}
          </Fragment>
        ))}
      </tbody>
    </Table>
  );
}

function Losses({ rows, nameOf, accountOf }: { rows: LossHarvest[]; nameOf: (id: string) => string; accountOf: (id: string) => string }) {
  const [open, setOpen] = useViewState<string | null>("harvest.losses.open", null);
  return (
    <Table>
      <thead>
        <tr>
          <Th>{t("terms.holding")}</Th>
          <Th right>{t("tax.harvest.columns.sell")}</Th>
          <Th right>{t("tax.harvest.columns.saleValue")}</Th>
          <Th right>{t("tax.harvest.columns.loss")}</Th>
          <Th right>{t("tax.harvest.columns.taxSaved")}</Th>
          <Th right>{t("tax.harvest.columns.carried")}</Th>
          <Th />
        </tr>
      </thead>
      <tbody>
        {rows.map((l) => (
          <Fragment key={rowKey(l)}>
            <tr>
              <Td>
                <HoldingCell s={l} nameOf={nameOf} accountOf={accountOf}>
                  {l.coveredByExemption && <Badge tone="amber">{t("tax.harvest.losses.savesNothing")}</Badge>}
                </HoldingCell>
              </Td>
              <Td right>{quantity(l.units)}</Td>
              <Td right>{fmtMoney(l.proceeds)}</Td>
              <Td right>{fmtMoney(l.loss)}</Td>
              <Td right className="font-medium">
                <NilOr value={l.taxSaved} />
                {!l.complete && <div className={`font-normal ${WARN}`}>{t("tax.harvest.losses.needsSlab")}</div>}
              </Td>
              <Td right>
                <NilOr value={l.lossCarried.shortTerm.plus(l.lossCarried.longTerm)} />
                {!l.lossCarried.shortTerm.plus(l.lossCarried.longTerm).isZero() && (
                  <div className={HINT}>{t("tax.harvest.losses.byTerm", { short: fmtMoney(l.lossCarried.shortTerm), long: fmtMoney(l.lossCarried.longTerm) })}</div>
                )}
              </Td>
              <Td right>
                <DetailsButton open={open === rowKey(l)} onClick={() => setOpen(open === rowKey(l) ? null : rowKey(l))} />
              </Td>
            </tr>
            {open === rowKey(l) && <Detail lines={lossDetail(l)} s={l} span={7} />}
          </Fragment>
        ))}
      </tbody>
    </Table>
  );
}
