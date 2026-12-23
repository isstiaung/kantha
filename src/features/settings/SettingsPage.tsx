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
import { Button, Card, Dialog, ErrorText, Field, Input, loadGate, PageHeader, Table, Td, Th } from "@/ui/primitives";
import { fmtDateTime } from "@/ui/format";
import { ExportPanel } from "@/features/export/ExportPanel";
import { RebuildCheck } from "./RebuildCheck";
import { RebuildFromStatements } from "./RebuildFromStatements";
import { SetupCard } from "./SetupCard";
import { StatementPasswords } from "./StatementPasswords";
import { useConfirm } from "@/ui/confirm";
import { replacingData } from "@/features/market/runner";
import { readerLabel } from "@/ui/readerLabel";

export function SettingsPage() {
  const [ask, confirmDialog] = useConfirm();
  const settings = useAppSettings();
  const batches = useImportBatches();
  // Removing an import undoes everything commitImport wrote for that batch (links first, then checkpoints,
  // rows, batch; opening balances re-derived) and rebuilds the account's reconstructed holdings, so the file can be
  // imported again after a parser fix. A decision: the journal keeps it by the file's SHA-256.
  const deleteBatch = useDbMutation((db, id: string) => perform(db, "import.delete", { batchId: id }));
  const [deleting, setDeleting] = useState<{ id: string; filename: string; rowCount: number } | null>(null);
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
    invoke<string>("db_path").then(setDbPath).catch(() => setDbPath("(unavailable)"));
  }, []);

  const save = useDbMutation((db, patch: Partial<repo.AppSettings>) => perform(db, "settings.save", patch));

  async function run(label: string, fn: () => Promise<string | null | boolean>) {
    setBusy(true);
    setErr(null);
    setMsg(null);
    try {
      const r = await fn();
      if (r === null || r === false) setMsg(`${label} cancelled`);
      else setMsg(typeof r === "string" ? `${label}: ${r}` : `${label} done`);
      if (label === "Restore") await qc.invalidateQueries();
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
  const resetReady = (resetBackup !== null || resetSkipBackup) && resetTyped.trim() === "DELETE";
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
      if (path === null) setMsg("Backup cancelled; nothing deleted");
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
      setMsg(`Start over: the database is empty and ${archived} archived statement folder${archived === 1 ? "" : "s"} removed${resetBackup ? `; backup at ${resetBackup}` : ""}. Create your accounts and import the statements again.`);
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
      <PageHeader title="Settings" />
      <div className="grid grid-cols-2 gap-4">
        <Card className="p-4">
          <h2 className="mb-3 text-sm font-semibold">Backup & restore</h2>
          <p className="mb-3 text-xs text-neutral-500">
            A backup is one .zip holding the SQLite database and every raw statement you imported. Restore replaces the current
            database entirely.
          </p>
          <div className="flex gap-2">
            <Button variant="primary" disabled={busy} onClick={() => run("Backup", createBackup)}>
              Create backup…
            </Button>
            <Button
              variant="danger"
              disabled={busy}
              onClick={async () => {
                if (await ask("Restoring replaces all current data with the backup.", "Restore")) await run("Restore", () => replacingData(db, restoreBackup));
              }}
            >
              Restore from backup…
            </Button>
          </div>
          {msg && <div className="mt-3 text-xs text-emerald-700">{msg}</div>}
          <ErrorText error={err} />
          <div className="mt-4 text-[11px] text-neutral-500">
            Database: <span className="num break-all">{dbPath}</span>
          </div>
        </Card>

        <Card className="p-4">
          <h2 className="mb-3 text-sm font-semibold">Preferences</h2>
          {s && (
            <div className="flex flex-col gap-3">
              <Field label="Base currency">
                <Input value={s.baseCurrency} readOnly />
              </Field>
              <Field label="Price staleness threshold (days)" hint="A whole number of days, 1 or more">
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
                Count vested, unexercised ESOP intrinsic value in net worth
              </label>
              <label className="flex items-center gap-2 text-sm">
                <input type="checkbox" checked={s.autoAfterImport} onChange={(e) => save.mutate({ autoAfterImport: e.target.checked })} />
                Link transfers and add found deposits automatically after each import
              </label>
              {save.error ? <ErrorText error={save.error} /> : null}
            </div>
          )}
          {loadGate([settings], "the preferences")}
        </Card>
      </div>

      <div className="mt-4">
        <ExportPanel />
      </div>

      {Object.keys(maintenanceFailed.data ?? {}).length > 0 && (
        <Card className="mt-4 border-amber-300 p-4">
          <h2 className="mb-1 text-sm font-semibold">Maintenance that could not run</h2>
          <p className="mb-2 text-xs text-neutral-500">The app opened without these; each is tried again on the next open. If one keeps failing, keep a note of what it says.</p>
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
        <h2 className="mb-1 text-sm font-semibold">Start over</h2>
        <p className="mb-3 text-xs text-neutral-500">
          Empties every account, transaction, holding, price, checkpoint and setting so the whole history can be rebuilt from your statement files. You are asked to save a backup first (or to say you do not need one), and nothing is deleted until you type DELETE.
        </p>
        <Button variant="danger" disabled={busy} onClick={openReset}>
          Delete all data…
        </Button>
      </Card>

      <Dialog open={deleting !== null} onClose={() => setDeleting(null)} title="Delete this import" width="max-w-md">
        {deleting && (
          <div className="flex flex-col gap-3 text-sm">
            <p>
              <span className="font-medium">{deleting.filename}</span>: its {deleting.rowCount} transaction{deleting.rowCount === 1 ? "" : "s"}, checkpoints and any transfer links on those rows are removed, and opening balances of the remaining statements are recomputed. The file can be imported again afterwards.
            </p>
            <div className="flex justify-end gap-2">
              <Button type="button" onClick={() => setDeleting(null)} disabled={deleteBatch.isPending}>
                Cancel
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
                Delete import
              </Button>
            </div>
          </div>
        )}
      </Dialog>

      <Dialog open={resetOpen} onClose={() => setResetOpen(false)} title="Start over" width="max-w-md">
        <div className="flex flex-col gap-3 text-sm">
          <p>Every account, transaction, holding, price, checkpoint, preset and setting will be deleted. The schema stays, so you can create accounts and import statements again straight away.</p>
          <p className="font-medium">Save your setup first (Settings → Setup): Start over deletes the decisions too.</p>
          <div className="flex items-center gap-2">
            <Button disabled={busy || resetBackup !== null} onClick={() => void resetBackupNow()}>
              {resetBackup ? "Backup saved" : "1. Save a backup…"}
            </Button>
            {resetBackup && <span className="truncate text-xs text-neutral-500">{resetBackup}</span>}
          </div>
          <label className="flex items-center gap-2 text-xs text-neutral-500">
            <input type="checkbox" checked={resetSkipBackup} onChange={(e) => setResetSkipBackup(e.target.checked)} disabled={resetBackup !== null} />I do not need a backup
          </label>
          <Field label="2. Type DELETE to confirm">
            <Input value={resetTyped} onChange={(e) => setResetTyped(e.target.value)} autoComplete="off" />
          </Field>
          <div className="flex justify-end gap-2">
            <Button type="button" onClick={() => setResetOpen(false)} disabled={busy}>
              Cancel
            </Button>
            <Button type="button" variant="danger" disabled={busy || !resetReady} onClick={() => void resetNow()}>
              Delete everything
            </Button>
          </div>
        </div>
      </Dialog>

      {showDev && (
        <Card className="mt-4 p-4">
          <h2 className="mb-1 text-sm font-semibold">Developer</h2>
          <p className="mb-3 text-xs text-neutral-500">Fills an empty database with two years of synthetic accounts, trades, prices and FX for UI work.</p>
          <Button
            disabled={busy}
            onClick={() =>
              run("Sample data", async () => {
                const { seedDemo } = await import("@/dev/seed");
                await seedDemo(db);
                await qc.invalidateQueries();
                return "loaded";
              })
            }
          >
            Load sample data
          </Button>
        </Card>
      )}

      <h2 className="mb-2 mt-6 text-sm font-semibold">Import history</h2>
      {deleteBatch.error ? (
        <div className="mb-2">
          <ErrorText error={deleteBatch.error} />
        </div>
      ) : null}
      {loadGate([batches], "the import history") ?? ((batches.data?.length ?? 0) === 0 ? (
        <div className="text-xs text-neutral-500">Nothing imported yet.</div>
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>When</Th>
              <Th>Source</Th>
              <Th>File</Th>
              <Th right>Rows</Th>
              <Th right>
                <span className="sr-only">Actions</span>
              </Th>
            </tr>
          </thead>
          <tbody>
            {(batches.data ?? []).map((b) => (
              <tr key={b.id}>
                <Td className="num whitespace-nowrap">{fmtDateTime(b.importedAt)}</Td>
                <Td>{readerLabel(b.source)}</Td>
                <Td className="text-xs">{b.filename}</Td>
                <Td right>{b.rowCount}</Td>
                <Td right>
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={`Delete import ${b.filename}`}
                    disabled={deleteBatch.isPending}
                    onClick={() => setDeleting({ id: b.id, filename: b.filename, rowCount: b.rowCount })}
                  >
                    Delete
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
