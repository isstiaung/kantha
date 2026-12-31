// A backup's one zip file, made and opened. Both take long on many statements, so the app has them done beside the page (zip.ts).
import { deflateSync, unzipSync, Zip, ZipDeflate, ZipPassThrough } from "fflate";

export type Files = Record<string, Uint8Array>;

/** What one zip file can hold as the app writes it (no ZIP64): this many files, and under this many bytes. */
export const MOST_FILES = 65_535;
export const MOST_BYTES = 0xffff_ffff;

/** Why these files do not fit one zip, or null when they do. A zip of more reads back as a part of itself, with no error. */
export function tooMuchForOneZip(files: Record<string, { length: number }>): "files" | "bytes" | null {
  const all = Object.values(files);
  if (all.length > MOST_FILES) return "files";
  // the names and each file's few dozen bytes of headings are in the file too: a margin for them
  return all.reduce((sum, f) => sum + f.length + 512, 0) > MOST_BYTES ? "bytes" : null;
}

const PIECE = 1 << 20;
const SAMPLE = 1 << 14;

/** Whether packing makes it smaller, tried on a piece of its middle: an encrypted file, or a scan, is put in as it is. */
function shrinks(bytes: Uint8Array): boolean {
  const from = Math.max(0, Math.floor((bytes.length - SAMPLE) / 2));
  const piece = bytes.subarray(from, from + SAMPLE);
  return deflateSync(piece, { level: 1 }).length < piece.length * 0.97;
}

/** One zip of the files; `at` is told how much of them is in, from 0 to 1. */
export function pack(files: Files, at: (part: number) => void = () => {}): Uint8Array<ArrayBuffer> {
  const pieces: Uint8Array[] = [];
  const zip = new Zip((error, piece) => {
    if (error) throw error;
    pieces.push(piece);
  });
  const total = Object.values(files).reduce((sum, b) => sum + b.length, 0);
  let packed = 0;
  for (const [name, bytes] of Object.entries(files)) {
    const entry = shrinks(bytes) ? new ZipDeflate(name, { level: 6 }) : new ZipPassThrough(name);
    zip.add(entry);
    for (let i = 0; i < bytes.length || i === 0; i += PIECE) {
      const piece = bytes.subarray(i, i + PIECE);
      entry.push(piece, i + PIECE >= bytes.length);
      packed += piece.length;
      at(total > 0 ? packed / total : 1);
    }
  }
  zip.end();
  const out = new Uint8Array(pieces.reduce((sum, p) => sum + p.length, 0));
  let to = 0;
  for (const piece of pieces) {
    out.set(piece, to);
    to += piece.length;
  }
  return out;
}

export const unpack = (zip: Uint8Array): Files => unzipSync(zip);
