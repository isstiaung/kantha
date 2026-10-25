import { useEffect, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { invoke } from "@tauri-apps/api/core";
import { useAppSettings, useDbMutation, useImportBatches } from "@/app/queries";
import * as repo from "@/core/repo";
import { createBackup, restoreBackup } from "@/platform/backup";
import { isTauri } from "@/platform/env";
import { useDb } from "@/app/DbProvider";
import { Button, Card, ErrorText, Field, Input, PageHeader, Table, Td, Th } from "@/ui/primitives";
import { ExportPanel } from "@/features/export/ExportPanel";

export function SettingsPage() {
  const settings = useAppSettings();
  const batches = useImportBatches();
  const { db } = useDb();
  const showDev = import.meta.env.DEV || !isTauri();
  const qc = useQueryClient();
  const [dbPath, setDbPath] = useState<string>("");
  const [msg, setMsg] = useState<string | null>(null);
  const [err, setErr] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    invoke<string>("db_path").then(setDbPath).catch(() => setDbPath("(unavailable)"));
  }, []);

  const save = useDbMutation((db, patch: Partial<repo.AppSettings>) => repo.saveAppSettings(db, patch));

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

  const s = settings.data;

  return (
    <>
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
              onClick={() => {
                if (confirm("Restoring replaces ALL current data with the backup. Continue?")) run("Restore", restoreBackup);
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
              <Field label="Price staleness threshold (days)">
                <Input
                  type="number"
                  min={1}
                  defaultValue={s.staleDays}
                  onBlur={(e) => {
                    const v = Number(e.target.value);
                    if (v > 0 && v !== s.staleDays) save.mutate({ staleDays: v });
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
            </div>
          )}
        </Card>
      </div>

      <div className="mt-4">
        <ExportPanel />
      </div>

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
      {(batches.data?.length ?? 0) === 0 ? (
        <div className="text-xs text-neutral-500">Nothing imported yet.</div>
      ) : (
        <Table>
          <thead>
            <tr>
              <Th>When</Th>
              <Th>Source</Th>
              <Th>File</Th>
              <Th right>Rows</Th>
            </tr>
          </thead>
          <tbody>
            {(batches.data ?? []).map((b) => (
              <tr key={b.id}>
                <Td className="num whitespace-nowrap">{b.importedAt.replace("T", " ").slice(0, 16)}</Td>
                <Td>{b.source}</Td>
                <Td className="text-xs">{b.filename}</Td>
                <Td right>{b.rowCount}</Td>
              </tr>
            ))}
          </tbody>
        </Table>
      )}
    </>
  );
}
