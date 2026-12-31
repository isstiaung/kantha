// Settings → Rebuild from statements…: the whole rebuild in one go, with one confirmation. Export the results (as
// of the last complete day), save the decisions, delete all data (a backup first), load the decisions,
// import the statements folder (every file, as the folder import plans it, with the copies the app kept of files imported before
// that the folder no longer holds, so every saved decision finds its files), refresh all prices until every history is complete
// (three tries at most), and compare with the snapshot. Every file goes to Documents/statements under a dated name. A step that
// fails stops the run where it is; the data stays as that step left it. A run that did not reach its end, the app closed in the
// middle included, can be carried on from its step (core/rebuild/unfinished).
import { useEffect, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useLocation } from "react-router";
import { useViewState } from "@/app/viewState";
import { useDb } from "@/app/DbProvider";
import { runJob } from "@/app/jobs";
import { useJobs } from "@/app/runGuard";
import { APP_FILE_NAME } from "@/core/appName";
import { afterPricesFetched } from "@/core/decisions";
import { RunPasswords, type LineRunState, type PlanLine } from "@/core/importers/folder";
import { getMarketSettings, instrumentsNeedingPrices, instrumentsToCheckAfterImport, lastCompleteDay, refreshNeededForFinalPrices } from "@/core/market";
import * as repo from "@/core/repo";
import { carryOnRebuild, rebuildEnded, rebuildFromStatements, waitingReport, type MissingCopy, type RebuildIo, type StepDone } from "@/core/rebuild/fromStatements";
import { forgetUnfinishedRebuild, rebuildReached, spareCopies, unfinishedRebuild, type RebuildStage, type UnfinishedRebuild } from "@/core/rebuild/unfinished";
import { buildSnapshot, diffSnapshots, lineCount, parseSnapshot, serializeSnapshot, sectionsNotCompared, type ResultsSnapshot } from "@/core/snapshot";
import { archiveStatement, fileDay, folderEntries, readBytes } from "@/features/import/folderRun";
import { usePasswordPrompt } from "@/features/import/usePasswordPrompt";
import { savedPasswords } from "@/features/import/savedPasswords";
import { marketRunner, replacingData } from "@/features/market/runner";
import { createBackupAt, importsDir, listDirRecursive, removeFile, statementsDir, writeBytes } from "@/platform";
import { useConfirm } from "@/ui/confirm";
import { asWritten, t, type StringKey } from "@/strings";
import { dayTime } from "@/strings/format";
import { Badge, Button, Card, Dialog, ProgressBar } from "@/ui/primitives";
import { ComparisonView, notFinalAfter, type Comparison } from "./RebuildCheck";

type StepId = "snapshot" | "setup" | "startOver" | "load" | "import" | "prices" | "compare";
type StepState = "pending" | "running" | "done" | "problems" | "before" | "failed";

const STEPS: readonly { id: StepId; label: StringKey }[] = [
  { id: "snapshot", label: "settings.rebuild.steps.snapshot" },
  { id: "setup", label: "settings.rebuild.steps.setup" },
  { id: "startOver", label: "settings.rebuild.steps.startOver" },
  { id: "load", label: "settings.rebuild.steps.load" },
  { id: "import", label: "settings.rebuild.steps.import" },
  { id: "prices", label: "settings.rebuild.steps.prices" },
  { id: "compare", label: "settings.rebuild.steps.compare" },
];
const STAGE_LABEL = Object.fromEntries(STEPS.map((s) => [s.id, s.label])) as Record<RebuildStage, StringKey>;
/** The step that saves the backup and deletes the data: a run stopped after it began has changed the data. */
const BACKUP_STEP = STEPS.findIndex((s) => s.id === "startOver") + 1;

const STEP_STATE: Record<StepState, StringKey> = { pending: "settings.rebuild.state.waiting", running: "settings.rebuild.state.running", done: "settings.rebuild.state.done", problems: "settings.rebuild.state.problems", before: "settings.rebuild.state.before", failed: "settings.rebuild.state.failed" };
const LINE_STATE: Record<LineRunState | "waiting", StringKey> = {
  waiting: "settings.rebuild.state.waiting",
  running: "settings.rebuild.state.importing",
  done: "settings.rebuild.state.imported",
  skipped: "settings.rebuild.state.skipped",
  failed: "settings.rebuild.state.failed",
};

