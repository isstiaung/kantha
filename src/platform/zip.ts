// Packing and opening a backup without holding up the page: zipWorker.ts does it on a thread of its own. Where there is none to be
// had, the page does it itself: slower to look at, and the same file.
import { t } from "@/strings";
import { pack, unpack, type Files } from "./packing";

export type Asked = { files: Files; zip?: undefined } | { zip: Uint8Array; files?: undefined };
export type Answer = { ready: true } | { part: number } | { zip: Uint8Array } | { files: Files } | { error: string };

const START_WITHIN_MS = 5000;

/** The thread once it is up, or null where one cannot be started. Nothing is handed to it before that: what is handed over is gone here. */
function started(): Promise<Worker | null> {
  if (typeof Worker === "undefined") return Promise.resolve(null);
  return new Promise((done) => {
    let worker: Worker;
    try {
      worker = new Worker(new URL("./zipWorker.ts", import.meta.url), { type: "module" });
    } catch {
      done(null);
      return;
    }
    const give = (up: boolean) => {
      clearTimeout(late);
      worker.onmessage = worker.onerror = null;
      if (!up) worker.terminate();
      done(up ? worker : null);
    };
    const late = setTimeout(() => give(false), START_WITHIN_MS);
    worker.onmessage = () => give(true);
    worker.onerror = () => give(false);
  });
}

async function ask<T>(asked: Asked, give: readonly Uint8Array[], here: () => T, answerOf: (a: Answer) => T | undefined, at?: (part: number) => void): Promise<T> {
  const worker = await started();
  if (!worker) return here();
  try {
    return await new Promise<T>((done, failed) => {
      // an error that says nothing, or an answer that cannot be read, is still said in words
      worker.onerror = (e) => failed(new Error(e.message || t("settings.backup.errors.packingStopped")));
      worker.onmessageerror = () => failed(new Error(t("settings.backup.errors.packingStopped")));
      worker.onmessage = ({ data }: MessageEvent<Answer>) => {
        if ("part" in data) at?.(data.part);
        else if ("error" in data) failed(new Error(data.error));
        else {
          const answer = answerOf(data);
          if (answer !== undefined) done(answer);
        }
      };
      worker.postMessage(asked, [...new Set(give.map((b) => b.buffer as ArrayBuffer))]);
    });
  } finally {
    worker.terminate();
  }
}

/** One zip of the files, which are used up by it; `at` is told how much of them is in, from 0 to 1. */
export const zipFilesAway = (files: Files, at?: (part: number) => void): Promise<Uint8Array> =>
  ask({ files }, Object.values(files), () => pack(files, at), (a) => ("zip" in a ? a.zip : undefined), at);

/** The files of a zip, which is used up by it. */
export const unzipAway = (zip: Uint8Array): Promise<Files> => ask({ zip }, [zip], () => unpack(zip), (a) => ("files" in a ? a.files : undefined));
