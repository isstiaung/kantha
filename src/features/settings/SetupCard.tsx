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
import { Button, Card, ErrorText } from "@/ui/primitives";

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** What a load did, in a sentence. */
function outcomeLine(r: ReplayResult): string {
  const parts = [`${plural(r.applied, "decision")} applied`];
  if (r.failed > 0) parts.push(`${r.failed} could not apply`);
  if (r.waiting > 0) parts.push(`${r.waiting} waiting for statement files`);
  return `${parts.join(", ")}.`;
}

/**
 * Settings → Setup. Every change made by hand is kept as a decision; Save setup writes them to a file, and after Start over
 * Load setup brings them back. Each applies once the statement files it was made after are imported again, in the original order.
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
      const path = await pickSavePath({ defaultName: `setup-${today()}.json`, extensions: ["json"], title: "Save your setup", defaultDir: await statementsDir() });
      if (path === null) {
        setMsg("Not saved.");
        return;
      }
      await writeBytes(path, new TextEncoder().encode(await serialiseSetup(db)));
      setMsg(`Saved ${plural(s?.total ?? 0, "decision")} to ${path}.`);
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
      const [path] = await pickFiles({ multiple: false, extensions: ["json"], title: "Choose a setup file", defaultPath: await statementsDir() });
      if (!path) {
        setMsg("No file chosen.");
        return;
      }
      const setup = parseSetup(new TextDecoder().decode(await readBytes(path)));
      const ok = await ask(
        <>
          <p>
            Load {plural(setup.decisions.length, "decision")} from {path.split(/[\\/]/).pop()}?
          </p>
          <p className="mt-2 text-neutral-500">Each applies once the statement files it was made after are imported again, in the order they were made. Those whose files are already here apply now.</p>
        </>,
        "Load setup",
      );
      if (!ok) {
        setMsg("Not loaded.");
        return;
      }
      // the replay writes the ledger as an import does: under the ledger lock
      const r = await withLedgerLock(db, () => loadSetup(db, setup));
      await qc.invalidateQueries();
      setMsg(`Loaded. ${outcomeLine(r)}`);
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
        <p>Stop waiting for {file.filename}?</p>
        <p className="mt-2 text-neutral-500">The decisions waiting for it apply now, in their order, as if it were back. Do this only for a file you no longer have or will not import again; a decision whose rows are missing without it is listed under "could not apply".</p>
      </>,
      "Stop waiting",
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
      setMsg(`No longer waiting for ${file.filename}. ${outcomeLine(r)}`);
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
      <h2 className="mb-1 text-sm font-semibold">Setup</h2>
      <p className="mb-3 text-xs text-neutral-500">
        Everything you change by hand (accounts, rows you enter or edit, imports you delete) is kept as a decision. Save your setup before you start over; afterwards, load it and import your statements again. Each decision applies once the files it was made after are back, in the order you made them.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" disabled={busy !== null || !s || s.total === 0} onClick={() => void save()}>
          {busy === "save" ? "Saving…" : "Save setup…"}
        </Button>
        <Button disabled={busy !== null || !s || s.total > 0} onClick={() => void load()} title={s && s.total > 0 ? "A setup loads only into a database with no decisions, right after Start over" : undefined}>
          {busy === "load" ? "Loading…" : "Load setup…"}
        </Button>
      </div>
      {s && (
        <div className="mt-3 space-y-1 text-xs">
          <p>
            {s.total === 0
              ? "No decisions recorded yet."
              : s.applied === s.total
                ? `${plural(s.total, "decision")} recorded, all applied.`
                : `${plural(s.total, "decision")} recorded: ${s.applied} applied.`}
          </p>
          {s.waiting > 0 && (
            <div className="text-amber-700 dark:text-amber-400">
              <p>
                {s.waiting} waiting for {s.waitingFor.length === 1 ? "this statement file" : "these statement files"} to be imported:
              </p>
              <ul className="mt-1 space-y-1 pl-5">
                {s.waitingFor.map((f) => (
                  <li key={f.sha256} className="flex flex-wrap items-center gap-2">
                    <span className="break-all">{f.filename}</span>
                    <Button size="sm" disabled={busy !== null} onClick={() => void skip(f)}>
                      Stop waiting for this file
                    </Button>
                  </li>
                ))}
              </ul>
            </div>
          )}
          {s.failed.length > 0 && (
            <div className="text-red-700 dark:text-red-400">
              <p>{s.failed.length} could not apply:</p>
              <ul className="mt-1 list-disc space-y-0.5 pl-5">
                {s.failed.map((f) => (
                  <li key={f.seq}>
                    {f.what}: {f.message}
                  </li>
                ))}
              </ul>
            </div>
          )}
          {s.notNeeded.length > 0 && (
            <div className="text-neutral-600 dark:text-neutral-400">
              <p>{s.notNeeded.length} no longer needed (applied with nothing left to do):</p>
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
