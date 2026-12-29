import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { MAINTENANCE_FAILED_KEY } from "@/core/maintenance";
import { invoke } from "@tauri-apps/api/core";
import { useAppSettings, useDbMutation, useImportBatches } from "@/app/queries";
import * as repo from "@/core/repo";
import { perform } from "@/core/decisions";
import { createBackup, restoreBackup } from "@/platform/backup";
import type { Say } from "@/platform/progress";
import { vaultStatus } from "@/platform/vault";
import { clearDir, importsDir } from "@/platform";
import { bringForward, useDb } from "@/app/DbProvider";
import { runJob } from "@/app/jobs";
import { useJobs } from "@/app/runGuard";
import { Button, Card, Dialog, ErrorText, Field, Input, loadGate, PageHeader, Select, Table, Td, Th } from "@/ui/primitives";
import { D } from "@/core/model/decimal";
import { asWritten, currentLocale, locales, t } from "@/strings";
import { list, quantity } from "@/strings/format";
import { localeName, saveLocale } from "@/strings/locale";
import { fmtDateTime } from "@/ui/format";
import { SaidLine } from "@/ui/TaskLine";
import { ExportPanel } from "@/features/export/ExportPanel";
import { RebuildCheck } from "./RebuildCheck";
import { RebuildFromStatements } from "./RebuildFromStatements";
import { SetupCard } from "./SetupCard";
import { StatementPasswords } from "./StatementPasswords";
import { useConfirm } from "@/ui/confirm";
import { useAskPassword } from "@/ui/password";
import { useVault } from "@/app/VaultGate";
import { savedPasswords } from "@/features/import/savedPasswords";
import { passwordsAfterRestore } from "./appLock";
import { AppLockCard } from "./AppLockCard";
import { NewVersionCard } from "./NewVersionCard";
import { ScreenCard } from "./ScreenCard";
import { replacingData } from "@/features/market/runner";
import { readerLabel } from "@/ui/readerLabel";
import { TAX_DOC_READER_IDS } from "@/core/taxdocs/types";

