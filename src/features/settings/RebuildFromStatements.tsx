// Settings → Rebuild from statements…: the whole start-over in one go, with one confirmation. Save a results snapshot (as
// of the last complete day), save the setup, start over (a backup first, as Start over takes it), load the setup,
// import the statements folder (every file, as the folder import plans it), refresh all prices until every history is complete
// (three tries at most), and compare with the snapshot. Every file goes to Documents/statements under a dated name. A step that
// fails stops the run where it is; the data stays as that step left it.
import { useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useDb } from "@/app/DbProvider";
import { useGuardWhileRunning } from "@/app/runGuard";
import { afterPricesFetched, loadSetup, parseSetup, serialiseSetup } from "@/core/decisions";
import { planFolder, runFolderPlan, RunPasswords, type LineRunState, type PlanLine } from "@/core/importers/folder";
import { withLedgerLock } from "@/core/ledgerLock";
import { getMarketSettings, instrumentsNeedingPrices, instrumentsToCheckAfterImport, lastCompleteDay, refreshNeededForFinalPrices } from "@/core/market";
import * as repo from "@/core/repo";
import { buildSnapshot, diffSnapshots, lineCount, serializeSnapshot, sectionsNotCompared, type ResultsSnapshot } from "@/core/snapshot";
import { archiveStatement, fileDay, folderEntries, readBytes } from "@/features/import/folderRun";
import { usePasswordPrompt } from "@/features/import/usePasswordPrompt";
import { marketRunner, replacingData } from "@/features/market/runner";
import { clearDir, createBackupAt, importsDir, statementsDir, writeBytes } from "@/platform";
import { useConfirm } from "@/ui/confirm";
import { fmtDate } from "@/ui/format";
import { Badge, Button, Card, Dialog } from "@/ui/primitives";
import { ComparisonView, notFinalAfter, type Comparison } from "./RebuildCheck";

type StepId = "snapshot" | "setup" | "startOver" | "load" | "import" | "prices" | "compare";
type StepState = "pending" | "running" | "done" | "failed";

const STEPS: readonly { id: StepId; label: string }[] = [
  { id: "snapshot", label: "Save a results snapshot" },
  { id: "setup", label: "Save the setup" },
  { id: "startOver", label: "Start over (backup first)" },
  { id: "load", label: "Load the setup" },
  { id: "import", label: "Import the statements folder" },
  { id: "prices", label: "Refresh all prices" },
  { id: "compare", label: "Compare with the snapshot" },
];

const PRICE_TRIES = 3;
const TONE: Record<StepState, "neutral" | "blue" | "green" | "red"> = { pending: "neutral", running: "blue", done: "green", failed: "red" };

