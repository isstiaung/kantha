import { useMemo, useState, type ReactNode } from "react";
import { useDbMutation } from "@/app/queries";
import { perform } from "@/core/decisions";
import type { Dec } from "@/core/model/decimal";
import {
  fetchFmv2018,
  fmv2018ToFetch,
  fmv2018Wanted,
  saveFmv2018Fetched,
  schedule112A,
  schedule112ACsv,
  schedule112ALayout,
  type Itr112AForm,
  type Schedule112A,
  type Schedule112ARow,
} from "@/core/tax";
import { pickSavePath, writeBytes } from "@/platform";
import { httpGet } from "@/platform/http";
import { t } from "@/strings";
import { dayTime, financialYear, money, price, quantity } from "@/strings/format";
import { fmtMoney } from "@/ui/format";
import { Badge, Button, Card, EmptyState, ErrorText, Input, Select, Table, Td, Th } from "@/ui/primitives";
import type { TaxPanelProps } from "./TaxPage";
import type { TaxData } from "./useTax";
import { reasonText } from "./reasons";
import { crossCheckText, fetchErrorText, fetchedText, fmvRows, scheduleYears, type FmvRow } from "./schedule";
import { useNames, type Names } from "./yearNames";

type After2018 = "consolidated" | "scripwise";
const FORMS: readonly Itr112AForm[] = ["ITR-2", "ITR-3"];

function Section({ title, note, children }: { title: string; note?: string; children: ReactNode }) {
  return (
    <Card className="mb-4 p-4">
      <h2 className="text-sm font-semibold">{title}</h2>
      {note && <p className="mt-0.5 text-xs text-neutral-500">{note}</p>}
      <div className="mt-2">{children}</div>
    </Card>
  );
}

const Warn = ({ children }: { children: ReactNode }) => <div className="rounded-md bg-amber-50 px-3 py-2 text-xs text-amber-800 dark:bg-amber-950 dark:text-amber-300">{children}</div>;

export function Schedule112APanel({ tax }: TaxPanelProps) {
  const years = useMemo(() => scheduleYears(tax.report), [tax.report]);
  const [picked, setPicked] = useState<number | null>(null);
  const [after2018, setAfter2018] = useState<After2018>("consolidated");
  const names = useNames(tax);
  const fy = picked !== null && years.includes(picked) ? picked : (years[0] ?? null);
  const schedule = useMemo(() => {
    const year = fy === null ? undefined : tax.report.years.find((y) => y.fy === fy);
    return year ? schedule112A(year, tax.analytics.ctx.instruments, { after2018 }) : null;
  }, [fy, tax.report, tax.analytics, after2018]);

  return (
    <>
      <p className="mb-4 max-w-4xl text-sm text-neutral-600 dark:text-neutral-400">{t("tax.schedule.intro")}</p>

      {fy === null || schedule === null ? (
        <div className="mb-4">
          <EmptyState title={t("tax.schedule.none.title")} hint={t("tax.schedule.none.hint")} />
        </div>
      ) : (
        <>
          <div className="mb-4 flex flex-wrap items-center gap-3">
            <Select aria-label={t("tax.schedule.pick")} className="w-40" value={fy} onChange={(e) => setPicked(Number(e.target.value))}>
              {years.map((y) => (
                <option key={y} value={y}>
                  {financialYear(y)}
                </option>
              ))}
            </Select>
            <span className="text-xs text-neutral-600 dark:text-neutral-400">{t("tax.schedule.after2018.label")}</span>
            <div className="flex gap-1">
              {(["consolidated", "scripwise"] as const).map((way) => (
                <Button key={way} size="sm" variant={after2018 === way ? "primary" : "secondary"} aria-pressed={after2018 === way} onClick={() => setAfter2018(way)}>
                  {t(`tax.schedule.after2018.${way}`)}
                </Button>
              ))}
            </div>
          </div>
          <p className="-mt-2 mb-4 text-xs text-neutral-500">{t("tax.schedule.after2018.note")}</p>

          <RowsSection schedule={schedule} names={names} />
          {/* keyed, so what the last download said is not shown for another year or layout */}
          <DownloadSection key={`${fy}|${after2018}`} schedule={schedule} names={names} />
        </>
      )}

      <Fmv2018Section tax={tax} names={names} />
    </>
  );
}

// -- the rows -----------------------------------------------------------------------------------------------------------------

/** A whole-rupee column of the schedule. */
const whole = (v: Dec): string => fmtMoney(v, "INR", 0);
/** A column the schedule keeps to four decimals: shown with the decimals it has. */
const exact = (v: Dec | null): string => (v === null ? "" : price(v));

const COLUMNS = ["c1a", "c2", "c3", "c4", "c5", "c6", "c7", "c8", "c9", "c10", "c11", "c12", "c13", "c14"] as const;

