// The days a recorded file covers, worked out one way for every page that asks (the due list, To settle's "statements
// end", the transfer coverage).
//
// A file can print a period that runs past the day it was made: a year's report downloaded in July prints "1 Apr to 31 Mar",
// a bank's download form echoes the "to" date that was typed. Nothing after the day the file is from can be in it, so the
// printed end is capped at that day. The day is the file's own where the import recorded one (`params.fileDay`: the
// file's date on disk, which a re-import of the same file repeats), else the day it was imported. A printed end is never
// taken below the file's last dated line on or before that day: a line the file holds is covered, whatever its heading says.

import type { ImportBatch } from "@/core/db/schema";
import type { IsoDate } from "@/core/model/dates";

export interface FileSpan {
  from: IsoDate;
  to: IsoDate;
}

const span = (v: unknown): FileSpan | null => {
  const p = v as { from?: unknown; to?: unknown } | null | undefined;
  return p && typeof p.from === "string" && typeof p.to === "string" ? { from: p.from, to: p.to } : null;
};

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

/** The day a file is from: its own date where the import recorded one, else the day it was imported. */
export function fileDayOf(b: Pick<ImportBatch, "params" | "importedAt">): IsoDate | null {
  const own = b.params.fileDay;
  const imported = typeof b.importedAt === "string" && b.importedAt.length >= 10 ? b.importedAt.slice(0, 10) : null;
  if (typeof own === "string" && ISO_DAY.test(own)) return imported && imported < own ? imported : own;
  return imported;
}

/**
 * The period a file prints (a report's `period`, the period above a statement's rows, `covers`: the earliest start and the
 * latest end of the two), its end capped at the day the file is from and never below `lastLine`, its last dated line.
 * Null when it prints none.
 */
export function printedSpan(b: Pick<ImportBatch, "params" | "importedAt">, lastLine: IsoDate | null = null): FileSpan | null {
  const spans = [span(b.params.period), span(b.params.covers)].filter((s): s is FileSpan => s !== null);
  if (spans.length === 0) return null;
  const from = spans.map((s) => s.from).sort()[0]!;
  let to = spans.map((s) => s.to).sort().at(-1)!;
  const day = fileDayOf(b);
  if (day && to > day) to = day;
  // a line dated after the file's own day (a report dating its charges on the period's last day) is not a day it has seen
  const last = [lastLine, span(b.params.span)?.to ?? null].filter((d): d is IsoDate => d !== null && (day === null || d <= day)).sort().at(-1);
  if (last && to < last) to = last;
  if (to < from) to = from;
  return { from, to };
}

/** The last day a file covers: its printed period's (capped) end, else the last day its lines span (`params.span`). */
export function fileEnd(b: Pick<ImportBatch, "params" | "importedAt">, lastLine: IsoDate | null = null): IsoDate | null {
  return printedSpan(b, lastLine)?.to ?? span(b.params.span)?.to ?? lastLine;
}
