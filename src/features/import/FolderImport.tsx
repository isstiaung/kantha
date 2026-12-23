// Import → "Import a folder…" (or files dropped on the page): every statement under the folder in one plan, file → reader →
// account → status, in the suggested order; one button imports the new lines, each through a single import's commit and follow-ups.
// The plan and the run are core (src/core/importers/folder.ts); this page reads the files and asks for PDF passwords.
import { useEffect, useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useDb } from "@/app/DbProvider";
import { useAccounts } from "@/app/queries";
import { useGuardWhileRunning } from "@/app/runGuard";
import type { Account } from "@/core/db/schema";
import { accountRefOf, perform, presetRefOf, type AccountRef } from "@/core/decisions";
import { compareLines, LINE_STATUS_LABELS, planFolder, runFolderPlan, RunPasswords, type FolderEntry, type FolderPlan, type LineRunState, type LineStatus, type PlanLine } from "@/core/importers/folder";
import { instrumentsToCheckAfterImport } from "@/core/market";
import { catalogueAccounts } from "@/core/settle/catalogue";
import { AutoPricesLine } from "@/features/market/AutoPricesLine";
import { useAutoPrices } from "@/features/market/hooks";
import { pickFolder, statementsDir } from "@/platform";
import { Badge, Button, Card, ErrorText, Select, Table, Td, Th } from "@/ui/primitives";
import { archiveStatement, fileDay, folderEntries, readBytes } from "./folderRun";
import { usePasswordPrompt } from "./usePasswordPrompt";
import { savedPasswords } from "./savedPasswords";

const TONE: Record<LineStatus, "green" | "neutral" | "amber" | "red" | "blue"> = {
  new: "green",
  imported: "neutral",
  overlap: "amber",
  nothing_new: "neutral",
  unreadable: "red",
  no_account: "red",
  skipped: "neutral",
  by_hand: "amber",
  choose: "amber",
};

const RUN_TONE: Record<LineRunState, "green" | "neutral" | "amber" | "red" | "blue"> = { running: "blue", done: "green", skipped: "neutral", failed: "red" };

const targetLabel = (l: PlanLine): string => {
  const t = l.target;
  if (t.kind === "existing") return `${t.account.institution} · ${t.account.name}`;
  if (t.kind === "new") return `New: ${t.account.institution} · ${t.account.name}${t.account.currency === "INR" ? "" : ` (${t.account.currency})`}`;
  if (t.kind === "skip") return "Not imported";
  return "No account";
};

/**
 * The plan of the files under `paths` (a folder, or files dropped), or of Documents/statements when none are given.
 * `onOpenFile`: a file to import by hand on the Import page, one file at a time (a line it could not read; a layout
 * guessed from its column names), into the account the plan has for it, if any.
 */
