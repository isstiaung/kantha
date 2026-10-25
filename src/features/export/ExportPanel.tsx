import { useState } from "react";
import { useDb } from "@/app/DbProvider";
import { exportCsvBundle, holdingsXlsx, netWorthPdf, zipFiles } from "@/core/export";
import { today } from "@/core/model/dates";
import { pickSavePath, writeBytes } from "@/platform";
import { Button, Card, ErrorText, Field, Input } from "@/ui/primitives";

type Job = "csv" | "xlsx" | "pdf";

const LABELS: Record<Job, string> = { csv: "CSV bundle", xlsx: "Holdings snapshot", pdf: "Net worth statement" };

/** Three report/export buttons. Builds bytes in core, saves through the platform layer. Embedded in Settings. */
export function ExportPanel() {
  const { db } = useDb();
  const [asOf, setAsOf] = useState(today());
  const [busy, setBusy] = useState<Job | null>(null);
  const [progress, setProgress] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);

  async function run(job: Job, defaultName: string, extension: string, build: () => Promise<Uint8Array>) {
    setBusy(job);
    setError(null);
    setProgress(null);
    try {
      // Ask for the destination first so a cancel costs nothing.
      const path = await pickSavePath({ defaultName, extensions: [extension], title: `Save ${LABELS[job]}` });
      if (path === null) {
        setProgress(`${LABELS[job]} cancelled`);
        return;
      }
      setProgress(`${LABELS[job]}: building...`);
      const bytes = await build();
      setProgress(`${LABELS[job]}: writing ${(bytes.byteLength / 1024).toFixed(0)} KB...`);
      await writeBytes(path, bytes);
      setProgress(`${LABELS[job]} saved to ${path}`);
    } catch (e) {
      setError(e);
      setProgress(null);
    } finally {
      setBusy(null);
    }
  }

  const stamp = asOf.replace(/-/g, "");

  return (
    <Card className="p-4">
      <h2 className="mb-1 text-sm font-semibold">Export</h2>
      <p className="mb-3 text-xs text-neutral-500">
        Normalised CSVs for every table, or a report as of a date. Reports are tracking-grade: values use the latest price or valuation on or before the date.
      </p>
      <div className="mb-3 flex flex-wrap items-end gap-3">
        <Field label="As of" className="w-44">
          <Input type="date" value={asOf} max={today()} onChange={(e) => setAsOf(e.target.value || today())} />
        </Field>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button
          variant="primary"
          disabled={busy !== null}
          onClick={() => run("csv", `kantha-csv-${today().replace(/-/g, "")}.zip`, "zip", async () => zipFiles(await exportCsvBundle(db)))}
        >
          {busy === "csv" ? "Exporting..." : "CSV bundle (.zip)"}
        </Button>
        <Button disabled={busy !== null || !asOf} onClick={() => run("xlsx", `holdings-${stamp}.xlsx`, "xlsx", () => holdingsXlsx(db, asOf))}>
          {busy === "xlsx" ? "Building..." : "Holdings snapshot (.xlsx)"}
        </Button>
        <Button disabled={busy !== null || !asOf} onClick={() => run("pdf", `net-worth-${stamp}.pdf`, "pdf", () => netWorthPdf(db, asOf))}>
          {busy === "pdf" ? "Building..." : "Net worth statement (.pdf)"}
        </Button>
      </div>
      {progress && <div className="mt-3 break-all text-xs text-emerald-700 dark:text-emerald-400">{progress}</div>}
      <div className="mt-2">
        <ErrorText error={error} />
      </div>
    </Card>
  );
}