function RowsSection({ schedule, names }: { schedule: Schedule112A; names: Names }) {
  const nameOf = (r: Schedule112ARow): string => (r.instrumentId === null ? t("tax.schedule.combinedRow") : names.instrument(r.instrumentId));
  const tt = schedule.totals;
  // the notes that are about the rows; "no rows" is said in place of the table
  const notes = schedule.reasons.filter((r) => r !== "no_rows");
  return (
    <Section title={t("tax.schedule.rows.title", { year: financialYear(schedule.fy) })} note={t("tax.schedule.rows.note")}>
      {schedule.rows.length === 0 ? (
        <div className="text-sm text-neutral-500">{schedule.missing.length > 0 ? t("tax.schedule.rows.allMissing") : reasonText("no_rows")}</div>
      ) : (
        <Table>
          <thead>
            <tr>
              {COLUMNS.map((c, i) => (
                <Th key={c} right={i >= 3}>
                  <div className="text-[10px] font-normal text-neutral-400">{t("tax.schedule.colNumber", { n: c.slice(1) })}</div>
                  {t(`tax.schedule.col.${c}`)}
                </Th>
              ))}
            </tr>
          </thead>
          <tbody>
            {schedule.rows.map((r, i) => (
              <tr key={`${r.acquired}|${r.instrumentKey ?? ""}|${i}`}>
                <Td>{t(`tax.schedule.acquired.${r.acquired}`)}</Td>
                <Td className="num">{r.isin}</Td>
                <Td>
                  <span title={r.name}>{nameOf(r)}</span>
                </Td>
                <Td right>{r.units === null ? "" : quantity(r.units, 4)}</Td>
                <Td right>{exact(r.salePrice)}</Td>
                <Td right>{whole(r.saleValue)}</Td>
                <Td right>{whole(r.costForTax)}</Td>
                <Td right>{exact(r.cost)}</Td>
                <Td right>{whole(r.lowerOfSaleAndFmv)}</Td>
                <Td right>{exact(r.fmvPerUnit)}</Td>
                <Td right>{whole(r.fmvTotal)}</Td>
                <Td right>{exact(r.expenses)}</Td>
                <Td right>{whole(r.deductions)}</Td>
                <Td right className="font-medium">
                  {whole(r.balance)}
                </Td>
              </tr>
            ))}
            <tr className="font-medium">
              <Td colSpan={5}>{t("terms.total")}</Td>
              <Td right>{whole(tt.saleValue)}</Td>
              <Td right>{whole(tt.costForTax)}</Td>
              <Td right>{exact(tt.cost)}</Td>
              <Td right>{whole(tt.lowerOfSaleAndFmv)}</Td>
              <Td />
              <Td right>{whole(tt.fmvTotal)}</Td>
              <Td right>{exact(tt.expenses)}</Td>
              <Td right>{whole(tt.deductions)}</Td>
              <Td right>{whole(tt.balance)}</Td>
            </tr>
          </tbody>
        </Table>
      )}
      <p className={`mt-2 text-xs ${schedule.crossCheck.ok ? "text-neutral-600 dark:text-neutral-400" : "text-red-700 dark:text-red-300"}`}>{crossCheckText(schedule.crossCheck)}</p>
      {notes.length > 0 && (
        <ul className="mt-2 list-disc space-y-0.5 pl-5 text-xs text-amber-700 dark:text-amber-400">
          {notes.map((r) => (
            <li key={r}>{reasonText(r)}</li>
          ))}
        </ul>
      )}
    </Section>
  );
}

// -- the file -----------------------------------------------------------------------------------------------------------------