export function FolderImport({ paths, onClose, onOpenFile }: { paths: string[] | null; onClose: () => void; onOpenFile?: (path: string, accountId: string | null) => void }) {
  const { db } = useDb();
  const qc = useQueryClient();
  const accounts = useAccounts();
  const autoPrices = useAutoPrices();
  const [askPassword, passwordDialog] = usePasswordPrompt();
  // one run's passwords: the saved ones are tried first; one typed is tried on every later file and, unless the owner
  // had it saved, forgotten when this page goes
  const passwords = useRef(new RunPasswords(askPassword, savedPasswords));
  const [root, setRoot] = useState<string | null>(null);
  const [plan, setPlan] = useState<FolderPlan | null>(null);
  const [scanning, setScanning] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState<Record<string, { state: LineRunState; text: string }>>({});
  const [summary, setSummary] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  useGuardWhileRunning("The folder import", running);

  // the folder (or dropped paths) on screen: what "Read again" reads, whichever folder was chosen last
  const [source, setSource] = useState<string[] | null>(paths);
  // one reading at a time counts: choosing another folder while one is being read leaves that reading behind
  const reading = useRef(0);

  async function scan(from: string[] | null) {
    const mine = ++reading.current;
    const current = () => reading.current === mine;
    setSource(from);
    setError(null);
    setSummary(null);
    setProgress({});
    setPlan(null);
    setRoot(null);
    try {
      const { root: r, entries } = await folderEntries(from ?? undefined);
      if (!current()) return;
      setRoot(r);
      const p = await planFolder(db, entries, {
        read: readBytes,
        fileDay,
        passwords: passwords.current,
        onFile: (i, n, name) => {
          // another folder was chosen meanwhile: this reading stops at its next file
          if (!current()) throw new Error("another folder was chosen");
          setScanning(name ? `Reading ${i + 1} of ${n}: ${name}` : null);
        },
      });
      if (current()) setPlan(p);
    } catch (e) {
      if (current()) setError(e);
    } finally {
      if (current()) setScanning(null);
    }
  }

  // the folder is read when the page opens (and again when other paths are dropped on it); once per paths, StrictMode included
  const scanned = useRef<string[] | null | undefined>(undefined);
  useEffect(() => {
    if (scanned.current === paths) return;
    scanned.current = paths;
    void scan(paths);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [paths]);

  async function chooseFolder() {
    try {
      const dir = await pickFolder({ title: "Choose the folder of statements", defaultPath: await statementsDir() });
      if (dir) await scan([dir]);
    } catch (e) {
      setError(e);
    }
  }

  /** The user's account for a line: kept as a decision, so a replayed run reuses it; the file's lines are planned again. */
  async function assign(line: PlanLine, value: string) {
    setError(null);
    try {
      let account: AccountRef | null = null;
      if (value.startsWith("a:")) account = await accountRefOf(db, value.slice(2));
      else if (value.startsWith("n:")) {
        const c = catalogueAccounts()[Number(value.slice(2))]!;
        account = { institution: c.institution, name: c.name, type: c.type, currency: c.currency };
      }
      await perform(db, "import.assign", { sha256: line.file.sha256, filename: line.file.filename, part: line.hintKey, account });
      await planAgain([line.file]);
    } catch (e) {
      setError(e);
    }
  }

  /** The files' lines planned again, after a choice of the user's (their other lines stay as they are). */
  async function planAgain(files: readonly FolderEntry[]) {
    const again = await planFolder(db, files, { read: readBytes, fileDay, passwords: passwords.current });
    const paths = new Set(files.map((f) => f.path));
    setPlan((p) => (p ? { files: p.files, lines: [...p.lines.filter((l) => !paths.has(l.file.path)), ...again.lines].sort(compareLines) } : p));
  }

  /** How a file read by its columns is read, chosen by the user: kept as a decision (`import.reader`). */
  async function chooseReader(line: PlanLine, value: string) {
    setError(null);
    try {
      if (value === "by_hand") {
        onOpenFile?.(line.file.path, line.target.kind === "existing" ? line.target.account.id : null);
        return;
      }
      const option = line.file.readerOptions?.find((o) => `${o.kind}:${o.id}` === value);
      if (!option) return;
      const reader = option.kind === "preset" ? { kind: "preset" as const, id: option.id } : { kind: "saved" as const, preset: await presetRefOf(db, option.id) };
      await perform(db, "import.reader", { sha256: line.file.sha256, filename: line.file.filename, reader, label: option.label });
      await planAgain([line.file]);
    } catch (e) {
      setError(e);
    }
  }

  /** Of two downloads of one period, the one the user keeps: a decision (`import.pick`, 11d); the folder's copies are planned again. */
  async function keep(line: PlanLine, sha256: string) {
    const choice = line.choice;
    if (!choice) return;
    setError(null);
    try {
      const chosen = choice.downloads.find((d) => d.sha256 === sha256)!;
      await perform(db, "import.pick", {
        chosen: { sha256: chosen.sha256, filename: chosen.filename },
        others: choice.downloads.filter((d) => d.sha256 !== sha256).map((d) => ({ sha256: d.sha256, filename: d.filename })),
        period: { from: choice.period.from, to: choice.period.to, ...(choice.period.scope ? { scope: choice.period.scope } : {}) },
      });
      const shas = new Set(choice.downloads.map((d) => d.sha256));
      await planAgain((plan?.files ?? []).filter((f) => shas.has(f.sha256)));
    } catch (e) {
      setError(e);
    }
  }

  const todo = useMemo(() => (plan?.lines ?? []).filter((l) => l.status === "new"), [plan]);
  const todoFiles = new Set(todo.map((l) => l.file.sha256)).size;

  async function run() {
    if (!plan || running) return;
    setRunning(true);
    setError(null);
    setSummary(null);
    try {
      const ended = new Map<string, LineRunState>();
      const r = await runFolderPlan(db, plan.lines, {
        read: readBytes,
        archive: archiveStatement,
        onLine: (id, state, text) => {
          ended.set(id, state);
          setProgress((p) => ({ ...p, [id]: { state, text } }));
          // the instruments each file brought get their prices in the background
          if (state === "done") autoPrices.fetchNew(instrumentsToCheckAfterImport(db));
        },
      });
      await qc.invalidateQueries();
      // the plan on screen follows what the run did: a line that went in is no longer one to import
      setPlan((p) =>
        p
          ? {
              files: p.files,
              lines: p.lines.map((l) => {
                const state = ended.get(l.id);
                if (state === "done") return { ...l, status: "imported" as const, detail: "imported just now" };
                if (state === "skipped") return { ...l, status: "nothing_new" as const, detail: "nothing to import" };
                return l;
              }),
            }
          : p,
      );
      const parts = [`Imported ${r.done} line${r.done === 1 ? "" : "s"}`];
      if (r.skipped) parts.push(`${r.skipped} had nothing to import`);
      if (r.failed.length) parts.push(`${r.failed.length} failed`);
      if (r.accountsCreated.length) parts.push(`created ${r.accountsCreated.join(", ")}`);
      setSummary([`${parts.join("; ")}.`, ...r.after, ...(r.stopped ? [r.stopped] : [])].join(" "));
    } catch (e) {
      setError(e);
    } finally {
      setRunning(false);
    }
  }

  const options = (line: PlanLine, all: readonly Account[]) => {
    const existing = new Set(all.map((a) => `${a.institution}|${a.name}|${a.currency}`));
    const catalogue = catalogueAccounts()
      .map((c, i) => ({ c, i }))
      .filter(({ c }) => !existing.has(`${c.institution}|${c.name}|${c.currency}`));
    const t = line.target;
    const value = t.kind === "existing" ? `a:${t.account.id}` : t.kind === "skip" ? "skip" : t.kind === "new" ? `n:${catalogue.find(({ c }) => c.institution === t.account.institution && c.name === t.account.name && c.currency === t.account.currency)?.i ?? ""}` : "";
    const known = value === "skip" || all.some((a) => value === `a:${a.id}`) || catalogue.some(({ i }) => value === `n:${i}`);
    return { value: known ? value : "", existing: [...all].sort((a, b) => `${a.institution} ${a.name}`.localeCompare(`${b.institution} ${b.name}`)), catalogue };
  };

  return (
    <div className="flex flex-col gap-4">
      {passwordDialog}
      <div className="flex flex-wrap items-center gap-3 text-sm">
        <span className="font-medium break-all">{root ?? "Statements folder"}</span>
        {/* never held back by a reading in progress: choosing a folder leaves that reading behind */}
        <Button size="sm" disabled={running} onClick={() => void chooseFolder()}>
          Choose another folder…
        </Button>
        <Button size="sm" disabled={running || scanning !== null} onClick={() => void scan(source)}>
          Read again
        </Button>
        <Button size="sm" variant="ghost" disabled={running} onClick={onClose}>
          Back
        </Button>
      </div>
      <ErrorText error={error} />
      {scanning && <div className="text-xs text-neutral-500">{scanning}</div>}
      {plan && (
        <Card className="p-0">
          <Table>
            <thead>
              <tr>
                <Th>File</Th>
                <Th>Read as</Th>
                <Th>Account</Th>
                <Th>Status</Th>
              </tr>
            </thead>
            <tbody>
              {plan.lines.map((l) => {
                const o = options(l, accounts.data ?? []);
                const p = progress[l.id];
                return (
                  <tr key={l.id} className="align-top">
                    <Td className="max-w-xs text-xs break-all">
                      {l.file.relPath}
                      {l.hint?.part && <div className="text-neutral-500">{l.hint.part}</div>}
                    </Td>
                    <Td className="max-w-[14rem] text-xs text-neutral-600 dark:text-neutral-400">
                      {l.file.readerOptions && l.file.readerOptions.length > 0 && l.file.reader ? (
                        <Select aria-label={`How ${l.file.filename} is read`} value={`${l.file.reader.kind === "preset" ? "preset" : "saved"}:${l.file.reader.id}`} disabled={running} onChange={(e) => void chooseReader(l, e.target.value)} className="max-w-[14rem]">
                          {l.file.readerOptions.map((o) => (
                            <option key={`${o.kind}:${o.id}`} value={`${o.kind}:${o.id}`}>
                              {o.label}
                              {o.kind === "preset" && o.guess ? " (a guess)" : ""}
                            </option>
                          ))}
                          {onOpenFile && <option value="by_hand">Map its columns on the Import page…</option>}
                        </Select>
                      ) : (
                        (l.file.reader?.label ?? "—")
                      )}
                      {l.guess && !l.file.readerChosen && <div className="mt-0.5 text-amber-700 dark:text-amber-300">A layout guessed from its column names alone: check it, or read it another way.</div>}
                    </Td>
                    <Td className="text-xs">
                      {l.file.reader ? (
                        <Select aria-label={`Account for ${l.file.filename}`} value={o.value} disabled={running} onChange={(e) => void assign(l, e.target.value)} className="max-w-[16rem]">
                          {o.value === "" && <option value="">{l.target.kind === "none" ? "Choose the account…" : targetLabel(l)}</option>}
                          {l.target.kind === "none" && l.target.choices && (
                            <optgroup label="The accounts that fit">
                              {l.target.choices.map((a) => (
                                <option key={a.id} value={`a:${a.id}`}>
                                  {a.institution} · {a.name}
                                </option>
                              ))}
                            </optgroup>
                          )}
                          <optgroup label="Accounts">
                            {o.existing.map((a) => (
                              <option key={a.id} value={`a:${a.id}`}>
                                {a.institution} · {a.name}
                                {a.currency === "INR" ? "" : ` (${a.currency})`}
                              </option>
                            ))}
                          </optgroup>
                          <optgroup label="New account">
                            {o.catalogue.map(({ c, i }) => (
                              <option key={i} value={`n:${i}`}>
                                New: {c.institution} · {c.name}
                                {c.currency === "INR" ? "" : ` (${c.currency})`}
                              </option>
                            ))}
                          </optgroup>
                          <option value="skip">Don't import</option>
                        </Select>
                      ) : (
                        <span className="text-neutral-500">—</span>
                      )}
                      {"by" in l.target && l.target.by && <div className="mt-0.5 text-neutral-500">by {l.target.by}</div>}
                    </Td>
                    <Td className="max-w-md text-xs">
                      <Badge tone={p ? RUN_TONE[p.state] : TONE[l.status]}>{p ? (p.state === "running" ? "Importing…" : p.state === "done" ? "Imported" : p.state === "skipped" ? "Skipped" : "Failed") : LINE_STATUS_LABELS[l.status]}</Badge>
                      <div className="mt-0.5 line-clamp-3 text-neutral-600 dark:text-neutral-400" title={p?.text ?? l.detail}>
                        {p?.text ?? l.detail}
                      </div>
                      {/* two downloads of one period, each with rows the other lacks: the user keeps one */}
                      {!p && l.status === "choose" && l.choice && (
                        <div className="mt-1 flex flex-col gap-1">
                          {l.choice.downloads.map((d) => (
                            <div key={d.sha256} className="rounded border border-neutral-200 p-1.5 dark:border-neutral-700">
                              <div className="font-medium break-all">{d.filename}</div>
                              <div>
                                {d.rows} row{d.rows === 1 ? "" : "s"}
                                {d.first && d.last ? `, ${d.first} to ${d.last}` : ""}
                              </div>
                              {d.onlyHere.length > 0 && (
                                <div className="text-neutral-500">
                                  Only in this one: {d.onlyHere.slice(0, 5).join("; ")}
                                  {d.onlyHere.length > 5 ? `; and ${d.onlyHere.length - 5} more` : ""}
                                </div>
                              )}
                              <Button size="sm" className="mt-1" disabled={running} onClick={() => void keep(l, d.sha256)}>
                                Keep this one
                              </Button>
                            </div>
                          ))}
                        </div>
                      )}
                      {/* a line its reader could not read, or a guessed layout: imported by hand, one file at a time */}
                      {!p && onOpenFile && (l.status === "by_hand" || (l.guess && l.status === "no_account")) && (
                        <Button size="sm" className="mt-1" disabled={running} onClick={() => onOpenFile(l.file.path, l.target.kind === "existing" ? l.target.account.id : null)}>
                          Open on the Import page
                        </Button>
                      )}
                      {/* what looks wrong about the file against the others: a second download, the wrong year, a gap */}
                      {l.warnings?.map((w) => (
                        <div key={w} className="mt-0.5 text-amber-700 dark:text-amber-300">
                          ⚠ {w}
                        </div>
                      ))}
                    </Td>
                  </tr>
                );
              })}
              {plan.lines.length === 0 && (
                <tr>
                  <Td colSpan={4} className="text-center text-xs text-neutral-500">
                    No statement files here (CSV, XLS, XLSX or PDF; notes, JSON and the dumps folder are left out).
                  </Td>
                </tr>
              )}
            </tbody>
          </Table>
        </Card>
      )}
      {plan && (
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="text-xs text-neutral-500">
            {summary ?? "Each line is imported as a single import would be: its holdings rebuilt, redemptions booked, saved decisions applied, prices fetched. A file that fails stops only itself."}
            <AutoPricesLine status={autoPrices.status} className="mt-1" />
          </div>
          <Button variant="primary" disabled={running || todo.length === 0} onClick={() => void run()}>
            {running ? "Importing…" : `Import ${todoFiles} file${todoFiles === 1 ? "" : "s"}${todo.length > todoFiles ? ` (${todo.length} accounts)` : ""}`}
          </Button>
        </div>
      )}
    </div>
  );
}