const PRICE_TRIES = 3;
const TONE: Record<StepState, "neutral" | "blue" | "green" | "amber" | "red"> = { pending: "neutral", running: "blue", done: "green", problems: "amber", before: "neutral", failed: "red" };

/** Local date and time for file names: 2026-11-06-2130. */
function stamp(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}`;
}

class StepFailed extends Error {}

/** What another page opens Settings with: the notice of an unfinished rebuild asks for this section, which is far down the page. */
export interface SettingsOpenState {
  rebuild?: boolean;
}
/** What the reader does that says where on the page they want to be. */
const TOUCHES = ["wheel", "pointerdown", "keydown", "touchstart"] as const;

export function RebuildFromStatements() {
  const { db } = useDb();
  const qc = useQueryClient();
  const [ask, confirmDialog] = useConfirm();
  const [askPassword, passwordDialog] = usePasswordPrompt();
  const [running, setRunning] = useState(false);
  const [steps, setSteps] = useState<Record<StepId, { state: StepState; text: string }> | null>(null);
  const [lines, setLines] = useState<{ line: PlanLine; state: LineRunState | "waiting"; text: string }[]>([]);
  const [stopped, setStopped] = useState<string | null>(null);
  const [comparison, setComparison] = useState<Comparison | null>(null);
  const [showComparison, setShowComparison] = useState(false);
  const [waitingLines, setWaitingLines] = useState<string[]>([]);
  const jobs = useJobs();
  // a rebuild that did not reach its end, this one or one the app was closed in the middle of
  const unfinished = useQuery({ queryKey: ["rebuildUnfinished"], queryFn: () => unfinishedRebuild(db) });
  // set the moment step 3 starts deleting: from then on a failure cannot say "nothing was deleted"
  const wipeStarted = useRef(false);

  // asked for by the notice above every page: the section is brought under the Back line, once (a page come back to keeps its scroll)
  const wanted = (useLocation().state as SettingsOpenState | null)?.rebuild === true;
  const [shownWanted, setShownWanted] = useViewState("rebuild.shownWanted", false);
  const section = useRef<HTMLDivElement>(null);
  const loaded = unfinished.isSuccess;
  useEffect(() => {
    const el = section.current;
    if (!wanted || shownWanted || !loaded || !el) return;
    setShownWanted(true);
    const show = () => el.scrollIntoView({ block: "start" });
    requestAnimationFrame(show);
    // what is above it may still be loading and would push it down: it is kept in place for a moment, unless the page is touched first
    const watch = new ResizeObserver(show);
    if (el.parentElement) watch.observe(el.parentElement);
    const stop = () => {
      watch.disconnect();
      clearTimeout(late);
      for (const e of TOUCHES) window.removeEventListener(e, stop);
    };
    const late = setTimeout(stop, 1500);
    for (const e of TOUCHES) window.addEventListener(e, stop, { passive: true });
  }, [wanted, shownWanted, loaded, setShownWanted]);

  const mark = (id: StepId, state: StepState, text = "") => setSteps((s) => (s ? { ...s, [id]: { state, text } } : s));

  async function step<T>(id: StepId, fn: (say: (text: string) => void) => Promise<StepDone<T>>): Promise<T> {
    mark(id, "running");
    try {
      const { value, text, problem } = await fn((said) => mark(id, "running", said));
      mark(id, problem ? "problems" : "done", text);
      return value;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      mark(id, "failed", message);
      const n = STEPS.findIndex((s) => s.id === id) + 1;
      // nothing was changed unless the deleting had begun: then say exactly what
      const after = n > BACKUP_STEP ? t("settings.rebuild.stoppedAfterDeleting", { backupStep: BACKUP_STEP }) : wipeStarted.current ? t("settings.rebuild.stoppedWhileDeleting", { backupStep: BACKUP_STEP }) : t("settings.rebuild.stoppedUnchanged");
      setStopped(`${t("settings.rebuild.stopped", { number: n, step: t(STEPS[n - 1]!.label), why: message })} ${after}`);
      throw new StepFailed(message);
    }
  }

  /** Clears what the last run said and shows the steps, those before `from` as done before. */
  function begin(from: StepId) {
    setRunning(true);
    wipeStarted.current = from !== "snapshot";
    setStopped(null);
    setComparison(null);
    setWaitingLines([]);
    setLines([]);
    const first = STEPS.findIndex((s) => s.id === from);
    setSteps(Object.fromEntries(STEPS.map((s, i) => [s.id, { state: i < first ? "before" : "pending", text: "" }])) as Record<StepId, { state: StepState; text: string }>);
  }

  /** What a rebuild reads and writes on this computer; `named` gives the paths this run saves to. */
  const ioFor = (named: { results: RebuildIo["results"]; setup: string; backup: string }): RebuildIo => ({
    folderEntries: async () => (await folderEntries()).entries,
    read: readBytes,
    readKept: readBytes,
    fileDay,
    passwords: new RunPasswords(askPassword, savedPasswords),
    results: named.results,
    saveSetup: async (text) => {
      await writeBytes(named.setup, new TextEncoder().encode(text));
      return named.setup;
    },
    readSetup: async (path) => new TextDecoder().decode(await readBytes(path)),
    backup: () => createBackupAt(named.backup),
    wipe: async (note) => {
      wipeStarted.current = true;
      await replacingData(db, () => repo.resetAllData(db, { note }));
      await qc.invalidateQueries();
    },
    changed: () => qc.invalidateQueries(),
    archive: archiveStatement,
    onPlan: (plan) => setLines(plan.lines.map((line) => ({ line, state: line.status === "new" ? "waiting" : "skipped", text: line.detail }))),
    onLine: (id, state, text) => setLines((ls) => ls.map((l) => (l.line.id === id ? { ...l, state, text } : l))),
    afterLine: async (_id, state) => {
      if (state !== "done") return;
      const need = await instrumentsNeedingPrices(db, await instrumentsToCheckAfterImport(db));
      if (need.length === 0) return;
      const report = await marketRunner(db).fetchMissing(need.map((n) => n.instrument.id));
      if (report) await afterPricesFetched(db);
    },
  });

  // 6. every price, again while any history is incomplete
  const refreshPrices = () =>
    step("prices", async (say) => {
      let incomplete: string[] = [];
      let errors: string[] = [];
      for (let i = 1; i <= PRICE_TRIES; i++) {
        say(i === 1 ? t("settings.rebuild.refreshing") : t("settings.rebuild.refreshingAgain", { number: i, tries: PRICE_TRIES }));
        const report = await marketRunner(db).refresh({ onProgress: (m) => say(m) });
        await afterPricesFetched(db);
        incomplete = report.incompleteHistory.map((h) => h.name);
        errors = report.errors;
        if (incomplete.length === 0) break;
      }
      await rebuildReached(db, "compare");
      await qc.invalidateQueries();
      const bits = [incomplete.length === 0 ? t("settings.rebuild.historiesComplete") : t("settings.rebuild.historiesIncomplete", { tries: PRICE_TRIES, list: incomplete.join(", ") })];
      if (errors.length) bits.push(t("settings.rebuild.notRefreshed", { list: errors.join("; ") }));
      return { value: null, text: bits.join(" "), problem: incomplete.length > 0 || errors.length > 0 };
    });

  // 7. the snapshot again, from the rebuilt data, as of the saved day; then the rebuild has reached its end
  const compareWith = (path: string, savedResults: () => Promise<ResultsSnapshot>, missing: readonly MissingCopy[]) =>
    step("compare", async () => {
      const saved = await savedResults();
      const now = await buildSnapshot(db, saved.asOf);
      const c: Comparison = { file: path, saved, differences: diffSnapshots(saved, now), notCompared: sectionsNotCompared(saved, now) };
      setComparison(c);
      // decisions still waiting are differences the comparison cannot name: said plainly, with the files they need
      const waiting = await waitingReport(db, missing);
      setWaitingLines(waiting.lines);
      await rebuildEnded(db);
      await clearSpareCopies();
      return { value: null, text: [c.differences.length === 0 ? t("settings.rebuild.noDifferences") : t("settings.rebuild.differences", { count: c.differences.length }), ...waiting.lines].join(" ") };
    });

  /** Each statement was kept again as it was imported: the copies from before the rebuild go. Never a reason to fail the run. */
  async function clearSpareCopies() {
    try {
      const dir = await importsDir();
      const stored = (await repo.listImportBatches(db)).flatMap((b) => (b.storedPath ? [b.storedPath] : []));
      for (const spare of spareCopies(await listDirRecursive(dir), stored)) await removeFile(`${dir}/${spare}`);
    } catch {
      // a copy left twice takes room and nothing else
    }
  }

  async function working(from: StepId, fn: () => Promise<void>) {
    try {
      await runJob(t("settings.rebuild.runName"), async () => {
        begin(from);
        await fn();
      });
    } catch (e) {
      // a step that failed has said where; anything else stopped the run before its first step
      if (!(e instanceof StepFailed)) setStopped(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
      await qc.invalidateQueries({ queryKey: ["rebuildUnfinished"] });
    }
  }

  async function run() {
    const ok = await ask(
      <>
        <p>{t("settings.rebuild.confirm")}</p>
        <p className="mt-2 text-neutral-500">{t("settings.rebuild.confirmHint")}</p>
      </>,
      t("settings.rebuild.confirmAction"),
    );
    if (!ok) return;
    const at = stamp();
    await working("snapshot", async () => {
      const dir = await statementsDir();
      if (!dir || !/[\\/]statements$/.test(dir)) throw new Error(t("settings.rebuild.noFolder"));
      const file = (name: string) => `${dir}/${name}`;
      const resultsPath = file(`results-snapshot-${at}.json`);

      // 1. what the data gives now, as of the last day every price feed has closed
      const saved = await step<ResultsSnapshot>("snapshot", async (say) => {
        const asOf = lastCompleteDay();
        let notFinal: string[] = [];
        if (refreshNeededForFinalPrices(await getMarketSettings(db), asOf)) {
          say(t("settings.check.refreshingFirst", { date: asOf }));
          notFinal = notFinalAfter(await marketRunner(db).refresh({}), asOf);
        }
        say(t("settings.check.working"));
        const snapshot = await buildSnapshot(db, asOf);
        await writeBytes(resultsPath, new TextEncoder().encode(serializeSnapshot(snapshot)));
        return { value: snapshot, text: [t("settings.rebuild.exported", { count: lineCount(snapshot), date: asOf, path: resultsPath }), ...notFinal].join(" ") };
      });

      // 2-5. the setup saved; the kept copies of files imported before but no longer in the folder held; a backup, then the
      // wipe; the setup loaded; every statement in the folder and every kept copy imported, in the plan's order, the prices
      // each brings fetched before the next; which decisions are left waiting, and for what (src/core/rebuild)
      const io = ioFor({ results: { path: resultsPath, asOf: saved.asOf }, setup: file(`setup-${at}.json`), backup: file(`${APP_FILE_NAME}-backup-${at}.zip`) });
      const rebuilt = await rebuildFromStatements(db, io, step);
      await refreshPrices();
      await compareWith(resultsPath, async () => saved, rebuilt.missing);
    });
  }

  /** The rest of a rebuild that did not reach its end, from the step it was at. */
  async function carryOn(note: UnfinishedRebuild) {
    await working(note.stage, async () => {
      const importing = note.stage === "load" || note.stage === "import";
      const missing = importing ? (await carryOnRebuild(db, note, ioFor({ results: note.results, setup: note.setupPath, backup: note.backupPath }), step)).missing : (note.missing ?? []);
      if (note.stage !== "compare") await refreshPrices();
      await compareWith(note.results.path, async () => parseSnapshot(new TextDecoder().decode(await readBytes(note.results.path))), missing);
    });
  }

  async function leaveAsItIs() {
    if (!(await ask(t("settings.rebuild.unfinished.leaveConfirm"), t("settings.rebuild.unfinished.leave")))) return;
    await forgetUnfinishedRebuild(db);
    await qc.invalidateQueries({ queryKey: ["rebuildUnfinished"] });
  }

  const note = running ? null : (unfinished.data ?? null);
  const toImport = lines.filter((l) => l.line.status === "new");

  return (
    <div ref={section} className="scroll-mt-12">
      <Card className="mt-4 p-4">
        {confirmDialog}
        {passwordDialog}
        <h2 className="mb-1 text-sm font-semibold">{t("settings.rebuild.title")}</h2>
        <p className="mb-3 text-xs text-neutral-500">{t("settings.rebuild.intro")}</p>
        {note && (
          <div role="status" className="mb-3 rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-900 dark:border-amber-800 dark:bg-amber-950 dark:text-amber-200">
            <p className="font-medium">{t("settings.rebuild.unfinished.title", { date: dayTime(note.startedAt) })}</p>
            <p className="mt-1">{t("settings.rebuild.unfinished.what", { step: t(STAGE_LABEL[note.stage]) })}</p>
            <p className="mt-1 break-all">{t("settings.rebuild.unfinished.backup", { path: note.backupPath })}</p>
            <div className="mt-2 flex flex-wrap gap-2">
              <Button size="sm" variant="primary" disabled={jobs.size > 0} onClick={() => void carryOn(note)}>
                {t("settings.rebuild.unfinished.carryOn")}
              </Button>
              <Button size="sm" disabled={jobs.size > 0} onClick={() => void leaveAsItIs()}>
                {t("settings.rebuild.unfinished.leave")}
              </Button>
            </div>
          </div>
        )}
        {/* not while one is unfinished: a second one would save the half-built data as "your data" */}
        <Button variant="danger" disabled={running || jobs.size > 0 || !unfinished.isSuccess || note !== null} onClick={() => void run()}>
          {running ? t("settings.rebuild.running") : t("settings.rebuild.start")}
        </Button>
        {steps && (
          <ol className="mt-3 space-y-1.5 text-xs">
            {STEPS.map((s, i) => (
              <li key={s.id}>
                <div className="flex items-center gap-2">
                  <span className="w-4 text-right text-neutral-500">{t("settings.rebuild.stepNumber", { number: i + 1 })}</span>
                  <span className="font-medium">{t(s.label)}</span>
                  <Badge tone={TONE[steps[s.id].state]}>{t(STEP_STATE[steps[s.id].state])}</Badge>
                </div>
                {steps[s.id].text && <div className="ml-6 break-all text-neutral-600 dark:text-neutral-400">{steps[s.id].text}</div>}
                {s.id === "import" && steps.import.state === "running" && toImport.length > 0 && (
                  <ProgressBar done={toImport.filter((l) => l.state !== "waiting" && l.state !== "running").length} total={toImport.length} className="ml-6 mt-1 max-w-md" />
                )}
                {s.id === "import" && lines.length > 0 && (
                  <details className="ml-6 mt-1">
                    <summary className="cursor-pointer text-neutral-500">
                      {t("settings.rebuild.importedOf", { done: lines.filter((l) => l.state === "done").length, total: toImport.length })}
                    </summary>
                    <ul className="mt-1 max-h-64 space-y-0.5 overflow-auto">
                      {lines.map((l) => (
                        <li key={l.line.id} className="flex gap-2">
                          <span className="w-16 shrink-0 text-neutral-500">{t(LINE_STATE[l.state])}</span>
                          <span className="break-all">
                            {l.line.hint?.part ? t("settings.rebuild.linePart", { file: asWritten(l.line.file.relPath), part: l.line.hint.part }) : l.line.file.relPath}: <span className="text-neutral-500">{l.text}</span>
                            {l.line.warnings?.map((w) => (
                              <span key={w} className="block text-amber-700 dark:text-amber-300">
                                {t("settings.rebuild.warning", { warning: w })}
                              </span>
                            ))}
                          </span>
                        </li>
                      ))}
                    </ul>
                  </details>
                )}
              </li>
            ))}
          </ol>
        )}
        {stopped && <div className="mt-3 text-xs text-red-700 dark:text-red-400">{stopped}</div>}
        {comparison && (
          <div className="mt-3 text-xs">
            {comparison.differences.length === 0 ? (
              <span className="font-medium text-emerald-700 dark:text-emerald-400">{t("settings.rebuild.noDifferencesLong")}</span>
            ) : (
              <Button size="sm" onClick={() => setShowComparison(true)}>
                {t("settings.rebuild.showDifferences", { count: comparison.differences.length })}
              </Button>
            )}
          </div>
        )}
        {waitingLines.length > 0 && (
          <div className="mt-2 space-y-0.5 text-xs text-amber-700 dark:text-amber-300">
            {waitingLines.map((l) => (
              <p key={l}>{l}</p>
            ))}
          </div>
        )}
        <Dialog open={showComparison && comparison !== null} onClose={() => setShowComparison(false)} title={t("settings.rebuild.title")} width="max-w-5xl">
          {comparison && <ComparisonView c={comparison} />}
        </Dialog>
      </Card>
    </div>
  );
}