function DownloadSection({ schedule, names }: { schedule: Schedule112A; names: Names }) {
  const [busy, setBusy] = useState<Itr112AForm | null>(null);
  const [status, setStatus] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const layout = schedule112ALayout(schedule.fy);

  // as Settings → Export saves a file: ask where first, so a cancel costs nothing, then write the bytes
  async function save(form: Itr112AForm) {
    const out = schedule112ACsv(schedule, form);
    if (out.file === null) return;
    setBusy(form);
    setError(null);
    setStatus(null);
    try {
      const what = t("tax.schedule.download.what", { form, year: financialYear(schedule.fy) });
      const path = await pickSavePath({ defaultName: out.file.name, extensions: ["csv"], title: what });
      if (path === null) {
        setStatus(t("app.state.cancelled"));
        return;
      }
      await writeBytes(path, out.file.bytes);
      setStatus(t("settings.export.saved", { what, path }));
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  }

  return (
    <Section title={t("tax.schedule.download.title")} note={t("tax.schedule.download.note")}>
      {!layout.file ? (
        <Warn>{reasonText(layout.code)}</Warn>
      ) : (
        <div className="flex flex-col gap-3">
          {layout.code !== "ok" && <Warn>{reasonText(layout.code)}</Warn>}
          {!schedule.complete && (
            <Warn>
              <div className="font-medium">{t("tax.schedule.download.incomplete")}</div>
              <ul className="mt-1 list-disc space-y-0.5 pl-5">
                {schedule.missing.map((m) => (
                  <li key={`${m.instrumentKey}|${m.kind}`}>
                    {t("tax.schedule.download.missingItem", { name: names.instrument(m.instrumentId), count: m.lots, units: quantity(m.units, 4), gain: money(m.gainForTax) })} {reasonText(m.kind)}
                  </li>
                ))}
              </ul>
            </Warn>
          )}
          <div className="flex flex-wrap gap-2">
            {FORMS.map((form) => (
              <Button key={form} variant={schedule.complete ? "primary" : "secondary"} disabled={busy !== null || schedule.rows.length === 0} onClick={() => void save(form)}>
                {busy === form ? t("tax.schedule.download.saving") : t("tax.schedule.download.button", { form })}
              </Button>
            ))}
          </div>
          {status && <div className="break-all text-xs text-emerald-700 dark:text-emerald-400">{status}</div>}
          <ErrorText error={error} />
        </div>
      )}
    </Section>
  );
}

// -- 31 Jan 2018 values -------------------------------------------------------------------------------------------------------

interface OwnValue {
  key: string;
  name: string;
  value: string | null;
}

function Fmv2018Section({ tax, names }: { tax: TaxData; names: Names }) {
  const wanted = useMemo(() => fmv2018Wanted(tax.analytics, tax.report, { fundKinds: tax.settings.fundKinds }), [tax.analytics, tax.report, tax.settings.fundKinds]);
  const rows = useMemo(() => fmvRows(wanted, tax.fmv, names.instrument), [wanted, tax.fmv, names]);
  const [progress, setProgress] = useState<string | null>(null);

  // what was fetched is a cache of public data, not a decision: kept directly, and every figure is worked out again after it
  const fetchValues = useDbMutation(async (db, again: boolean) => {
    try {
      const result = await fetchFmv2018(fmv2018ToFetch(wanted, tax.fmv, again), httpGet, { onDay: (day, left) => setProgress(t("tax.schedule.fetch.day", { day, count: left })) });
      await saveFmv2018Fetched(db, result);
      return result;
    } finally {
      setProgress(null);
    }
  });
  // the owner's own value is a decision: through the journal
  const setOwn = useDbMutation((db, own: OwnValue) => perform(db, "tax.fmv2018", own));

  const toFetch = fmv2018ToFetch(wanted, tax.fmv).length;
  const toFetchAgain = fmv2018ToFetch(wanted, tax.fmv, true).length;
  const result = fetchValues.data;
  const found = result ? Object.keys(result.values).length : 0;
  const notFound = result ? Object.keys(result.notFound).length : 0;

  return (
    <Section title={t("tax.schedule.fmv.title")} note={t("tax.schedule.fmv.note")}>
      {rows.length === 0 ? (
        <div className="text-sm text-neutral-500">{t("tax.schedule.fmv.none")}</div>
      ) : (
        <>
          <div className="mb-2 flex flex-wrap items-center gap-2">
            <Button variant="primary" disabled={fetchValues.isPending || toFetch === 0} onClick={() => fetchValues.mutate(false)}>
              {fetchValues.isPending ? t("tax.schedule.fmv.fetching") : t("tax.schedule.fmv.fetch")}
            </Button>
            {toFetchAgain > toFetch && (
              <Button disabled={fetchValues.isPending} onClick={() => fetchValues.mutate(true)}>
                {t("tax.schedule.fmv.fetchAgain")}
              </Button>
            )}
            <span className="text-xs text-neutral-500">
              {progress ?? (toFetch === 0 && !fetchValues.isPending ? t("tax.schedule.fmv.nothingToFetch") : t("tax.schedule.fmv.fetchNote"))}
              {tax.fmv.fetchedAt && !fetchValues.isPending && <> {t("tax.schedule.fmv.fetchedAt", { when: dayTime(tax.fmv.fetchedAt) })}</>}
            </span>
          </div>
          {fetchValues.error ? (
            <div className="mb-2">
              <ErrorText error={fetchValues.error} />
            </div>
          ) : null}
          {result && !fetchValues.isPending && (
            <div className="mb-2 text-xs">
              <div className="num text-neutral-700 dark:text-neutral-300">
                {t("tax.schedule.fetch.found", { count: found })} {notFound > 0 && t("tax.schedule.fetch.notFound", { count: notFound })}
              </div>
              {result.errors.length > 0 && (
                <ul className="mt-1 list-disc space-y-0.5 pl-5 text-red-700 dark:text-red-300">
                  {result.errors.map((e, i) => (
                    <li key={`${e.source}|${e.day}|${i}`}>
                      {fetchErrorText(e)}
                      {e.said && <span className="ml-1 break-all text-neutral-500">{t("tax.schedule.fetch.said", { said: e.said })}</span>}
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}

          <Table>
            <thead>
              <tr>
                <Th>{t("terms.instrument")}</Th>
                <Th>{t("tax.schedule.fmv.lots")}</Th>
                <Th right>{t("tax.schedule.fmv.value")}</Th>
                <Th>{t("tax.schedule.fmv.source")}</Th>
                <Th>{t("tax.schedule.fmv.own")}</Th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key}>
                  <Td>
                    <div>{r.name}</div>
                    {r.isin && <div className="num text-[11px] text-neutral-500">{r.isin}</div>}
                  </Td>
                  <Td className="num text-xs">{t("tax.schedule.fmv.lotCounts", { sold: r.sold, held: r.held })}</Td>
                  <Td right className="font-medium">
                    {r.value === null ? <Badge tone="amber">{t("tax.schedule.fmv.noValue")}</Badge> : price(r.value)}
                  </Td>
                  <Td className="max-w-md text-xs">
                    <FmvSource row={r} />
                  </Td>
                  <Td>
                    {/* keyed by what is kept, so the field starts again once a value is saved or taken back */}
                    <OwnValueField key={`${r.from}|${r.value?.toFixed() ?? ""}`} row={r} busy={setOwn.isPending} onSet={(value) => setOwn.mutate({ key: r.key, name: r.name, value })} />
                  </Td>
                </tr>
              ))}
            </tbody>
          </Table>
          {setOwn.error ? (
            <div className="mt-2">
              <ErrorText error={setOwn.error} />
            </div>
          ) : null}
        </>
      )}
    </Section>
  );
}

/** Where the value in use came from, or why there is none. */
export function FmvSource({ row }: { row: FmvRow }) {
  const ownerOnly = row.ownerOnly ? (
    <div className="mb-0.5">
      <Badge tone="blue">{t("tax.schedule.fmv.ownerOnly")}</Badge>
    </div>
  ) : null;
  if (row.from === "owner") {
    return (
      <>
        {ownerOnly}
        <div>{t("tax.schedule.fmv.fromOwner")}</div>
        {row.fetched && <div className="text-neutral-500">{t("tax.schedule.fmv.fetchedNotUsed", { amount: price(row.fetched.perUnit) })}</div>}
      </>
    );
  }
  if (row.from === "fetched" && row.fetched) {
    return (
      <>
        <div>{fetchedText(row.fetched)}</div>
        {row.unsure && <div className="text-amber-700 dark:text-amber-400">{t("tax.schedule.fmv.notSure", { why: reasonText(row.unsure) })}</div>}
        {row.someNeedOwner && <div className="text-amber-700 dark:text-amber-400">{t("tax.schedule.fmv.someNeedOwner")}</div>}
      </>
    );
  }
  return (
    <>
      {ownerOnly}
      <div className="text-neutral-600 dark:text-neutral-400">{row.missing ? reasonText(row.missing) : t("tax.schedule.fmv.notFetchedYet")}</div>
      {row.someNeedOwner && <div className="text-amber-700 dark:text-amber-400">{t("tax.schedule.fmv.someNeedOwner")}</div>}
    </>
  );
}

/** The owner's own value for one instrument: enter or correct it, or take it back. */
function OwnValueField({ row, busy, onSet }: { row: FmvRow; busy: boolean; onSet: (value: string | null) => void }) {
  const [text, setText] = useState(row.from === "owner" && row.value ? row.value.toFixed() : "");
  // typed as rupees are written: commas and a rupee sign are fine; the core says so when what is left is not a number above zero
  const typed = text.replace(/[,₹\s]/g, "");
  const unchanged = row.from === "owner" && row.value !== null && typed === row.value.toFixed();
  return (
    <div className="flex items-center gap-1">
      <Input aria-label={t("tax.schedule.fmv.ownFor", { name: row.name })} className="w-28" inputMode="decimal" placeholder={t("tax.schedule.fmv.ownPlaceholder")} value={text} onChange={(e) => setText(e.target.value)} />
      <Button size="sm" disabled={busy || typed === "" || unchanged} onClick={() => onSet(typed)}>
        {t("terms.actions.save")}
      </Button>
      {row.from === "owner" && (
        <Button size="sm" variant="ghost" disabled={busy} onClick={() => onSet(null)}>
          {t("terms.actions.undo")}
        </Button>
      )}
    </div>
  );
}
