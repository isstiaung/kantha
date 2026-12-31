import { useMemo, type ReactNode } from "react";
import type { Dec } from "@/core/model/decimal";
import { whatIfSell, type WhatIfFailure, type WhatIfLot, type WhatIfResult, type WhatIfSale } from "@/core/tax";
import { Badge, Button, Card, ErrorText, Field, Input, Table, Td, Th } from "@/ui/primitives";
import { fmtDate, fmtMoney, fmtQty } from "@/ui/format";
import { t } from "@/strings";
import { exactPercent, money, quantity } from "@/strings/format";
import { reasonText } from "./reasons";
import type { TaxPanelProps } from "./TaxPage";
import {
  PURCHASES_SHOWN_AT_ONCE,
  WAIT_DAYS,
  bucketText,
  chargeSection,
  firstWaits,
  heldText,
  holdingKey,
  matchHoldings,
  parseUnits,
  priceTexts,
  sellableHoldings,
  shortcutUnits,
  taxedAsText,
  termText,
  unitsText,
  waitTexts,
  whatIfBreakdown,
  whatIfFailText,
  saleNotes,
  whyTexts,
  type SellableHolding,
} from "./whatIfView";
import { useViewState } from "@/app/viewState";

const LABEL = "text-xs font-medium text-neutral-600 dark:text-neutral-400";
const HINT = "text-[11px] text-neutral-500";
const WARN = "text-xs text-amber-700 dark:text-amber-400";

/** "What if I sell": a holding, a number of units and a day; what the sale would bring and what it adds to the year's tax. */
export function WhatIfPanel({ tax, go }: TaxPanelProps) {
  const holdings = useMemo(() => sellableHoldings(tax.analytics, tax.today, tax.options.fundKinds), [tax.analytics, tax.today, tax.options.fundKinds]);
  const [query, setQuery] = useViewState("whatIf.query", "");
  const [picked, setPicked] = useViewState<string | null>("whatIf.picked", null);
  const [typed, setTyped] = useViewState("whatIf.typed", "");
  const [day, setDay] = useViewState<string>("whatIf.day", tax.today);

  const holding = picked === null ? null : (holdings.find((h) => holdingKey(h) === picked) ?? null);
  const units = parseUnits(typed);
  const unitsKey = units?.toFixed() ?? null;
  const dayOk = /^\d{4}-\d{2}-\d{2}$/.test(day);
  // a what-if the module cannot answer comes back as a code; anything it throws is shown as an error, never a blank page
  const asked = useMemo((): { result: WhatIfResult | null; error: unknown } => {
    if (!holding || unitsKey === null || !dayOk) return { result: null, error: null };
    try {
      return { result: whatIfSell(tax.analytics, { accountId: holding.accountId, instrumentId: holding.instrumentId, units: unitsKey, day }, tax.options), error: null };
    } catch (error) {
      return { result: null, error };
    }
  }, [tax.analytics, tax.options, holding, unitsKey, dayOk, day]);
  const { result } = asked;
  const half = holding ? shortcutUnits(holding, "half") : null;

  return (
    <>
      <p className="mb-3 text-sm text-neutral-600 dark:text-neutral-400">{t("tax.whatIf.intro")}</p>
      <Card className="mb-4 p-4">
        <div className="grid gap-4 md:grid-cols-[minmax(0,2fr)_minmax(0,1fr)_minmax(0,1fr)]">
          <div className="flex flex-col gap-1">
            <span className={LABEL}>{t("terms.holding")}</span>
            <HoldingPicker
              holdings={holdings}
              holding={holding}
              query={query}
              onQuery={setQuery}
              onPick={(h) => {
                setPicked(h ? holdingKey(h) : null);
                setQuery("");
                setTyped("");
              }}
            />
          </div>
          <div className="flex flex-col gap-1">
            <Field label={t("tax.whatIf.form.units")}>
              <Input inputMode="decimal" value={typed} disabled={!holding} onChange={(e) => setTyped(e.target.value)} />
            </Field>
            <div className="flex items-center gap-1">
              <Button size="sm" disabled={!holding} onClick={() => holding && setTyped(fmtQty(shortcutUnits(holding, "all")))}>
                {t("tax.whatIf.form.all")}
              </Button>
              <Button size="sm" disabled={!half} onClick={() => half && setTyped(fmtQty(half))}>
                {t("tax.whatIf.form.half")}
              </Button>
            </div>
            {holding && <span className={HINT}>{t("tax.whatIf.form.unitsHeld", { units: unitsText(holding.units) })}</span>}
            {typed.trim() !== "" && units === null && <span className="text-[11px] text-red-700 dark:text-red-400">{t("tax.whatIf.form.unitsMust")}</span>}
          </div>
          <Field label={t("tax.whatIf.form.day")} hint={t("tax.whatIf.form.dayHint")}>
            <Input type="date" value={day} onChange={(e) => setDay(e.target.value)} />
          </Field>
        </div>
      </Card>

      {asked.error !== null ? (
        <div className="flex flex-col gap-2">
          <div className="text-sm font-medium">{t("tax.whatIf.form.failed")}</div>
          <ErrorText error={asked.error} />
        </div>
      ) : result === null ? (
        <div className="text-sm text-neutral-500">{t("tax.whatIf.form.start")}</div>
      ) : result.ok ? (
        <Sale key={`${picked}|${unitsKey}|${day}`} sale={result} name={holding?.name ?? ""} go={go} />
      ) : (
        <Failure failure={result} day={day} />
      )}
    </>
  );
}

