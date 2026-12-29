// Reading and writing files at the platform edge: a kept statement copy (inside the imports folder) is read and
// written by the Rust side, which decrypts and encrypts it; every other file goes through the file plugin as it always did.
// A backup reads and writes kept copies exactly as they are stored, and says so by the function it calls.
import { beforeEach, describe, expect, it, vi } from "vitest";

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  readFile: vi.fn(),
  writeFile: vi.fn(),
  exists: vi.fn(),
  mkdir: vi.fn(),
}));
vi.mock("@tauri-apps/api/core", () => ({ invoke: h.invoke }));
vi.mock("@tauri-apps/api/path", () => ({
  appDataDir: async () => "/Users/someone/Library/Application Support/app.test",
  join: async (...parts: string[]) => parts.join("/"),
  dirname: async (p: string) => p.slice(0, p.lastIndexOf("/")),
  documentDir: async () => "/Users/someone/Documents",
}));
vi.mock("@tauri-apps/plugin-fs", () => ({ readFile: h.readFile, writeFile: h.writeFile, exists: h.exists, mkdir: h.mkdir, readDir: vi.fn(), remove: vi.fn(), stat: vi.fn() }));
vi.mock("./env", () => ({ isTauri: () => true }));

import { isInside, readBytes, readBytesAsStored, writeBytes, writeBytesAsStored } from "./fs";

const DATA = "/Users/someone/Library/Application Support/app.test";
const KEPT = `${DATA}/imports/2026-12-28/0123456789ab-statement.pdf`;
const bytes = new Uint8Array([1, 2, 3]);

beforeEach(() => {
  for (const f of Object.values(h)) f.mockReset();
  h.invoke.mockImplementation(async (command: string) => (command === "vault_read_file" ? new Uint8Array([7, 7]).buffer : null));
  h.readFile.mockResolvedValue(new Uint8Array([5, 5]));
  h.exists.mockResolvedValue(true);
});

describe("a kept statement copy", () => {
  it("is read through the lock, never by the file plugin", async () => {
    expect([...(await readBytes(KEPT))]).toEqual([7, 7]);
    expect(h.invoke.mock.calls).toEqual([["vault_read_file", { path: KEPT }]]);
    expect(h.readFile).not.toHaveBeenCalled();
  });

  it("is written through the lock, which makes its folders itself", async () => {
    await writeBytes(KEPT, bytes);
    expect(h.invoke.mock.calls).toEqual([["vault_write_file", bytes, { headers: { path: encodeURIComponent(KEPT) } }]]);
    expect(h.writeFile).not.toHaveBeenCalled();
    expect(h.mkdir).not.toHaveBeenCalled();
  });

  it("is read and written as it is stored only when a backup asks for exactly that", async () => {
    expect([...(await readBytesAsStored(KEPT))]).toEqual([5, 5]);
    await writeBytesAsStored(KEPT, bytes);
    expect(h.readFile.mock.calls).toEqual([[KEPT]]);
    expect(h.writeFile.mock.calls).toEqual([[KEPT, bytes]]);
    expect(h.invoke).not.toHaveBeenCalled();
  });
});

describe("any other file", () => {
  const OTHERS = [
    "/Users/someone/Documents/statements/bank/2026-12.pdf",
    "/Users/someone/Downloads/kantha-backup-2026-12-28.zip",
    `${DATA}/backups/tmp-1.sqlite`,
    `${DATA}/vault.json`,
    // beside the folder, or merely named like it
    `${DATA}/imports`,
    `${DATA}/imports-old/a.pdf`,
    "/somewhere/else/imports/a.pdf",
  ];

  it("is read by the file plugin as before", async () => {
    for (const path of OTHERS) expect([...(await readBytes(path))]).toEqual([5, 5]);
    expect(h.readFile.mock.calls.map((c) => c[0])).toEqual(OTHERS);
    expect(h.invoke).not.toHaveBeenCalled();
  });

  it("is written by the file plugin as before, its folder made when it is not there", async () => {
    h.exists.mockResolvedValueOnce(false);
    for (const path of OTHERS) await writeBytes(path, bytes);
    expect(h.writeFile.mock.calls).toEqual(OTHERS.map((path) => [path, bytes]));
    expect(h.mkdir.mock.calls).toEqual([["/Users/someone/Documents/statements/bank", { recursive: true }]]);
    expect(h.invoke).not.toHaveBeenCalled();
  });
});

describe("inside a folder", () => {
  it("goes by how the paths are written, with either slash", () => {
    expect(isInside("/a/imports/x.pdf", "/a/imports")).toBe(true);
    expect(isInside("/a/imports/2026/x.pdf", "/a/imports/")).toBe(true);
    expect(isInside("C:\\a\\imports\\x.pdf", "C:\\a\\imports")).toBe(true);
    expect(isInside("/a/imports", "/a/imports")).toBe(false);
    expect(isInside("/a/importsx/x.pdf", "/a/imports")).toBe(false);
    expect(isInside("/a/x.pdf", "")).toBe(false);
  });
});
