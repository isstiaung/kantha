// A backup's one zip file, made and opened. Both take long on many statements, so the app has them done beside the page (zip.ts).
import { deflateSync, unzipSync, Zip, ZipDeflate, ZipPassThrough } from "fflate";

export type Files = Record<string, Uint8Array>;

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