export function SettingsPage() {
  const [ask, confirmDialog] = useConfirm();
  // App lock: a backup made while a password was set opens with that password, asked for in the app's own dialog
  const vault = useVault();
  const [askBackupPassword, backupPasswordDialog] = useAskPassword({
    title: t("settings.backup.password.title"),
    message: (
      <>
        <p>{t("settings.backup.password.message")}</p>
        <p className="mt-2 font-medium">{t("settings.backup.password.becomes")}</p>
      </>
    ),
    label: t("settings.backup.password.label"),
    action: t("settings.backup.password.action"),
    wrong: t("settings.backup.password.wrong"),
  });
  const settings = useAppSettings();
  const batches = useImportBatches();
  // Removing an import undoes everything commitImport wrote for that batch (links first, then checkpoints,
  // rows, batch; opening balances re-derived) and rebuilds the account's reconstructed holdings, so the file can be
  // imported again after a parser fix. A decision: the journal keeps it by the file's SHA-256.
  const deleteBatch = useDbMutation((db, id: string) => runJob(t("settings.jobs.deleteImport"), (say) => {
    say(t("settings.jobs.deleting"));
    return perform(db, "import.delete", { batchId: id });
  }));
  const [deleting, setDeleting] = useState<{ id: string; filename: string; rowCount: number; taxDoc: boolean } | null>(null);
  const { db } = useDb();
  const qc = useQueryClient();
  // a maintenance task that failed on open: the open went on; shown here so it is not lost
  const maintenanceFailed = useQuery({ queryKey: ["settings", MAINTENANCE_FAILED_KEY], queryFn: async () => (await repo.getSetting<Record<string, string>>(db, MAINTENANCE_FAILED_KEY)) ?? {} });
  const [dbPath, setDbPath] = useState<string>("");
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  // one job at a time: while a rebuild, a restore or any other runs, the rest of the page waits
  const jobs = useJobs();
  const busy = jobs.size > 0;

  useEffect(() => {
    invoke<string>("db_path").then(setDbPath).catch(() => setDbPath(t("settings.backup.dataFileUnknown")));
  }, []);

  const save = useDbMutation((db, patch: Partial<repo.AppSettings>) => perform(db, "settings.save", patch));

  /** Runs an action of this page as the app's one job; `done` is what to say when it was not cancelled (null or false is a cancel). */
  async function run<R>(job: string, fn: (say: Say) => Promise<R>, done: (r: Exclude<R, null | false>) => string, title?: string) {
    setErr(null);
    setMsg(null);
    try {
      const r = await runJob(job, fn, title);
      setMsg(r === null || r === false ? t("app.state.cancelled") : done(r as Exclude<R, null | false>));
    } catch (e) {
      setErr(e);
    }
  }

  async function restore() {
    if (!(await ask(t("settings.backup.restoreConfirm"), t("settings.backup.restoreAction")))) return;
    await run(
      t("settings.jobs.restore"),
      async (say) => {
        const r = await restoreBackup(askBackupPassword, (fn) => replacingData(db, fn), say).catch(async (e: unknown) => {
          // the lock may be the backup's by now, though the data is not
          await vault.refresh();
          throw e;
        });
        if (r === false) return false;
        // the data is the backup's now, whatever follows: every page reads it again, and the side bar's Lock follows its lock
        const problems = r.unfinished === null ? [] : [r.unfinished];
        try {
          // what opening the app does for data of an older version
          say(t("settings.backup.progress.bringing"));
          await bringForward(db);
        } catch (e) {
          problems.push(e instanceof Error ? e.message : String(e));
        }
        say(t("settings.backup.progress.loading"));
        await qc.invalidateQueries();
        const lock = await vaultStatus().catch(() => null);
        const unopened = await passwordsAfterRestore(lock?.passwordsFile === true, savedPasswords);
        await vault.refresh();
        return { how: r.how, problems, unopened };
      },
      ({ how, problems, unopened }) => {
        const said = t(how === "adopted" ? "settings.backup.restoredAdopted" : how === "encrypted" ? "settings.backup.restoredEncrypted" : "settings.backup.restored");
        if (problems.length > 0) setErr(new Error(t("settings.backup.restoredUnfinished", { why: problems.join(" ") })));
        return unopened ? `${said} ${t("settings.backup.passwordsUnopened")}` : said;
      },
      t("settings.backup.progress.restoring"),
    );
  }

  // The app's own dialog, not the browser's prompt box (the desktop WebView answers prompt() with nothing).
  const [resetOpen, setResetOpen] = useState(false);
  // said inside the dialog, which covers the page
  const [resetErr, setResetErr] = useState<unknown>(null);
  const [resetBackup, setResetBackup] = useState<string | null>(null);
  const [resetSkipBackup, setResetSkipBackup] = useState(false);
  const [resetTyped, setResetTyped] = useState("");
  const resetReady = (resetBackup !== null || resetSkipBackup) && resetTyped.trim() === t("settings.deleteAll.confirmWord");
  function openReset() {
    setResetBackup(null);
    setResetSkipBackup(false);
    setResetTyped("");
    setErr(null);
    setResetErr(null);
    setMsg(null);
    setResetOpen(true);
  }
  async function resetBackupNow() {
    setResetErr(null);
    try {
      setResetBackup(await runJob(t("settings.jobs.backup"), createBackup, t("settings.backup.progress.saving")));
    } catch (e) {
      setResetErr(e);
    }
  }
  async function resetNow() {
    if (!resetReady) return;
    setResetErr(null);
    try {
      await runJob(t("settings.jobs.deleteAll"), async (say) => {
        say(t("settings.jobs.deleting"));
        // alone: no refresh or rebuild in flight writes into the emptied database
        await replacingData(db, () => repo.resetAllData(db));
        // the data is gone from here on, whatever becomes of the archived statement copies: they belong to imports that no longer
        // exist, and one that cannot be removed is said, not taken for "nothing was deleted"
        let archived = 0;
        try {
          archived = await clearDir(await importsDir());
        } catch (e) {
          setErr(new Error(t("settings.deleteAll.copiesLeft", { why: e instanceof Error ? e.message : String(e) })));
        }
        await qc.invalidateQueries();
        setResetOpen(false);
        setMsg([t("settings.deleteAll.done", { count: archived }), ...(resetBackup ? [t("settings.deleteAll.backupAt", { path: resetBackup })] : []), t("settings.deleteAll.next")].join(" "));
      });
    } catch (e) {
      setResetErr(e);
    }
  }

  const s = settings.data;

  return (
    <>
      {confirmDialog}
      {backupPasswordDialog}
      <PageHeader title={t("settings.page.title")} />
      {busy && (
        <p role="status" className="mb-3 text-xs text-neutral-500">
          {t("settings.jobs.waiting", { what: list([...jobs.values()]) })}
        </p>
      )}
      <fieldset disabled={busy} className="grid min-w-0 grid-cols-2 gap-4">
        <Card className="p-4">
          <h2 className="mb-3 text-sm font-semibold">{t("settings.backup.title")}</h2>
          <p className="mb-3 text-xs text-neutral-500">
            {t("settings.backup.intro")}
            {vault.status.state !== "none" && <> {t("settings.backup.lockedNote")}</>}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button variant="primary" disabled={busy} onClick={() => run(t("settings.jobs.backup"), createBackup, (path) => t("settings.backup.saved", { path }), t("settings.backup.progress.saving"))}>
              {t("settings.backup.save")}
            </Button>
            <Button
              variant="danger"
              disabled={busy}
              onClick={() => void restore()}
            >
              {t("settings.backup.restore")}
            </Button>
          </div>
          <SaidLine text={msg} className="mt-3" />
          <ErrorText error={err} />
          <div className="mt-4 text-[11px] text-neutral-500">
            {t("settings.backup.dataFile")} <span className="num break-all">{dbPath}</span>
          </div>
        </Card>

        <Card className="p-4">
          <h2 className="mb-3 text-sm font-semibold">{t("settings.app.title")}</h2>
          {s && (
            <div className="flex flex-col gap-3">
              <Field label={t("settings.app.baseCurrency")}>
                <Input value={s.baseCurrency} readOnly />
              </Field>
              {locales().length > 1 && (
                <Field label={t("settings.app.language")} hint={t("settings.app.languageHint")}>
                  <Select
                    value={currentLocale()}
                    onChange={(e) => {
                      // every text on screen was drawn in the old language: load the window again in the new one
                      void saveLocale(db, e.target.value).then(() => window.location.reload());
                    }}
                  >
                    {locales().map((code) => (
                      <option key={code} value={code}>
                        {localeName(code)}
                      </option>
                    ))}
                  </Select>
                </Field>
              )}
              <Field label={t("settings.app.oldPriceDays")} hint={t("settings.app.oldPriceDaysHint")}>
                <Input
                  type="number"
                  min={1}
                  step={1}
                  defaultValue={s.staleDays}
                  onBlur={(e) => {
                    const v = Number(e.target.value);
                    // a price's age is counted in whole days, so a part of a day or nothing at all is not a threshold:
                    // the field goes back to the figure in force
                    if (e.target.value.trim() === "" || !Number.isInteger(v) || v < 1) e.target.value = String(s.staleDays);
                    else if (v !== s.staleDays) save.mutate({ staleDays: v });
                  }}
                />
              </Field>
              <label className="flex items-center gap-2 text-sm">
                <input
                  type="checkbox"
                  checked={s.esopVestedInNetWorth}
                  onChange={(e) => save.mutate({ esopVestedInNetWorth: e.target.checked })}
                />
                {t("settings.app.esopInNetWorth")}
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={s.autoAfterImport} onChange={(e) => save.mutate({ autoAfterImport: e.target.checked })} />
                {t("settings.app.autoAfterImport")}
              </label>
              {save.error ? <ErrorText error={save.error} /> : null}
            </div>
          )}
          {loadGate([settings], { failed: t("settings.app.loadFailed") })}
        </Card>
      </fieldset>

      <AppLockCard />

      <fieldset disabled={busy} className="min-w-0">
        <ScreenCard />

        <NewVersionCard />

        <div className="mt-4">
          <ExportPanel />
        </div>

        {Object.keys(maintenanceFailed.data ?? {}).length > 0 && (
          <Card className="mt-4 border-amber-300 p-4">
            <h2 className="mb-1 text-sm font-semibold">{t("settings.maintenance.title")}</h2>
            <p className="mb-2 text-xs text-neutral-500">{t("settings.maintenance.intro")}</p>
            <ul className="list-disc pl-5 text-xs">
              {Object.entries(maintenanceFailed.data ?? {}).map(([k, why]) => (
                <li key={k}>{why}</li>
              ))}
            </ul>
          </Card>
        )}

        <SetupCard />

        <RebuildCheck />
      </fieldset>

      <RebuildFromStatements />

      <fieldset disabled={busy} className="min-w-0">
        <StatementPasswords />
      </fieldset>

      <Card className="mt-4 p-4">
        <h2 className="mb-1 text-sm font-semibold">{t("settings.deleteAll.title")}</h2>
        <p className="mb-3 text-xs text-neutral-500">{t("settings.deleteAll.intro", { word: t("settings.deleteAll.confirmWord") })}</p>
        <Button variant="danger" disabled={busy} onClick={openReset}>
          {t("settings.deleteAll.open")}
        </Button>
      </Card>

      <Dialog open={deleting !== null} onClose={() => setDeleting(null)} title={t("settings.deleteImport.title")} width="max-w-md">
        {deleting && (
          <div className="flex flex-col gap-3 text-sm">
            <p>
              <span className="font-medium">{deleting.filename}</span>
              {t(deleting.taxDoc ? "settings.deleteImport.afterTaxDoc" : "settings.deleteImport.after", { count: deleting.rowCount })}
            </p>
            <div className="flex justify-end gap-2">
              <Button type="button" onClick={() => setDeleting(null)} disabled={deleteBatch.isPending}>
                {t("terms.actions.cancel")}
              </Button>
              <Button
                type="button"
                variant="danger"
                disabled={deleteBatch.isPending || busy}
                onClick={() => {
                  const id = deleting.id;
                  setDeleting(null);
                  deleteBatch.mutate(id);
                }}
              >
                {t("settings.deleteImport.confirm")}
              </Button>
            </div>
          </div>
        )}
      </Dialog>

      <Dialog open={resetOpen} onClose={() => setResetOpen(false)} title={t("settings.deleteAll.title")} width="max-w-md" busy={busy}>
        <div className="flex flex-col gap-3 text-sm">
          <p>{t("settings.deleteAll.what")}</p>
          <p className="font-medium">{t("settings.deleteAll.saveDecisionsFirst")}</p>
          <div className="flex items-center gap-2">
            <Button disabled={busy || resetBackup !== null} onClick={() => void resetBackupNow()}>
              {resetBackup ? t("settings.deleteAll.backupSaved") : t("settings.deleteAll.saveBackup")}
            </Button>
            {resetBackup && <span className="truncate text-xs text-neutral-500">{resetBackup}</span>}
          </div>
          <label className="flex items-center gap-2 text-xs text-neutral-500">
            <input type="checkbox" checked={resetSkipBackup} onChange={(e) => setResetSkipBackup(e.target.checked)} disabled={resetBackup !== null} />
            {t("settings.deleteAll.noBackup")}
          </label>
          <Field label={t("settings.deleteAll.typeToConfirm", { word: t("settings.deleteAll.confirmWord") })}>
            <Input value={resetTyped} onChange={(e) => setResetTyped(e.target.value)} autoComplete="off" />
          </Field>
          <ErrorText error={resetErr} />
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={() => setResetOpen(false)} disabled={busy}>
              {t("terms.actions.cancel")}
            </Button>
            <Button type="button" variant="danger" disabled={busy || !resetReady} onClick={() => void resetNow()}>
              {t("settings.deleteAll.title")}
            </Button>
          </div>
        </div>
      </Dialog>

      {import.meta.env.DEV && (
        <Card className="mt-4 p-4">
          <h2 className="mb-1 text-sm font-semibold">{t("settings.developer.title")}</h2>
          <p className="mb-3 text-xs text-neutral-500">{t("settings.developer.intro")}</p>
          <Button
            disabled={busy}
            onClick={() =>
              run(
                t("settings.developer.title"),
                async () => {
                  const { seedDemo } = await import("@/dev/seed");
                  await seedDemo(db);
                  await qc.invalidateQueries();
                  return true;
                },
                () => t("settings.developer.loaded"),
              )
            }
          >
            {t("settings.developer.load")}
          </Button>
        </Card>
      )}

      <h2 className="mb-2 mt-6 text-sm font-semibold">{t("settings.history.title")}</h2>
      {deleteBatch.error ? (
        <div className="mb-2">
          <ErrorText error={deleteBatch.error} />
        </div>
      ) : null}
      {loadGate([batches], { failed: t("settings.history.loadFailed") }) ?? ((batches.data?.length ?? 0) === 0 ? (
        <div className="text-xs text-neutral-500">{t("settings.history.none")}</div>
      ) : (
        <Table pinned>
          <thead>
            <tr>
              <Th>{t("settings.history.when")}</Th>
              <Th>{t("settings.history.reader")}</Th>
              <Th>{t("terms.statement")}</Th>
              <Th right>{t("terms.transactions")}</Th>
              <Th right>
                <span className="sr-only">{t("settings.history.actions")}</span>
              </Th>
            </tr>
          </thead>
          <tbody>
            {(batches.data ?? []).map((b) => (
              <tr key={b.id}>
                <Td className="num whitespace-nowrap">{fmtDateTime(b.importedAt)}</Td>
                <Td>{readerLabel(b.source)}</Td>
                <Td className="min-w-48 text-xs">
                  <span className="break-all">{b.filename}</span>
                </Td>
                <Td right>{TAX_DOC_READER_IDS.has(b.source) ? t("settings.history.figures", { count: b.rowCount }) : quantity(D(b.rowCount))}</Td>
                <Td right>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={t("settings.deleteImport.aria", { file: asWritten(b.filename) })}
                    disabled={deleteBatch.isPending || busy}
                    onClick={() => setDeleting({ id: b.id, filename: b.filename, rowCount: b.rowCount, taxDoc: TAX_DOC_READER_IDS.has(b.source) })}
                  >
                    {t("terms.actions.delete")}
                  </Button>
                </Td>
              </tr>
            ))}
          </tbody>
        </Table>
      ))}
    </>
  );
}
