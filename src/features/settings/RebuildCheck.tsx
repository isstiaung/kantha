import { useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useDb } from "@/app/DbProvider";
import { runJob } from "@/app/jobs";
import { getMarketSettings, refreshNeededForFinalPrices, type RefreshReport } from "@/core/market";
import { marketRunner } from "@/features/market/runner";
import { Decimal } from "@/core/model/decimal";
import {
  SECTION_LABELS,
  buildSnapshot,
  diffSnapshots,
  groupDifferences,
  lastCompleteDay,
  lineCount,
  parseSnapshot,
  sectionsNotCompared,
  serializeSnapshot,
  type ResultsSnapshot,
  type SectionId,
  type SnapshotDifference,
  type SnapshotRecord,
  type SnapshotValue,
} from "@/core/snapshot";
import { pickFiles, pickSavePath, readBytes, statementsDir, writeBytes } from "@/platform";
import { asWritten, t, type StringKey } from "@/strings";
import { dayTime } from "@/strings/format";
import { Button, Card, Dialog, ErrorText } from "@/ui/primitives";
import { fmtDate } from "@/ui/format";
import { SaidLine } from "@/ui/TaskLine";

/** Rows shown per section before the rest is summarised. */
const SHOWN_PER_SECTION = 300;

export interface Comparison {
  file: string;
  saved: ResultsSnapshot;
  differences: SnapshotDifference[];
  notCompared: SectionId[];
}

/**
 * Rebuild check. Export the results before Delete all data; after the rebuild, compare with the export. The export is a
 * JSON file outside the database, so Delete all data leaves it alone. It is written as of the last complete day, the latest every
 * price source has closed: a price dated after it can still change, and a rebuild later would read the new one.
 */