/** Local date and time for file names: 2026-11-06-2130. */
function stamp(now = new Date()): string {
  const p = (n: number) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}-${p(now.getHours())}${p(now.getMinutes())}`;
}

class StepFailed extends Error {}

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
  useGuardWhileRunning("Rebuild from statements", running);
  // set the moment step 3 starts deleting: from then on a failure cannot say "nothing was deleted"
  const wipeStarted = useRef(false);

  const mark = (id: StepId, state: StepState, text = "") => setSteps((s) => (s ? { ...s, [id]: { state, text } } : s));

  async function step<T>(id: StepId, fn: (say: (text: string) => void) => Promise<{ value: T; text: string }>): Promise<T> {
    mark(id, "running");
    try {
      const { value, text } = await fn((t) => mark(id, "running", t));
      mark(id, "done", text);
      return value;
    } catch (e) {
      const message = e instanceof Error ? e.message : String(e);
      mark(id, "failed", message);
      const n = STEPS.findIndex((s) => s.id === id) + 1;
      const after = n > 3 ? " The data is as that step left it; the backup from step 3 has everything as it was before." : wipeStarted.current ? " Deleting the data had started, so some or all of it may be gone; the backup from step 3 has everything as it was before." : " Nothing was deleted.";
      setStopped(`Stopped at step ${n}, ${STEPS[n - 1]!.label.toLowerCase()}: ${message}${after}`);
      throw new StepFailed(message);
    }
  }

  async function run() {
    const ok = await ask(
      <>
        <p>Rebuild everything from your statement files?</p>
        <p className="mt-2 text-neutral-500">
          The app saves a results snapshot and your setup, backs up the database, deletes all data, loads the setup, imports every statement in Documents/statements, refreshes all prices and compares the result with the snapshot. Each file
          is saved to Documents/statements under today's date. A step that fails stops the run there.
        </p>
      </>,
      "Rebuild",
    );
    if (!ok) return;
    setRunning(true);
    wipeStarted.current = false;
    setStopped(null);
    setComparison(null);
    setLines([]);
    setSteps(Object.fromEntries(STEPS.map((s) => [s.id, { state: "pending" as StepState, text: "" }])) as Record<StepId, { state: StepState; text: string }>);
    const at = stamp();
    try {
      const dir = await statementsDir();
      if (!dir || !/[\\/]statements$/.test(dir)) throw new Error("There is no Documents/statements folder to rebuild from. Nothing was changed.");
      const file = (name: string) => `${dir}/${name}`;

      // 1. what the data gives now, as of the last day every price feed has closed
      const saved = await step<ResultsSnapshot>("snapshot", async (say) => {
        const asOf = lastCompleteDay();
        let notFinal: string[] = [];
        if (refreshNeededForFinalPrices(await getMarketSettings(db), asOf)) {
          say(`Refreshing prices first, so those of ${fmtDate(asOf)} are final…`);
          notFinal = notFinalAfter(await marketRunner(db).refresh({}), asOf);
        }
        say("Building the snapshot…");
        const snapshot = await buildSnapshot(db, asOf);
        const path = file(`results-snapshot-${at}.json`);
        await writeBytes(path, new TextEncoder().encode(serializeSnapshot(snapshot)));
        return { value: snapshot, text: [`${lineCount(snapshot)} lines as of ${fmtDate(asOf)} saved to ${path}.`, ...notFinal].join(" ") };
      });

      // 2. every decision made by hand
      const setupText = await step("setup", async () => {
        const text = await serialiseSetup(db);
        const path = file(`setup-${at}.json`);
        await writeBytes(path, new TextEncoder().encode(text));
        const n = parseSetup(text).decisions.length;
        return { value: text, text: `${n} decision${n === 1 ? "" : "s"} saved to ${path}.` };
      });

      // 3. a backup, then the wipe, as Start over does it
      await step("startOver", async (say) => {
        const backup = file(`kantha-backup-${at}.zip`);
        say("Backing up…");
        await createBackupAt(backup);
        say("Deleting all data…");
        wipeStarted.current = true;
        await replacingData(db, () => repo.resetAllData(db));
        await clearDir(await importsDir());
        await qc.invalidateQueries();
        return { value: null, text: `Backup at ${backup}; the database is empty.` };
      });

      // 4. the decisions come back, waiting for their files
      await step("load", async () => {
        const r = await withLedgerLock(db, () => loadSetup(db, parseSetup(setupText)));
        await qc.invalidateQueries();
        return { value: null, text: `${r.applied} applied now, ${r.waiting} waiting for their statement files${r.failed ? `, ${r.failed} could not apply` : ""}.` };
      });

      // 5. every statement in the folder, in the plan's order; the prices each brings fetched before the next
      await step("import", async (say) => {
        const { entries } = await folderEntries();
        const plan = await planFolder(db, entries, { read: readBytes, fileDay, passwords: new RunPasswords(askPassword), onFile: (i, n, name) => say(name ? `Reading ${i + 1} of ${n}: ${name}` : "Importing…") });
        setLines(plan.lines.map((line) => ({ line, state: line.status === "new" ? "waiting" : "skipped", text: line.detail })));
        const r = await runFolderPlan(db, plan.lines, {
          read: readBytes,
          archive: archiveStatement,
          onLine: (id, state, text) => setLines((ls) => ls.map((l) => (l.line.id === id ? { ...l, state, text } : l))),
          afterLine: async (_id, state) => {
            if (state !== "done") return;
            const need = await instrumentsNeedingPrices(db, await instrumentsToCheckAfterImport(db));
            if (need.length === 0) return;
            const report = await marketRunner(db).fetchMissing(need.map((n) => n.instrument.id));
            if (report) await afterPricesFetched(db);
          },
        });
        await qc.invalidateQueries();
        // what waits for the user: a file no reader reads, one with no account (a guessed layout, two accounts alike), a line its
        // reader could not read (import it by hand), two downloads of one period to choose between
        const left = plan.lines.filter((l) => l.status === "unreadable" || l.status === "no_account" || l.status === "by_hand" || l.status === "choose");
        // files that look wrong against the others (a second download, the wrong year, a gap): said, not stopped for
        const doubtful = [...new Map(plan.lines.filter((l) => l.warnings?.length).map((l) => [l.file.sha256, `${l.file.relPath}: ${l.warnings!.join("; ")}`])).values()];
        if (r.failed.length > 0) throw new Error(`${r.failed.length} file${r.failed.length === 1 ? "" : "s"} failed: ${r.failed.map((f) => `${f.filename} (${f.message})`).join("; ")}.`);
        return { value: null, text: [`${r.done} imported${r.skipped ? `, ${r.skipped} with nothing to import` : ""}${left.length ? `; not imported (can't read, no account, to import by hand, or a download to choose): ${left.map((l) => l.file.relPath).join(", ")}` : ""}.`, ...r.after, ...(doubtful.length ? [`Check ${doubtful.length} file${doubtful.length === 1 ? "" : "s"}: ${doubtful.join(" | ")}`] : [])].join(" ") };
      });

      // 6. every price, again while any history is incomplete
      await step("prices", async (say) => {
        let incomplete: string[] = [];
        let errors: string[] = [];
        for (let i = 1; i <= PRICE_TRIES; i++) {
          say(i === 1 ? "Refreshing…" : `Some histories are incomplete; try ${i} of ${PRICE_TRIES}…`);
          const report = await marketRunner(db).refresh({ onProgress: (m) => say(m) });
          await afterPricesFetched(db);
          incomplete = report.incompleteHistory.map((h) => h.name);
          errors = report.errors;
          if (incomplete.length === 0) break;
        }
        await qc.invalidateQueries();
        const bits = [incomplete.length === 0 ? "Every price history is complete." : `Still incomplete after ${PRICE_TRIES} tries: ${incomplete.join(", ")}.`];
        if (errors.length) bits.push(`Not refreshed: ${errors.join("; ")}.`);
        return { value: null, text: bits.join(" ") };
      });

      // 7. the snapshot again, from the rebuilt data, as of the saved day
      await step("compare", async () => {
        const now = await buildSnapshot(db, saved.asOf);
        const c: Comparison = { file: file(`results-snapshot-${at}.json`), saved, differences: diffSnapshots(saved, now), notCompared: sectionsNotCompared(saved, now) };
        setComparison(c);
        return { value: null, text: c.differences.length === 0 ? "No differences." : `${c.differences.length} difference${c.differences.length === 1 ? "" : "s"}.` };
      });
    } catch (e) {
      // a step that failed has said where; anything else stopped the run before its first step
      if (!(e instanceof StepFailed)) setStopped(e instanceof Error ? e.message : String(e));
    } finally {
      setRunning(false);
    }
  }

  return (
    <Card className="mt-4 p-4">
      {confirmDialog}
      {passwordDialog}
      <h2 className="mb-1 text-sm font-semibold">Rebuild from statements</h2>
      <p className="mb-3 text-xs text-neutral-500">
        Start over and rebuild everything from the files in Documents/statements, in one go: a results snapshot and your setup are saved first, a backup is taken, the setup is loaded, every statement imported, the prices refreshed, and the result
        compared with the snapshot.
      </p>
      <Button variant="danger" disabled={running} onClick={() => void run()}>
        {running ? "Rebuilding…" : "Rebuild from statements…"}
      </Button>
      {steps && (
        <ol className="mt-3 space-y-1.5 text-xs">
          {STEPS.map((s, i) => (
            <li key={s.id}>
              <div className="flex items-center gap-2">
                <span className="w-4 text-right text-neutral-500">{i + 1}.</span>
                <span className="font-medium">{s.label}</span>
                <Badge tone={TONE[steps[s.id].state]}>{steps[s.id].state === "pending" ? "Waiting" : steps[s.id].state === "running" ? "Running" : steps[s.id].state === "done" ? "Done" : "Failed"}</Badge>
              </div>
              {steps[s.id].text && <div className="ml-6 break-all text-neutral-600 dark:text-neutral-400">{steps[s.id].text}</div>}
              {s.id === "import" && lines.length > 0 && (
                <details className="ml-6 mt-1">
                  <summary className="cursor-pointer text-neutral-500">
                    {lines.filter((l) => l.state === "done").length} of {lines.filter((l) => l.line.status === "new").length} imported
                  </summary>
                  <ul className="mt-1 max-h-64 space-y-0.5 overflow-auto">
                    {lines.map((l) => (
                      <li key={l.line.id} className="flex gap-2">
                        <span className="w-16 shrink-0 text-neutral-500">{l.state === "waiting" ? "Waiting" : l.state === "running" ? "Importing" : l.state === "done" ? "Imported" : l.state === "skipped" ? "Skipped" : "Failed"}</span>
                        <span className="break-all">
                          {l.line.file.relPath}
                          {l.line.hint?.part ? ` (${l.line.hint.part})` : ""}: <span className="text-neutral-500">{l.text}</span>
                          {l.line.warnings?.map((w) => (
                            <span key={w} className="block text-amber-700 dark:text-amber-300">
                              ⚠ {w}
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
            <span className="font-medium text-emerald-700 dark:text-emerald-400">No differences: the rebuild gives every figure in the snapshot.</span>
          ) : (
            <Button size="sm" onClick={() => setShowComparison(true)}>
              Show the {comparison.differences.length} difference{comparison.differences.length === 1 ? "" : "s"}
            </Button>
          )}
        </div>
      )}
      <Dialog open={showComparison && comparison !== null} onClose={() => setShowComparison(false)} title="Rebuild from statements" width="max-w-5xl">
        {comparison && <ComparisonView c={comparison} />}
      </Dialog>
    </Card>
  );
}