/** The holding chosen, or a search box over a list of the holdings a sale can be asked of. */
function HoldingPicker({ holdings, holding, query, onQuery, onPick }: { holdings: SellableHolding[]; holding: SellableHolding | null; query: string; onQuery: (q: string) => void; onPick: (h: SellableHolding | null) => void }) {
  if (holdings.length === 0) return <div className="text-sm text-neutral-500">{t("tax.whatIf.form.noHoldings")}</div>;
  if (holding) {
    return (
      <div className="flex items-start justify-between gap-2 rounded-md border border-neutral-200 px-2.5 py-1.5 dark:border-neutral-800">
        <div className="min-w-0">
          <div className="truncate text-sm font-medium">{holding.name}</div>
          <div className={`truncate ${HINT}`}>{t("tax.whatIf.form.inAccount", { account: holding.account, units: unitsText(holding.units) })}</div>
        </div>
        <Button size="sm" onClick={() => onPick(null)}>
          {t("tax.whatIf.form.chooseAnother")}
        </Button>
      </div>
    );
  }
  const found = matchHoldings(holdings, query);
  return (
    <>
      <Input type="search" aria-label={t("tax.whatIf.form.search")} placeholder={t("tax.whatIf.form.search")} value={query} onChange={(e) => onQuery(e.target.value)} />
      {found.length === 0 ? (
        <div className="text-sm text-neutral-500">{t("tax.whatIf.form.noMatch")}</div>
      ) : (
        <ul className="max-h-64 overflow-y-auto rounded-md border border-neutral-200 dark:border-neutral-800">
          {found.map((h) => (
            <li key={holdingKey(h)} className="border-b border-neutral-100 last:border-b-0 dark:border-neutral-800/60">
              <button type="button" className="flex w-full flex-col px-2.5 py-1.5 text-left hover:bg-neutral-50 dark:hover:bg-neutral-800" onClick={() => onPick(h)}>
                <span className="truncate text-sm">{h.name}</span>
                <span className={`truncate ${HINT}`}>{t("tax.whatIf.form.inAccount", { account: h.account, units: unitsText(h.units) })}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

function Stat({ label, value, tone, children }: { label: string; value: string; tone?: "green" | "red"; children?: ReactNode }) {
  const colour = tone === "green" ? "text-emerald-700 dark:text-emerald-400" : tone === "red" ? "text-red-700 dark:text-red-400" : "";
  return (
    <div>
      <div className="text-xs text-neutral-500">{label}</div>
      <div className={`num mt-1 text-xl font-semibold ${colour}`}>{value}</div>
      {children}
    </div>
  );
}

function SetSlabRate({ go }: Pick<TaxPanelProps, "go">) {
  return (
    <Button size="sm" onClick={() => go("settings")}>
      {t("tax.whatIf.why.setSlab")}
    </Button>
  );
}

/** A what-if with an answer: the sale, the purchases it takes, why it adds the tax it adds, what waiting changes, and every note. */
function Sale({ sale, name, go }: { sale: WhatIfSale; name: string; go: TaxPanelProps["go"] }) {
  const b = useMemo(() => whatIfBreakdown(sale), [sale]);
  const [allPurchases, setAllPurchases] = useViewState("whatIf.allPurchases", false);
  const [allWaits, setAllWaits] = useViewState("whatIf.allWaits", false);
  const slabRate = sale.tax.with.slabRate;
  const gain = sale.gains.forTax;
  const added = sale.tax.added;
  const many = sale.lots.length > PURCHASES_SHOWN_AT_ONCE;
  const waits = allWaits ? sale.waiting : firstWaits(sale.waiting);
  const fmvMissing = sale.notes.includes("fmv_2018_missing");
  // a need the notes do not already say: an index or an exchange rate the lines went without
  const otherNeeds = [...new Set(sale.needs.map((n) => n.kind))].filter((k) => k !== "fmv_2018" && k !== "fmv_2018_restructured");
  const fmvNeeds = [...new Set(sale.needs.map((n) => n.kind))].filter((k) => k === "fmv_2018_restructured");

  return (
    <>
      <Card className="mb-4 p-4">
        <div className="mb-3 text-sm font-medium">{t("tax.whatIf.result.title", { units: unitsText(sale.units), name, day: sale.day })}</div>
        <div className="grid grid-cols-2 gap-4 md:grid-cols-4">
          <Stat label={t("tax.whatIf.result.saleValue")} value={fmtMoney(sale.proceeds)} />
          <Stat label={gain.lt(0) ? t("tax.whatIf.result.loss") : t("tax.whatIf.result.gain")} value={fmtMoney(gain.abs())} tone={gain.lt(0) ? "red" : gain.gt(0) ? "green" : undefined} />
          <Stat label={added.lt(0) ? t("tax.whatIf.result.taxSaved") : t("tax.whatIf.result.taxAdded")} value={fmtMoney(added.abs())}>
            {!sale.tax.complete && (
              <div className="mt-1 flex flex-col items-start gap-1">
                <span className={WARN}>{t("tax.whatIf.result.slabNotCounted")}</span>
                <SetSlabRate go={go} />
              </div>
            )}
          </Stat>
          <Stat label={t("tax.whatIf.result.leaves")} value={fmtMoney(sale.leaves)}>
            {!sale.tax.complete && <div className={`mt-1 ${WARN}`}>{t("tax.whatIf.result.slabNotCounted")}</div>}
          </Stat>
        </div>
        <div className="mt-3 flex flex-col gap-0.5 text-xs text-neutral-500">
          {priceTexts(sale.price).map((line) => (
            <span key={line}>{line}</span>
          ))}
          {!sale.gains.plain.eq(gain) && <span>{t("tax.whatIf.result.plainGain", { plain: money(sale.gains.plain), forTax: money(gain) })}</span>}
        </div>
      </Card>

      <Card className="mb-4 p-4">
        <div className="mb-2 flex items-baseline justify-between gap-3">
          <div className={LABEL}>{t("tax.whatIf.purchases.title")}</div>
          <div className={HINT}>{t("tax.whatIf.purchases.note")}</div>
        </div>
        {many && (
          <Table>
            <thead>
              <tr>
                <Th>{t("tax.whatIf.purchases.kind")}</Th>
                <Th right>{t("tax.whatIf.purchases.count")}</Th>
                <Th right>{t("terms.quantity")}</Th>
                <Th right>{t("tax.whatIf.result.saleValue")}</Th>
                <Th right>{t("tax.whatIf.purchases.cost")}</Th>
                <Th right>{t("tax.whatIf.purchases.gain")}</Th>
              </tr>
            </thead>
            <tbody>
              {sale.gains.buckets.map((k) => (
                <tr key={k.key}>
                  <Td>
                    <div>{bucketText(k, slabRate)}</div>
                    {k.section !== null && <div className={HINT}>{t("tax.whatIf.bucket.section", { section: k.section })}</div>}
                  </Td>
                  <Td right>{k.lots}</Td>
                  <Td right>{quantity(k.units)}</Td>
                  <Td right>{fmtMoney(k.proceeds)}</Td>
                  <Td right>{fmtMoney(k.cost)}</Td>
                  <Td right>
                    <Signed value={k.gain} />
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
        )}
        {many && (
          <button type="button" className="mt-2 text-xs text-neutral-500 underline underline-offset-2" aria-expanded={allPurchases} onClick={() => setAllPurchases(!allPurchases)}>
            {allPurchases ? t("tax.whatIf.purchases.hide") : t("tax.whatIf.purchases.show", { count: sale.lots.length })}
          </button>
        )}
        {(!many || allPurchases) && <Purchases lots={sale.lots} slabRate={slabRate} className={many ? "mt-2" : ""} />}
      </Card>

      <Card className="mb-4 p-4">
        <div className="mb-2 flex items-baseline justify-between gap-3">
          <div className={LABEL}>{t("tax.whatIf.why.title")}</div>
          <div className={HINT}>{t("tax.whatIf.why.note", { without: money(sale.tax.without.total), with: money(sale.tax.with.total) })}</div>
        </div>
        <ul className="mb-3 flex flex-col gap-1 text-sm">
          {whyTexts(sale, b).map((line) => (
            <li key={line}>{line}</li>
          ))}
        </ul>
        {b.rates.length === 0 && added.isZero() ? (
          <div className="text-sm text-neutral-500">{t("tax.whatIf.why.nothingTaxed")}</div>
        ) : (
          <Table>
            <thead>
              <tr>
                <Th>{t("tax.whatIf.why.what")}</Th>
                <Th right>{t("tax.whatIf.why.taxable")}</Th>
                <Th right>{t("tax.whatIf.why.tax")}</Th>
              </tr>
            </thead>
            <tbody>
              {b.rates.map((r) => {
                const section = chargeSection(r.charge, sale.fy);
                return (
                  <tr key={r.key}>
                    <Td>
                      <div>{bucketText(r, slabRate)}</div>
                      {section !== null && <div className={HINT}>{t("tax.whatIf.bucket.section", { section })}</div>}
                    </Td>
                    <Td right>
                      <Change value={r.taxable} />
                    </Td>
                    <Td right>{r.tax === null ? <span className={WARN}>{t("tax.whatIf.why.needsSlab")}</span> : <Change value={r.tax} />}</Td>
                  </tr>
                );
              })}
              {!b.surcharge.isZero() && (
                <tr>
                  <Td>{t("tax.whatIf.why.surcharge")}</Td>
                  <Td />
                  <Td right>
                    <Change value={b.surcharge} />
                  </Td>
                </tr>
              )}
              {!b.cess.isZero() && (
                <tr>
                  <Td>{b.cessPercent === null ? t("tax.whatIf.why.cessNone") : t("tax.whatIf.why.cess", { rate: exactPercent(b.cessPercent) })}</Td>
                  <Td />
                  <Td right>
                    <Change value={b.cess} />
                  </Td>
                </tr>
              )}
              <tr>
                <Td className="font-medium">{added.lt(0) ? t("tax.whatIf.result.taxSaved") : t("tax.whatIf.result.taxAdded")}</Td>
                <Td />
                <Td right className="font-medium">
                  {fmtMoney(added.abs())}
                </Td>
              </tr>
            </tbody>
          </Table>
        )}
        {!sale.tax.complete && (
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <span className={WARN}>
              {b.slab.taxable.lt(0) ? t("tax.whatIf.why.slabLess", { amount: money(b.slab.taxable.neg()) }) : t("tax.whatIf.why.slabNeeded", { amount: money(b.slab.taxable) })}
            </span>
            <SetSlabRate go={go} />
          </div>
        )}
      </Card>

      <Card className="mb-4 p-4">
        <div className={`mb-2 ${LABEL}`}>{t("tax.whatIf.wait.title")}</div>
        {sale.waiting.length === 0 ? (
          <div className="text-sm text-neutral-500">{t("tax.whatIf.wait.none", { count: WAIT_DAYS, april: `${sale.fy + 1}-04-01` })}</div>
        ) : (
          <>
            <ul className="flex flex-col gap-2 text-sm">
              {waits.map((w) => (
                <li key={`${w.why}|${w.sellOn}`}>{waitTexts(w, sale).join(" ")}</li>
              ))}
            </ul>
            {sale.waiting.length > waits.length && (
              <button type="button" className="mt-2 text-xs text-neutral-500 underline underline-offset-2" onClick={() => setAllWaits(true)}>
                {t("terms.actions.showAll", { count: sale.waiting.length })}
              </button>
            )}
          </>
        )}
      </Card>

      <Card className="mb-4 p-4">
        <div className={`mb-2 ${LABEL}`}>{t("tax.whatIf.keep.title")}</div>
        <ul className="flex list-disc flex-col gap-1 pl-5 text-sm">
          {saleNotes(sale).map((said) => (
            <li key={said}>{said}</li>
          ))}
          {[...fmvNeeds, ...otherNeeds].map((kind) => (
            <li key={kind}>{reasonText(kind)}</li>
          ))}
        </ul>
        {(fmvMissing || fmvNeeds.length > 0) && (
          <div className="mt-2">
            <Button size="sm" onClick={() => go("schedule")}>
              {t("tax.whatIf.keep.openSchedule")}
            </Button>
          </div>
        )}
        {!sale.sure && sale.reasons.length > 0 && (
          <>
            <div className={`mb-1 mt-3 ${LABEL}`}>{t("tax.whatIf.keep.notSure")}</div>
            <ul className="flex list-disc flex-col gap-1 pl-5 text-sm text-amber-700 dark:text-amber-400">
              {sale.reasons.map((code) => (
                <li key={code}>{reasonText(code)}</li>
              ))}
            </ul>
          </>
        )}
      </Card>
    </>
  );
}

/** A gain or a loss in a column: green above zero, red below. */
function Signed({ value }: { value: Dec }) {
  const tone = value.gt(0) ? "text-emerald-700 dark:text-emerald-400" : value.lt(0) ? "text-red-700 dark:text-red-400" : "";
  return <span className={tone}>{fmtMoney(value)}</span>;
}

/** A change between the year with the sale and without it: a plus sign when it goes up. */
function Change({ value }: { value: Dec }) {
  return (
    <span>
      {value.gt(0) ? "+" : ""}
      {fmtMoney(value)}
    </span>
  );
}

/** The purchases a sale takes, first bought first. */
function Purchases({ lots, slabRate, className = "" }: { lots: WhatIfLot[]; slabRate: Dec | null; className?: string }) {
  return (
    <Table className={className}>
      <thead>
        <tr>
          <Th>{t("tax.whatIf.purchases.bought")}</Th>
          <Th right>{t("terms.quantity")}</Th>
          <Th>{t("tax.whatIf.purchases.held")}</Th>
          <Th>{t("tax.whatIf.purchases.term")}</Th>
          <Th>{t("tax.whatIf.purchases.kind")}</Th>
          <Th right>{t("tax.whatIf.purchases.cost")}</Th>
          <Th right>{t("tax.whatIf.purchases.gain")}</Th>
        </tr>
      </thead>
      <tbody>
        {lots.map((l, n) => (
          <tr key={`${l.acquiredTxnId ?? "none"}|${n}`}>
            <Td className="whitespace-nowrap">{l.acquired === null ? t("tax.whatIf.purchases.noPurchase") : fmtDate(l.acquired)}</Td>
            <Td right>{quantity(l.units)}</Td>
            <Td className="whitespace-nowrap">{l.acquired === null ? null : heldText(l.acquired, l.sold)}</Td>
            <Td>
              <div className="flex flex-wrap items-center gap-1">
                <Badge tone={l.term === "long" ? "green" : "neutral"}>{termText(l.term)}</Badge>
                {l.longTermFrom !== null && <span className={HINT}>{t("tax.whatIf.purchases.longTermFrom", { date: l.longTermFrom })}</span>}
              </div>
            </Td>
            <Td>
              <div>{taxedAsText(l, slabRate)}</div>
              <div className="mt-0.5 flex flex-wrap gap-1">
                {l.costBasis === "fmv_2018" && <Badge tone="blue">{t("tax.whatIf.purchases.fmvUsed")}</Badge>}
                {l.costBasis === "indexed" && <Badge tone="blue">{t("tax.whatIf.purchases.indexed")}</Badge>}
                {l.grandfathered && l.fmv2018 === null && <Badge tone="amber">{t("tax.whatIf.purchases.fmvMissing")}</Badge>}
                {!l.sure && (
                  <span title={l.reasons.map(reasonText).join(" ")}>
                    <Badge tone="amber">{t("tax.whatIf.purchases.notSure")}</Badge>
                  </span>
                )}
              </div>
            </Td>
            <Td right>{fmtMoney(l.costForTax ?? l.cost)}</Td>
            <Td right>
              <Signed value={l.gainForTax} />
            </Td>
          </tr>
        ))}
      </tbody>
    </Table>
  );
}

/** A what-if with no answer: why, in words. */
function Failure({ failure, day }: { failure: WhatIfFailure; day: string }) {
  return (
    <Card className="mb-4 border-amber-300 p-4 dark:border-amber-800">
      <div className="text-sm">{whatIfFailText(failure, day)}</div>
    </Card>
  );
}