export function RebuildCheck() {
  const { db } = useDb();
  const qc = useQueryClient();
  const [busy, setBusy] = useState<"save" | "compare" | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  /** What in a saved snapshot is not final: prices the refresh before it could not settle. */
  const [notFinal, setNotFinal] = useState<string[]>([]);
  const [error, setError] = useState<unknown>(null);
  const [comparison, setComparison] = useState<Comparison | null>(null);

  async function save() {
    setBusy("save");
    setError(null);
    setMsg(null);
    setNotFinal([]);
    try {
      // the last day every feed has closed: prices and rates dated after it are provisional
      const asOf = lastCompleteDay();
      // ask for the file first, so a cancel costs nothing
      const path = await pickSavePath({ defaultName: `results-snapshot-${asOf}.json`, extensions: ["json"], title: t("settings.check.exportDialog"), defaultDir: await statementsDir() });
      if (path === null) {
        setMsg(t("app.state.cancelled"));
        return;
      }
      // its prices are final once a full refresh has run after the close: run the normal one first when none has
      let unsettled: string[] = [];
      if (refreshNeededForFinalPrices(await getMarketSettings(db), asOf)) {
        setMsg(t("settings.check.refreshingFirst", { date: asOf }));
        try {
          unsettled = notFinalAfter(await marketRunner(db).refresh({}), asOf);
        } catch (e) {
          unsettled = [t("settings.check.refreshFailed", { why: e instanceof Error ? e.message : String(e), date: asOf })];
        }
        await qc.invalidateQueries();
      }
      setMsg(t("settings.check.working"));
      const snapshot = await buildSnapshot(db, asOf);
      await writeBytes(path, new TextEncoder().encode(serializeSnapshot(snapshot)));
      setMsg(t("settings.check.exported", { count: lineCount(snapshot), date: asOf, path }));
      setNotFinal(unsettled);
    } catch (e) {
      setError(e);
      setMsg(null);
    } finally {
      setBusy(null);
    }
  }

  async function compare() {
    setBusy("compare");
    setError(null);
    setMsg(null);
    setNotFinal([]);
    try {
      const [path] = await pickFiles({ multiple: false, extensions: ["json"], title: t("settings.check.chooseDialog"), defaultPath: await statementsDir() });
      if (!path) {
        setMsg(t("app.state.cancelled"));
        return;
      }
      const saved = parseSnapshot(new TextDecoder().decode(await readBytes(path)));
      setMsg(t("settings.check.workingAsOf", { date: saved.asOf }));
      // as the version of the app that wrote the file worked them out
      const now = await buildSnapshot(db, saved.asOf, saved.version);
      setComparison({ file: path, saved, differences: diffSnapshots(saved, now), notCompared: sectionsNotCompared(saved, now) });
      setMsg(null);
    } catch (e) {
      setError(e);
      setMsg(null);
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card className="mt-4 p-4">
      <h2 className="mb-1 text-sm font-semibold">{t("settings.check.title")}</h2>
      <p className="mb-2 text-xs text-neutral-500">{t("settings.check.intro")}</p>
      <p className="mb-3 text-xs text-neutral-500">{t("settings.check.asOf", { date: lastCompleteDay() })}</p>
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" disabled={busy !== null} onClick={() => void runJob(t("settings.jobs.results"), save).catch(setError)}>
          {busy === "save" ? t("settings.check.exporting") : t("settings.check.export")}
        </Button>
        <Button disabled={busy !== null} onClick={() => void runJob(t("settings.jobs.compare"), compare).catch(setError)}>
          {busy === "compare" ? t("settings.check.comparing") : t("settings.check.compare")}
        </Button>
      </div>
      <SaidLine text={msg} className="mt-3" />
      {notFinal.length > 0 && (
        <ul className="mt-1 space-y-0.5 text-xs text-amber-700 dark:text-amber-400">
          {notFinal.map((l) => (
            <li key={l}>{l}</li>
          ))}
        </ul>
      )}
      <div className="mt-2">
        <ErrorText error={error} />
      </div>
      <Dialog open={comparison !== null} onClose={() => setComparison(null)} title={t("settings.check.title")} width="max-w-5xl">
        {comparison && <ComparisonView c={comparison} />}
      </Dialog>
    </Card>
  );
}

/** What the refresh before a results export left not final, one line each. */
export function notFinalAfter(r: RefreshReport, asOf: string): string[] {
  const out: string[] = [];
  if (r.errors.length > 0) out.push(t("settings.check.notRefreshed", { date: asOf, list: r.errors.join("; ") }));
  if (r.incompleteHistory.length > 0) out.push(t("settings.check.historyIncomplete", { list: r.incompleteHistory.map((h) => h.name).join("; ") }));
  return out;
}

export function ComparisonView({ c }: { c: Comparison }) {
  const groups = groupDifferences(c.differences);
  const name = asWritten(c.file.split(/[\\/]/).pop() ?? c.file);
  return (
    <div className="flex max-h-[75vh] flex-col gap-3 overflow-y-auto text-sm">
      <p className="text-xs text-neutral-500">
        {c.saved.createdAt ? t("settings.check.aboutSaved", { name, date: c.saved.asOf, saved: dayTime(c.saved.createdAt) }) : t("settings.check.about", { name, date: c.saved.asOf })}
      </p>
      {c.differences.length === 0 ? (
        <p className="font-medium text-emerald-700 dark:text-emerald-400">{t("settings.check.noDifferences")}</p>
      ) : (
        <>
          <p>
            <span className="font-medium">{t("settings.check.differences", { count: c.differences.length, sections: t("settings.check.inSections", { count: groups.length }) })}</span> {t("settings.check.differencesHint")}
          </p>
          {groups.map((g) => (
            <details key={g.section} className="rounded-md border border-neutral-200 dark:border-neutral-800" open={groups.length === 1}>
              <summary className="cursor-pointer px-3 py-2 text-sm font-medium">
                {SECTION_LABELS[g.section]} <span className="num text-neutral-500">· {g.differences.length}</span>
              </summary>
              <DifferenceTable rows={g.differences} />
            </details>
          ))}
        </>
      )}
      {c.notCompared.length > 0 && (
        <p className="text-xs text-neutral-500">{t("settings.check.notCompared", { list: c.notCompared.map((s) => SECTION_LABELS[s]).join(", ") })}</p>
      )}
    </div>
  );
}

function DifferenceTable({ rows }: { rows: SnapshotDifference[] }) {
  const shown = rows.slice(0, SHOWN_PER_SECTION);
  return (
    <div className="overflow-x-auto border-t border-neutral-200 dark:border-neutral-800">
      <table className="w-full text-xs">
        <thead>
          <tr className="text-left text-neutral-500">
            <th className="px-3 py-1.5 font-medium">{t("settings.check.columns.line")}</th>
            <th className="px-3 py-1.5 font-medium">{t("settings.check.columns.figure")}</th>
            <th className="px-3 py-1.5 font-medium">{t("settings.check.columns.inExport")}</th>
            <th className="px-3 py-1.5 font-medium">{t("settings.check.columns.now")}</th>
            <th className="px-3 py-1.5 text-right font-medium">{t("settings.check.columns.difference")}</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((d, i) => (
            <tr key={i} className="border-t border-neutral-100 align-top dark:border-neutral-800">
              <td className="px-3 py-1.5 break-words">{d.key}</td>
              <td className="px-3 py-1.5 text-neutral-500">{d.field !== null ? fieldLabel(d.section, d.field) : d.change === "added" ? t("settings.check.newLine") : t("settings.check.lineGone")}</td>
              <td className="num px-3 py-1.5 break-all">{show(d.before, d.change === "added", d.section)}</td>
              <td className="num px-3 py-1.5 break-all">{show(d.after, d.change === "removed", d.section)}</td>
              <td className="num px-3 py-1.5 text-right whitespace-nowrap">{delta(d)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length > shown.length && <p className="px-3 py-2 text-xs text-neutral-500">{t("settings.check.showingFirst", { shown: shown.length, total: rows.length })}</p>}
    </div>
  );
}

/** A figure's name in an export, in plain words: the names are the export's own (values, not texts), so each gets a label here. */
const FIELD_KEYS: Record<string, StringKey> = {
  type: "settings.check.fields.type",
  currency: "settings.check.fields.currency",
  country: "settings.check.fields.country",
  status: "settings.check.fields.status",
  closedAt: "settings.check.fields.closedAt",
  rows: "settings.check.fields.rows",
  hand: "settings.check.fields.hand",
  amount: "settings.check.fields.amount",
  fees: "settings.check.fields.fees",
  taxes: "settings.check.fields.taxes",
  quantity: "settings.check.fields.quantity",
  printed: "settings.check.fields.printed",
  ledger: "settings.check.fields.ledger",
  difference: "settings.check.fields.difference",
  costInr: "settings.check.fields.costInr",
  valueInr: "settings.check.fields.valueInr",
  sales: "settings.check.fields.sales",
  proceedsInr: "settings.check.fields.proceedsInr",
  gainInr: "settings.check.fields.gainInr",
  shortTermInr: "settings.check.fields.shortTermInr",
  longTermInr: "settings.check.fields.longTermInr",
  npsInr: "settings.check.fields.npsInr",
  totalInr: "settings.check.fields.totalInr",
  unpriced: "settings.check.fields.unpriced",
  checkpointDate: "settings.check.fields.checkpointDate",
  source: "settings.check.fields.source",
  date: "settings.check.fields.date",
  measure: "settings.check.fields.measure",
  statement: "settings.check.fields.statement",
  links: "settings.check.fields.links",
  confirmed: "settings.check.fields.confirmed",
  kind: "settings.check.fields.kind",
  state: "settings.check.fields.state",
  assetClass: "settings.check.fields.assetClass",
  priceSource: "settings.check.fields.priceSource",
  manualValued: "settings.check.fields.manualValued",
  gold: "settings.check.fields.gold",
  price: "settings.check.fields.price",
  value: "settings.check.fields.value",
  baseCurrency: "settings.check.fields.baseCurrency",
  staleDays: "settings.check.fields.staleDays",
  esopVestedInNetWorth: "settings.check.fields.esopVestedInNetWorth",
  benchmarks: "settings.check.fields.benchmarks",
  percent: "settings.check.fields.percent",
  targetAmount: "settings.check.fields.targetAmount",
  targetDate: "settings.check.fields.targetDate",
  expectedReturnPct: "settings.check.fields.expectedReturnPct",
};

/** "maturityDate" → "maturity date": a name with no label of its own, in words. */
const inWords = (name: string): string => name.replace(/[._]+/g, " ").replace(/([a-z0-9])([A-Z])/g, "$1 $2").toLowerCase();

function fieldLabel(section: SectionId, field: string): string {
  if (section === "settings" && field === "links") return t("settings.check.fields.goalLinks");
  if (Object.hasOwn(FIELD_KEYS, field)) return t(FIELD_KEYS[field]!);
  if (field.startsWith("terms.")) return t("settings.check.fields.terms", { name: inWords(field.slice(6)) });
  if (field.startsWith("params.")) return t("settings.check.fields.params", { name: inWords(field.slice(7)) });
  const words = inWords(field);
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function show(v: SnapshotValue | SnapshotRecord, absent: boolean, section: SectionId): string {
  if (absent) return t("settings.check.notThere");
  if (v === null) return t("settings.check.noValue");
  if (typeof v === "boolean") return v ? t("terms.actions.yes") : t("terms.actions.no");
  if (typeof v === "object") return Object.entries(v).map(([k, x]) => t("settings.check.valueOf", { field: fieldLabel(section, k), value: show(x, false, section) })).join("; ");
  // a day is shown as the app shows days; every other figure as the export holds it, to the last digit
  if (typeof v === "string" && ISO_DAY.test(v)) return fmtDate(v);
  return String(v);
}

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const NUMBER = /^-?\d+(\.\d+)?$/;

/** After less before, when both are numbers. */
function delta(d: SnapshotDifference): string {
  const num = (v: SnapshotValue | SnapshotRecord): Decimal | null => (typeof v === "number" ? new Decimal(v) : typeof v === "string" && NUMBER.test(v) ? new Decimal(v) : null);
  const b = num(d.before);
  const a = num(d.after);
  if (a === null || b === null) return "";
  const x = a.minus(b);
  return `${x.gt(0) ? "+" : ""}${x.toFixed()}`;
}
