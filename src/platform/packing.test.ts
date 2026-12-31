import { describe, expect, it } from "vitest";
import { MOST_BYTES, MOST_FILES, pack, tooMuchForOneZip, unpack } from "./packing";
import { unzipAway, zipFilesAway } from "./zip";

/** Bytes that cannot be packed any smaller, as an encrypted file's. */
const noise = (n: number) => {
  let x = 88172645;
  return Uint8Array.from({ length: n }, () => {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    return x & 255;
  });
};
const files = { "finance.sqlite": new Uint8Array(3_000_000).fill(7), "imports/a/scan.pdf": noise(1_500_000), "imports/empty.csv": new Uint8Array(0), "imports/ஆவணம் 1.csv": new TextEncoder().encode("Date,Amount\n2026-12-29,100\n") };

describe("a backup's zip", () => {
  it("gives back every file as it was, an empty one and one named in Tamil too", () => {
    const zip = pack(files);
    expect(unpack(zip)).toEqual(files);
    // the data shrinks; what cannot is put in as it is
    expect(zip.length).toBeLessThan(1_600_000);
  });

  it("says how much is in, always more, up to all of it", () => {
    const parts: number[] = [];
    pack(files, (p) => parts.push(p));
    expect(parts.length).toBeGreaterThan(4);
    expect(parts).toEqual([...parts].sort((a, b) => a - b));
    expect(parts.at(-1)).toBe(1);
  });

  it("is the same where no thread of its own can be had", async () => {
    expect(await unzipAway(await zipFilesAway({ ...files }))).toEqual(files);
  });

  it("a file that is no zip is refused", async () => {
    await expect(unzipAway(noise(1000))).rejects.toThrow();
  });
});

describe("what one zip can hold", () => {
  const many = (n: number) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`imports/${i}.pdf`, { length: 10 }]));

  it("is 65,535 files and no more: one more reads back as a part of itself", () => {
    expect(tooMuchForOneZip(many(MOST_FILES))).toBeNull();
    expect(tooMuchForOneZip(many(MOST_FILES + 1))).toBe("files");
  });

  it("is under 4 GB, the names and headings counted", () => {
    expect(tooMuchForOneZip({ "finance.sqlite": { length: MOST_BYTES - 1024 } })).toBeNull();
    expect(tooMuchForOneZip({ "finance.sqlite": { length: MOST_BYTES - 100 } })).toBe("bytes");
    expect(tooMuchForOneZip({ a: { length: 2 ** 31 }, b: { length: 2 ** 31 } })).toBe("bytes");
  });
});
