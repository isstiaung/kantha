import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useDb } from "@/app/DbProvider";
import { loadSetup, parseSetup, perform, replayWaiting, serialiseSetup, setupStatus, type ReplayResult, type RequiredFile } from "@/core/decisions";
import { withLedgerLock } from "@/core/ledgerLock";
import { instrumentsToCheckAfterImport } from "@/core/market";
import { AutoPricesLine } from "@/features/market/AutoPricesLine";
import { useAutoPrices } from "@/features/market/hooks";
import { today } from "@/core/model/dates";
import { pickFiles, pickSavePath, readBytes, statementsDir, writeBytes } from "@/platform";
import { useConfirm } from "@/ui/confirm";
import { asWritten, t } from "@/strings";
import { Button, Card, ErrorText } from "@/ui/primitives";

/** What a load did, a sentence for each outcome. */
function outcomeLine(r: ReplayResult): string {
  const parts = [t("settings.decisions.outcome.applied", { count: r.applied })];
  if (r.failed > 0) parts.push(t("settings.decisions.outcome.failed", { count: r.failed }));
  if (r.waiting > 0) parts.push(t("settings.decisions.outcome.waiting", { count: r.waiting }));
  return parts.join(" ");
}

/**
 * Settings → Decisions. Every change made by hand is kept as a decision; Save decisions writes them to a file, and after
 * Delete all data, Load decisions brings them back. Each applies once the statement files it was made after are imported again, in the original order.
 */
export function SetupCard() {
  const { db } = useDb();
  const qc = useQueryClient();
  const [ask, confirmDialog] = useConfirm();
  const status = useQuery({ queryKey: ["setupStatus"], queryFn: () => setupStatus(db) });
  const autoPrices = useAutoPrices();
  const [busy, setBusy] = useState<"save" | "load" | "skip" | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const s = status.data;

  async function save() {
    setBusy("save");
    setError(null);
    setMsg(null);
    try {
      const path = await pickSavePath({ defaultName: `setup-${today()}.json`, extensions: ["json"], title: t("settings.decisions.saveDialog"), defaultDir: await statementsDir() });
      if (path === null) {
        setMsg(t("app.state.cancelled"));
        return;
      }
      await writeBytes(path, new TextEncoder().encode(await serialiseSetup(db)));
      setMsg(t("settings.decisions.saved", { count: s?.total ?? 0, path }));
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  }

  async function load() {
    setBusy("load");
    setError(null);
    setMsg(null);
    try {
      const [path] = await pickFiles({ multiple: false, extensions: ["json"], title: t("settings.decisions.chooseDialog"), defaultPath: await statementsDir() });
      if (!path) {
        setMsg(t("app.state.cancelled"));
        return;
      }
      const setup = parseSetup(new TextDecoder().decode(await readBytes(path)));
      const ok = await ask(
        <>
          <p>{t("settings.decisions.loadConfirm", { count: setup.decisions.length, file: asWritten(path.split(/[\\/]/).pop() ?? path) })}</p>
          <p className="mt-2 text-neutral-500">{t("settings.decisions.loadConfirmHint")}</p>
        </>,
        t("settings.decisions.loadAction"),
      );
      if (!ok) {
        setMsg(t("app.state.cancelled"));
        return;
      }
      // the replay writes the ledger as an import does: under the ledger lock
      const r = await withLedgerLock(db, () => loadSetup(db, setup));
      await qc.invalidateQueries();
      setMsg(`${t("settings.decisions.loaded")} ${outcomeLine(r)}`);
      // instruments the decisions created or re-dated get their prices in the background
      autoPrices.fetchNew(instrumentsToCheckAfterImport(db));
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  }

  async function skip(file: RequiredFile) {
    setError(null);
    setMsg(null);
    const ok = await ask(
      <>
        <p>{t("settings.decisions.skipConfirm", { file: asWritten(file.filename) })}</p>
        <p className="mt-2 text-neutral-500">{t("settings.decisions.skipConfirmHint")}</p>
      </>,
      t("settings.decisions.skipAction"),
    );
    if (!ok) return;
    setBusy("skip");
    try {
      // the replay writes the ledger as an import does: under the ledger lock
      const r = await withLedgerLock(db, async () => {
        await perform(db, "decision.skipFile", { sha256: file.sha256, filename: file.filename });
        return replayWaiting(db);
      });
      await qc.invalidateQueries();
      setMsg(`${t("settings.decisions.skipped", { file: asWritten(file.filename) })} ${outcomeLine(r)}`);
      autoPrices.fetchNew(instrumentsToCheckAfterImport(db));
    } catch (e) {
      setError(e);
    } finally {
      setBusy(null);
    }
  }

  return (
    <Card className="mt-4 p-4">
      {confirmDialog}
      <h2 className="mb-1 text-sm font-semibold">{t("settings.decisions.title")}</h2>
      <p className="mb-3 text-xs text-neutral-500">{t("settings.decisions.intro")}</p>
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" disabled={busy !== null || !s || s.total === 0} onClick={() => void save()}>
          {busy === "save" ? t("settings.decisions.saving") : t("settings.decisions.save")}
        </Button>
        <Button disabled={busy !== null || !s || s.total > 0} onClick={() => void load()} title={s && s.total > 0 ? t("settings.decisions.loadDisabled") : undefined}>
          {busy === "load" ? t("settings.decisions.loading") : t("settings.decisions.load")}
        </Button>
      </div>
      {s && (
        <div className="mt-3 space-y-1 text-xs">
          <p>
            {s.total === 0
              ? t("settings.decisions.none")
              : s.applied === s.total
                ? t("settings.decisions.allApplied", { count: s.total })
                : t("settings.decisions.someApplied", { count: s.total, applied: s.applied })}
          </p>
          {s.waiting > 0 && (
            <div className="text-amber-700 dark:text-amber-400">
              <p>{t("settings.decisions.waitingFor", { count: s.waitingFor.length, waiting: s.waiting })}</p>
              <ul className="mt-1 space-y-1 pl-5">
                {s.waitingFor.map((f) => (
                  <li key={f.sha256} className="flex flex-wrap items-center gap-2">
                    <span className="break-all">{f.filename}</span>
                    <Button size="sm" disabled={busy !== null} onClick={() => void skip(f)}>
                      {t("settings.decisions.skipFile")}
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {s.failed.length > 0 && (
            <div className="text-red-700 dark:text-red-400">
              <p>{t("settings.decisions.failedList", { count: s.failed.length })}</p>
              <ul className="mt-1 list-disc space-y-0.5 pl-5">
                {s.failed.map((f) => (
                  <li key={f.seq}>
                    {t("settings.decisions.failedItem", { what: f.what, why: f.message })}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {s.notNeeded.length > 0 && (
            <div className="text-neutral-600 dark:text-neutral-400">
              <p>{t("settings.decisions.notNeededList", { count: s.notNeeded.length })}</p>
              <ul className="mt-1 list-disc space-y-0.5 pl-5">
                {s.notNeeded.map((f) => (
                  <li key={f.seq}>{f.what}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}
      {msg && <div className="mt-3 break-all text-xs text-emerald-700 dark:text-emerald-400">{msg}</div>}
      <AutoPricesLine status={autoPrices.status} className="mt-1" />
      <div className="mt-2">
        <ErrorText error={error ?? status.error} />
      </div>
    </Card>
  );
}
