import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { MAINTENANCE_FAILED_KEY } from "@/core/maintenance";
import { invoke } from "@tauri-apps/api/core";
import { useAppSettings, useDbMutation, useImportBatches } from "@/app/queries";
import * as repo from "@/core/repo";
import { perform } from "@/core/decisions";
import { createBackup, restoreBackup } from "@/platform/backup";
import { isTauri } from "@/platform/env";
import { clearDir, importsDir } from "@/platform";
import { useDb } from "@/app/DbProvider";
import { Button, Card, Dialog, ErrorText, Field, Input, loadGate, PageHeader, Select, Table, Td, Th } from "@/ui/primitives";
import { asWritten, currentLocale, locales, t } from "@/strings";
import { localeName, saveLocale } from "@/strings/locale";
import { fmtDateTime } from "@/ui/format";
import { ExportPanel } from "@/features/export/ExportPanel";
import { RebuildCheck } from "./RebuildCheck";
import { RebuildFromStatements } from "./RebuildFromStatements";
import { SetupCard } from "./SetupCard";
import { StatementPasswords } from "./StatementPasswords";
import { useConfirm } from "@/ui/confirm";
import { useAskPassword } from "@/ui/password";
import { useVault } from "@/app/VaultGate";
import { AppLockCard } from "./AppLockCard";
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
  const deleteBatch = useDbMutation((db, id: string) => perform(db, "import.delete", { batchId: id }));
  const [deleting, setDeleting] = useState<{ id: string; filename: string; rowCount: number; taxDoc: boolean } | null>(null);
  const { db } = useDb();
  const showDev = import.meta.env.DEV || !isTauri();
  const qc = useQueryClient();
  // a maintenance task that failed on open: the open went on; shown here so it is not lost
  const maintenanceFailed = useQuery({ queryKey: ["settings", MAINTENANCE_FAILED_KEY], queryFn: async () => (await repo.getSetting<Record<string, string>>(db, MAINTENANCE_FAILED_KEY)) ?? {} });
  const [dbPath, setDbPath] = useState<string>("");
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    invoke<string>("db_path").then(setDbPath).catch(() => setDbPath(t("settings.backup.dataFileUnknown")));
  }, []);

  const save = useDbMutation((db, patch: Partial<repo.AppSettings>) => perform(db, "settings.save", patch));

  /** Runs an action of this page; `done` is what to say when it was not cancelled (null or false is a cancel). */
  async function run<R extends string | boolean | null>(fn: () => Promise<R>, done: (r: Exclude<R, null | false>) => string, refresh = false) {
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const r = await fn();
      if (r === null || r === false) setMsg(t("app.state.cancelled"));
      else setMsg(done(r as Exclude<R, null | false>));
      if (refresh) await qc.invalidateQueries();
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  }

  // The app's own dialog, not the browser's prompt box (the desktop WebView answers prompt() with nothing).
  const [resetOpen, setResetOpen] = useState(false);
  const [resetBackup, setResetBackup] = useState<string | null>(null);
  const [resetSkipBackup, setResetSkipBackup] = useState(false);
  const [resetTyped, setResetTyped] = useState("");
  const resetReady = (resetBackup !== null || resetSkipBackup) && resetTyped.trim() === t("settings.deleteAll.confirmWord");
  function openReset() {
    setResetBackup(null);
    setResetSkipBackup(false);
    setResetTyped("");
    setErr(null);
    setMsg(null);
    setResetOpen(true);
  }
  async function resetBackupNow() {
    setBusy(true);
    setErr(null);
    try {
      const path = await createBackup();
      setResetBackup(path);
      if (path === null) setMsg(t("app.state.cancelled"));
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  }
  async function resetNow() {
    if (!resetReady) return;
    setBusy(true);
    setErr(null);
    try {
      // alone: no refresh or rebuild in flight writes into the emptied database
      await replacingData(db, () => repo.resetAllData(db));
      // the archived statement copies belong to the imports that no longer exist
      const archived = await clearDir(await importsDir());
      await qc.invalidateQueries();
      setResetOpen(false);
      setMsg([t("settings.deleteAll.done", { count: archived }), ...(resetBackup ? [t("settings.deleteAll.backupAt", { path: resetBackup })] : []), t("settings.deleteAll.next")].join(" "));
    } catch (e) {
      setErr(e);
    } finally {
      setBusy(false);
    }
  }

  const s = settings.data;

  return (
    <>
      {confirmDialog}
      {backupPasswordDialog}
      <PageHeader title={t("settings.page.title")} />
      <div className="grid grid-cols-2 gap-4">
        <Card className="p-4">
          <h2 className="mb-3 text-sm font-semibold">{t("settings.backup.title")}</h2>
          <p className="mb-3 text-xs text-neutral-500">
            {t("settings.backup.intro")}
            {vault.status.state !== "none" && <> {t("settings.backup.lockedNote")}</>}
          </p>
          <div className="flex gap-2">
            <Button variant="primary" disabled={busy} onClick={() => run(createBackup, (path) => t("settings.backup.saved", { path }))}>
              {t("settings.backup.save")}
            </Button>
            <Button
              variant="danger"
              disabled={busy}
              onClick={async () => {
                if (!(await ask(t("settings.backup.restoreConfirm"), t("settings.backup.restoreAction")))) return;
                await run(
                  () => replacingData(db, () => restoreBackup(askBackupPassword)),
                  (how) => t(how === "adopted" ? "settings.backup.restoredAdopted" : how === "encrypted" ? "settings.backup.restoredEncrypted" : "settings.backup.restored"),
                  true,
                );
                // a restore can bring another lock, or the first one: the side bar's Lock and the card below follow it
                await vault.refresh();
              }}
            >
              {t("settings.backup.restore")}
            </Button>
          </div>
          {msg && <div className="mt-3 text-xs text-emerald-700">{msg}</div>}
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
      </div>

      <AppLockCard />

      <ScreenCard />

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

      <RebuildFromStatements />

      <StatementPasswords />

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
                disabled={deleteBatch.isPending}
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

      <Dialog open={resetOpen} onClose={() => setResetOpen(false)} title={t("settings.deleteAll.title")} width="max-w-md">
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

      {showDev && (
        <Card className="mt-4 p-4">
          <h2 className="mb-1 text-sm font-semibold">{t("settings.developer.title")}</h2>
          <p className="mb-3 text-xs text-neutral-500">{t("settings.developer.intro")}</p>
          <Button
            disabled={busy}
            onClick={() =>
              run(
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
        <Table>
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
                <Td className="text-xs">{b.filename}</Td>
                <Td right>{TAX_DOC_READER_IDS.has(b.source) ? t("settings.history.figures", { count: b.rowCount }) : b.rowCount}</Td>
                <Td right>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={t("settings.deleteImport.aria", { file: asWritten(b.filename) })}
                    disabled={deleteBatch.isPending}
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
