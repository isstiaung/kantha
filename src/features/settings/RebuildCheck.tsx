import { useState } from "react";
import { useDb } from "@/app/DbProvider";
import { Decimal } from "@/core/model/decimal";
import { today } from "@/core/model/dates";
import {
  SECTION_LABELS,
  buildSnapshot,
  diffSnapshots,
  groupDifferences,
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
import { Button, Card, Dialog, ErrorText } from "@/ui/primitives";
import { fmtDate } from "@/ui/format";

/** Rows shown per section before the rest is summarised. */
const SHOWN_PER_SECTION = 300;

interface Comparison {
  file: string;
  saved: ResultsSnapshot;
  differences: SnapshotDifference[];
  notCompared: SectionId[];
}

/**
 * Rebuild check. Save a results snapshot before Start over; after the rebuild, compare with it. The snapshot is a JSON
 * file outside the database, so Start over leaves it alone.
 */
export function RebuildCheck() {
  const { db } = useDb();
  const [busy, setBusy] = useState<"save" | "compare" | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [comparison, setComparison] = useState<Comparison | null>(null);

  async function save() {
    setBusy("save");
    setError(null);
    setMsg(null);
    try {
      const asOf = today();
      // ask for the file first, so a cancel costs nothing
      const path = await pickSavePath({ defaultName: `results-snapshot-${asOf}.json`, extensions: ["json"], title: "Save a results snapshot", defaultDir: await statementsDir() });
      if (path === null) {
        setMsg("Not saved.");
        return;
      }
      setMsg("Building the snapshot…");
      const snapshot = await buildSnapshot(db, asOf);
      await writeBytes(path, new TextEncoder().encode(serializeSnapshot(snapshot)));
      setMsg(`Saved ${lineCount(snapshot)} lines as of ${fmtDate(asOf)} to ${path}.`);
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
    try {
      const [path] = await pickFiles({ multiple: false, extensions: ["json"], title: "Choose a results snapshot", defaultPath: await statementsDir() });
      if (!path) {
        setMsg("No file chosen.");
        return;
      }
      const saved = parseSnapshot(new TextDecoder().decode(await readBytes(path)));
      setMsg(`Rebuilding the figures as of ${fmtDate(saved.asOf)}…`);
      const now = await buildSnapshot(db, saved.asOf);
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
      <h2 className="mb-1 text-sm font-semibold">Rebuild check</h2>
      <p className="mb-3 text-xs text-neutral-500">
        Save a results snapshot before you start over. It is a file outside the database, so Start over keeps it. After you rebuild, compare with it. Each difference is a decision you have not redone yet, or a rule that does not replay.
      </p>
      <div className="flex flex-wrap gap-2">
        <Button variant="primary" disabled={busy !== null} onClick={() => void save()}>
          {busy === "save" ? "Saving…" : "Save a results snapshot…"}
        </Button>
        <Button disabled={busy !== null} onClick={() => void compare()}>
          {busy === "compare" ? "Comparing…" : "Compare with a snapshot…"}
        </Button>
      </div>
      {msg && <div className="mt-3 break-all text-xs text-emerald-700 dark:text-emerald-400">{msg}</div>}
      <div className="mt-2">
        <ErrorText error={error} />
      </div>
      <Dialog open={comparison !== null} onClose={() => setComparison(null)} title="Rebuild check" width="max-w-5xl">
        {comparison && <ComparisonView c={comparison} />}
      </Dialog>
    </Card>
  );
}

function ComparisonView({ c }: { c: Comparison }) {
  const groups = groupDifferences(c.differences);
  const name = c.file.split(/[\\/]/).pop() ?? c.file;
  return (
    <div className="flex max-h-[75vh] flex-col gap-3 overflow-y-auto text-sm">
      <p className="text-xs text-neutral-500">
        Snapshot {name}, as of {fmtDate(c.saved.asOf)}
        {c.saved.createdAt ? `, saved ${fmtDate(c.saved.createdAt)}` : ""}. The current data was rebuilt as of the same day. Rows dated later are left out.
      </p>
      {c.differences.length === 0 ? (
        <p className="font-medium text-emerald-700 dark:text-emerald-400">No differences. The current data gives every figure in the snapshot.</p>
      ) : (
        <>
          <p>
            <span className="font-medium">
              {c.differences.length} difference{c.differences.length === 1 ? "" : "s"} in {groups.length} section{groups.length === 1 ? "" : "s"}.
            </span>{" "}
            Each is a decision not yet redone, or a rule that does not replay.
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
        <p className="text-xs text-neutral-500">Not compared, because only one side has them: {c.notCompared.map((s) => SECTION_LABELS[s]).join(", ")}.</p>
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
            <th className="px-3 py-1.5 font-medium">Line</th>
            <th className="px-3 py-1.5 font-medium">Figure</th>
            <th className="px-3 py-1.5 font-medium">In the snapshot</th>
            <th className="px-3 py-1.5 font-medium">Now</th>
            <th className="px-3 py-1.5 text-right font-medium">Change</th>
          </tr>
        </thead>
        <tbody>
          {shown.map((d, i) => (
            <tr key={i} className="border-t border-neutral-100 align-top dark:border-neutral-800">
              <td className="px-3 py-1.5 break-words">{d.key}</td>
              <td className="px-3 py-1.5 text-neutral-500">{d.field ?? (d.change === "added" ? "new line" : "line gone")}</td>
              <td className="num px-3 py-1.5 break-all">{show(d.before, d.change === "added")}</td>
              <td className="num px-3 py-1.5 break-all">{show(d.after, d.change === "removed")}</td>
              <td className="num px-3 py-1.5 text-right whitespace-nowrap">{delta(d)}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {rows.length > shown.length && <p className="px-3 py-2 text-xs text-neutral-500">Showing the first {shown.length} of {rows.length}.</p>}
    </div>
  );
}

function show(v: SnapshotValue | SnapshotRecord, absent: boolean): string {
  if (absent) return "absent";
  if (v === null) return "none";
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (typeof v === "object") return Object.entries(v).map(([k, x]) => `${k}: ${show(x, false)}`).join("; ");
  return String(v);
}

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
