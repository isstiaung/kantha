// Saved statement passwords: the list's rules, the order of trying, and the import asking only when no
// saved password opens the file. The store is a fake; the files are the synthetic encrypted fixtures.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { testDb } from "@/core/db/testing";
import { planFolder, RunPasswords } from "./folder";
import { PdfPasswordError } from "./pdf/extract";
import {
  addSavedPassword,
  labelFromFile,
  MAX_LABEL,
  parseSavedPasswords,
  removeSavedPassword,
  SavedPasswords,
  serialiseSavedEntries,
  serialiseSavedPasswords,
  tryPasswords,
  usedFirst,
  type PasswordStore,
  type SavedPassword,
} from "./savedPasswords";

const FIXTURES = join(process.cwd(), "fixtures");
const ENCRYPTED = "hdfc/hdfc_savings_like_encrypted.pdf";
const FIXTURE_PASSWORD = (JSON.parse(readFileSync(join(FIXTURES, "hdfc/hdfc_savings_like.expected.json"), "utf8")) as { password: string }).password;

const entry = (id: string, password: string, label = `Label ${id}`): SavedPassword => ({ id, label, password });

/** A store in memory that counts what is asked of it and can be made to fail. */
function fakeStore(initial: SavedPassword[] = []) {
  const state = { held: initial, loads: 0, saves: 0, failLoad: null as string | null, failSave: null as string | null };
  const store: PasswordStore = {
    place: { kind: "system", computer: "this computer", store: "a test store" },
    async load() {
      state.loads += 1;
      if (state.failLoad) throw new Error(state.failLoad);
      return state.held.map((e) => ({ ...e }));
    },
    async save(list) {
      state.saves += 1;
      if (state.failSave) throw new Error(state.failSave);
      state.held = list.map((e) => ({ ...e }));
    },
  };
  return { store, state };
}

let n = 0;
const ids = () => `id-${++n}`;

/** A file that opens with `right` only (with no password when `right` is undefined). */
function file(right: string | undefined) {
  const tried: (string | undefined)[] = [];
  const attempt = async (pw: string | undefined) => {
    tried.push(pw);
    if (pw !== right) throw new PdfPasswordError(pw === undefined ? "needed" : "incorrect");
    return `opened with ${pw ?? "nothing"}`;
  };
  return { attempt, tried };
}

describe("the saved list as text", () => {
  it("goes out and comes back the same", () => {
    const list = [entry("a", "one two"), entry("b", 'quo"te\\'), entry("c", " spaces kept ")];
    expect(parseSavedPasswords(serialiseSavedPasswords(list))).toEqual(list);
    // one text per entry, for a store that keeps the list in parts; the parts read back in order
    const parts = serialiseSavedEntries(list);
    expect(parts).toHaveLength(3);
    expect(parseSavedPasswords([`[${parts[0]},${parts[1]}]`, `[${parts[2]}]`])).toEqual(list);
  });

  it("what is not a list of entries reads as nothing saved", () => {
    expect(parseSavedPasswords(null)).toEqual([]);
    expect(parseSavedPasswords(undefined)).toEqual([]);
    expect(parseSavedPasswords("")).toEqual([]);
    expect(parseSavedPasswords([])).toEqual([]);
    expect(parseSavedPasswords("not json {")).toEqual([]);
    expect(parseSavedPasswords('{"id":"a","label":"x","password":"p"}')).toEqual([]);
    expect(parseSavedPasswords('"a string"')).toEqual([]);
    expect(parseSavedPasswords("42")).toEqual([]);
  });

  it("a broken entry or part is left out, the rest kept; a password saved twice is kept once", () => {
    const text = JSON.stringify([null, 7, "x", { id: "a", label: "A", password: "p1" }, { id: "b", label: "B" }, { id: "c", label: "C", password: "" }, { id: "d", label: "D", password: 5 }, { id: "e", label: "E again", password: "p1" }, { label: "  ", password: "p2" }, { id: "a", label: "same id", password: "p3" }]);
    const list = parseSavedPasswords([text, "broken part ["]);
    expect(list.map((e) => [e.label, e.password])).toEqual([
      ["A", "p1"],
      ["Password 2", "p2"],
      ["same id", "p3"],
    ]);
    // every entry has an id of its own, so one can be removed
    expect(new Set(list.map((e) => e.id)).size).toBe(3);
  });
});

describe("adding and removing", () => {
  it("a new password goes first, labelled as typed or from the file it first opened", () => {
    const one = addSavedPassword([], { password: "p1", filename: "2026-03.pdf" }, "i1");
    expect(one).toEqual([{ id: "i1", label: labelFromFile("2026-03.pdf"), password: "p1" }]);
    const two = addSavedPassword(one, { password: "p2", label: "  HDFC cards  " }, "i2");
    expect(two.map((e) => e.label)).toEqual(["HDFC cards", "Opens 2026-03.pdf"]);
    expect(addSavedPassword(two, { password: "p3" }, "i3")[0]).toEqual({ id: "i3", label: "Password 3", password: "p3" });
  });

  it("the same password is never saved twice: it moves first and takes a label only when one was typed", () => {
    const list = [entry("a", "p1", "First"), entry("b", "p2", "Second")];
    expect(addSavedPassword(list, { password: "p2", filename: "other.pdf" }, "new")).toEqual([entry("b", "p2", "Second"), entry("a", "p1", "First")]);
    expect(addSavedPassword(list, { password: "p2", label: "Axis cards" }, "new")).toEqual([entry("b", "p2", "Axis cards"), entry("a", "p1", "First")]);
    // spaces are part of a password: this is another one
    expect(addSavedPassword(list, { password: "p2 " }, "new")).toHaveLength(3);
  });

  it("an empty password is not saved, and a long label is cut", () => {
    expect(addSavedPassword([entry("a", "p1")], { password: "", label: "x" }, "new")).toEqual([entry("a", "p1")]);
    expect(addSavedPassword([], { password: "p", label: "x".repeat(300) }, "new")[0]!.label).toHaveLength(MAX_LABEL);
    expect(addSavedPassword([], { password: "p", filename: `${"y".repeat(300)}.pdf` }, "new")[0]!.label).toHaveLength(MAX_LABEL);
  });

  it("removing takes one out by its id; the one that just worked goes first", () => {
    const list = [entry("a", "p1"), entry("b", "p2"), entry("c", "p3")];
    expect(removeSavedPassword(list, "b").map((e) => e.id)).toEqual(["a", "c"]);
    expect(removeSavedPassword(list, "nope")).toEqual(list);
    expect(usedFirst(list, "c").map((e) => e.id)).toEqual(["c", "a", "b"]);
    expect(usedFirst(list, "nope")).toEqual(list);
  });
});

describe("trying the saved passwords on a file", () => {
  const list = [entry("a", "p1"), entry("b", "p2"), entry("c", "p3")];

  it("no password first, then each saved one in order, and says which worked", async () => {
    const plain = file(undefined);
    expect(await tryPasswords(list, plain.attempt)).toEqual({ value: "opened with nothing", password: undefined, entry: null });
    expect(plain.tried).toEqual([undefined]);

    const third = file("p3");
    expect(await tryPasswords(list, third.attempt)).toEqual({ value: "opened with p3", password: "p3", entry: list[2] });
    expect(third.tried).toEqual([undefined, "p1", "p2", "p3"]);
  });

  it("null when none opens it; passwords the caller tried are left out", async () => {
    const other = file("something else");
    expect(await tryPasswords(list, other.attempt, { none: false, skip: ["p2"] })).toBeNull();
    expect(other.tried).toEqual(["p1", "p3"]);
  });

  it("a failure that is not about the password is the file's own and is thrown", async () => {
    const broken = async () => {
      throw new Error("not a PDF");
    };
    await expect(tryPasswords(list, broken)).rejects.toThrow("not a PDF");
  });
});

describe("the saved passwords of the app", () => {
  it("a file that needs no password never reads the store", async () => {
    const { store, state } = fakeStore([entry("a", "p1")]);
    const saved = new SavedPasswords(store, ids);
    expect(await saved.open(file(undefined).attempt)).toMatchObject({ password: undefined });
    expect(state.loads).toBe(0);
  });

  it("the store is read once; the password that worked last is tried first from then on, here and after a restart", async () => {
    const { store, state } = fakeStore([entry("a", "p1"), entry("b", "p2"), entry("c", "p3")]);
    const saved = new SavedPasswords(store, ids);
    const first = file("p3");
    expect(await saved.open(first.attempt)).toMatchObject({ password: "p3", entry: { id: "c" } });
    expect(first.tried).toEqual([undefined, "p1", "p2", "p3"]);
    const second = file("p3");
    await saved.open(second.attempt);
    expect(second.tried).toEqual([undefined, "p3"]);
    expect(state.loads).toBe(1);
    // the order was written once, not again for the file that found it first already
    expect(state.saves).toBe(1);
    expect((await new SavedPasswords(store, ids).list()).map((e) => e.id)).toEqual(["c", "a", "b"]);
  });

  it("a password from the prompt is saved under the file it opened, once", async () => {
    const { store, state } = fakeStore();
    const saved = new SavedPasswords(store, ids);
    expect(await saved.remember("p1", "2026-03.pdf")).toBe(true);
    expect(await saved.remember("p1", "2026-04.pdf")).toBe(true);
    expect(state.held.map((e) => [e.label, e.password])).toEqual([["Opens 2026-03.pdf", "p1"]]);
    expect(state.saves).toBe(1);
  });

  it("what is saved can be asked after without reading the store: nothing is known until it was read, or a password was saved", async () => {
    const { store, state } = fakeStore([entry("a", "one")]);
    const saved = new SavedPasswords(store);
    expect([saved.known(), saved.problem(), state.loads]).toEqual([null, null, 0]);
    // a password saved before the list was ever shown is added to what was there
    await saved.add("New", "two");
    expect(saved.known()?.map((e) => e.label)).toEqual(["New", "Label a"]);
    expect(state.held.map((e) => e.password)).toEqual(["two", "one"]);
    expect(state.loads).toBe(1);
  });

  it("Settings adds by label and removes by id", async () => {
    const { store, state } = fakeStore();
    const saved = new SavedPasswords(store, ids);
    await saved.add("HDFC cards", "p1");
    const list = await saved.add("Axis cards", "p2");
    expect(list.map((e) => e.label)).toEqual(["Axis cards", "HDFC cards"]);
    expect((await saved.remove(list[1]!.id)).map((e) => e.label)).toEqual(["Axis cards"]);
    expect(state.held.map((e) => e.password)).toEqual(["p2"]);
  });

  it("changes made at the same moment are each kept", async () => {
    const { store, state } = fakeStore();
    const saved = new SavedPasswords(store, ids);
    await Promise.all([saved.add("A", "p1"), saved.remember("p2", "b.pdf"), saved.add("C", "p3")]);
    expect(state.held.map((e) => e.password).sort()).toEqual(["p1", "p2", "p3"]);
  });

  it("a store that cannot be read is nothing saved, says why, is not asked again for every file, and is never written over", async () => {
    const { store, state } = fakeStore([entry("a", "p1")]);
    state.failLoad = "No password store on this computer";
    const saved = new SavedPasswords(store, ids);
    expect(saved.problem()).toBeNull();
    expect(await saved.open(file("p1").attempt)).toBeNull();
    expect(await saved.open(file("p1").attempt)).toBeNull();
    expect(state.loads).toBe(1);
    expect(saved.problem()).toBe("No password store on this computer");
    expect(await saved.remember("p9", "x.pdf")).toBe(false);
    await expect(saved.add("L", "p9")).rejects.toThrow("No password store on this computer");
    expect(state.saves).toBe(0);
    // once it can be read again
    state.failLoad = null;
    expect((await saved.reload()).map((e) => e.id)).toEqual(["a"]);
    expect(saved.problem()).toBeNull();
    expect(await saved.open(file("p1").attempt)).toMatchObject({ password: "p1" });
  });

  it("a store that cannot be written leaves the list as it was; the prompt's save says no, Settings is told why", async () => {
    const { store, state } = fakeStore([entry("a", "p1"), entry("b", "p2")]);
    const saved = new SavedPasswords(store, ids);
    state.failSave = "Read-only";
    expect(await saved.remember("p3", "x.pdf")).toBe(false);
    await expect(saved.remove("a")).rejects.toThrow("Read-only");
    expect((await saved.list()).map((e) => e.id)).toEqual(["a", "b"]);
    // the order is a convenience: the file still opens when it cannot be written
    expect(await saved.open(file("p2").attempt)).toMatchObject({ password: "p2" });
    expect(saved.problem()).toBeNull();
  });
});

describe("where they are kept, on a system that may have no store of its own", () => {
  type Kind = "system" | "app" | "nowhere";
  /** Two places, as the Rust side has them, and which one it uses. */
  function twoPlaces(kind: Kind) {
    const state = { kind, system: [] as SavedPassword[], app: [] as SavedPassword[], unopened: false, loads: 0 };
    const store: PasswordStore = {
      get place() {
        return { kind: state.kind, computer: "this computer", store: "a test store" };
      },
      get unopened() {
        return state.unopened;
      },
      async load() {
        state.loads += 1;
        if (state.unopened) throw new Error("cannot be opened");
        return state.kind === "nowhere" ? [] : [...state[state.kind]];
      },
      async save(list) {
        if (state.kind === "nowhere") throw new Error("nowhere to save");
        state[state.kind] = [...list];
      },
      async forgetUnopened() {
        state.unopened = false;
        state.app = [];
      },
    };
    return { state, saved: new SavedPasswords(store, ids) };
  }

  it("follows App lock where the lock has to do with them, and leaves the system's store alone", async () => {
    const { state, saved } = twoPlaces("nowhere");
    expect(await saved.list()).toEqual([]);
    expect(saved.problem()).toBeNull();
    await expect(saved.add("L", "p1")).rejects.toThrow("nowhere to save");
    // App lock turned on
    state.kind = "app";
    await saved.appLockChanged();
    await saved.add("L", "p1");
    // and off again: what was in memory goes with the file
    state.kind = "nowhere";
    state.app = [];
    await saved.appLockChanged();
    expect(saved.known()).toEqual([]);

    const system = twoPlaces("system");
    system.state.system = [entry("a", "p1")];
    await system.saved.list();
    await system.saved.appLockChanged();
    expect(system.state.loads).toBe(1);
  });

  it("saved in another place than it was read from, it is read again, so a later change drops nothing that was there", async () => {
    const { state, saved } = twoPlaces("app");
    state.app = [entry("a", "p1")];
    await saved.list();
    const store = (saved as unknown as { store: PasswordStore }).store;
    const save = store.save.bind(store);
    // the store appears with this very change, and had one of its own
    store.save = async (list) => {
      state.kind = "system";
      await save([...list, entry("own", "p9")]);
    };
    await saved.add("L", "p2");
    store.save = save;
    expect(saved.known()?.map((e) => e.password)).toEqual(["p2", "p1", "p9"]);
    await saved.remove("a");
    expect(state.system.map((e) => e.password)).toEqual(["p2", "p9"]);
  });

  it("a file that cannot be opened is not written until the owner forgets what is in it", async () => {
    const { state, saved } = twoPlaces("app");
    state.app = [entry("a", "p1")];
    state.unopened = true;
    expect(await saved.list()).toEqual([]);
    expect([saved.problem(), saved.unopened]).toEqual(["cannot be opened", true]);
    expect(await saved.remember("p2", "x.pdf")).toBe(false);
    expect(state.app.map((e) => e.password)).toEqual(["p1"]);
    expect(await saved.forgetUnopened()).toEqual([]);
    expect([saved.problem(), saved.unopened]).toEqual([null, false]);
    expect(await saved.remember("p2", "x.pdf")).toBe(true);
  });
});

describe("a run's passwords with saved ones behind them", () => {
  const asking = (answers: (string | { password: string; save: boolean } | null)[]) => {
    const asked: string[] = [];
    return { asked, ask: async (filename: string) => (asked.push(filename), answers.shift() ?? null) };
  };

  it("a saved password opens the file without asking", async () => {
    const { store } = fakeStore([entry("a", "p1"), entry("b", "p2")]);
    const q = asking([]);
    const run = new RunPasswords(q.ask, new SavedPasswords(store, ids));
    expect(await run.open("x.pdf", file("p2").attempt)).toEqual({ value: "opened with p2", password: "p2" });
    expect(q.asked).toEqual([]);
  });

  it("asks only when none opens it, and saves the answer when the owner says so", async () => {
    const { store, state } = fakeStore([entry("a", "p1")]);
    const q = asking([{ password: "wrong", save: true }, { password: "p7", save: true }]);
    const run = new RunPasswords(q.ask, new SavedPasswords(store, ids));
    expect(await run.open("card-2026-03.pdf", file("p7").attempt)).toMatchObject({ password: "p7" });
    expect(q.asked).toEqual(["card-2026-03.pdf", "card-2026-03.pdf"]);
    // the wrong one was not saved; the right one is, under the file it opened
    expect(state.held.map((e) => [e.label, e.password])).toEqual([
      ["Opens card-2026-03.pdf", "p7"],
      ["Label a", "p1"],
    ]);
    // the next run, and the next start of the app, ask nothing
    const later = asking([]);
    expect(await new RunPasswords(later.ask, new SavedPasswords(store, ids)).open("card-2026-04.pdf", file("p7").attempt)).toMatchObject({ password: "p7" });
    expect(later.asked).toEqual([]);
  });

  it("a password the owner chose not to save serves the run and is gone after it", async () => {
    const { store, state } = fakeStore();
    const q = asking([{ password: "p7", save: false }]);
    const run = new RunPasswords(q.ask, new SavedPasswords(store, ids));
    await run.open("a.pdf", file("p7").attempt);
    const second = file("p7");
    await run.open("b.pdf", second.attempt);
    expect(q.asked).toEqual(["a.pdf"]);
    expect(second.tried).toEqual([undefined, "p7"]);
    expect(state.held).toEqual([]);
    expect(state.saves).toBe(0);
    // a prompt that answers with the bare password (no choice offered) saves nothing either
    const bare = asking(["p8"]);
    await new RunPasswords(bare.ask, new SavedPasswords(store, ids)).open("c.pdf", file("p8").attempt);
    expect(state.held).toEqual([]);
    const again = asking([]);
    expect(await new RunPasswords(again.ask, new SavedPasswords(store, ids)).open("d.pdf", file("p7").attempt)).toBeNull();
    expect(again.asked).toEqual(["d.pdf"]);
  });

  it("with no password store the run asks as it always did", async () => {
    const { store, state } = fakeStore();
    state.failLoad = "No password store on this computer";
    const q = asking([{ password: "p7", save: true }]);
    const run = new RunPasswords(q.ask, new SavedPasswords(store, ids));
    expect(await run.open("a.pdf", file("p7").attempt)).toMatchObject({ password: "p7" });
    expect(await run.open("b.pdf", file("p7").attempt)).toMatchObject({ password: "p7" });
    expect(q.asked).toEqual(["a.pdf"]);
    expect(state.saves).toBe(0);
  });

  it("a folder of protected statements: a saved password reads them unasked; saved from the prompt, the next reading asks nothing", async () => {
    const { db } = await testDb();
    const read = async (p: string) => new Uint8Array(readFileSync(p));
    const entries = [{ path: join(FIXTURES, ENCRYPTED), relPath: ENCRYPTED }];

    const { store, state } = fakeStore();
    const first = asking([{ password: FIXTURE_PASSWORD, save: true }]);
    const plan = await planFolder(db, entries, { read, passwords: new RunPasswords(first.ask, new SavedPasswords(store, ids)) });
    expect(first.asked).toEqual(["hdfc_savings_like_encrypted.pdf"]);
    expect(plan.lines[0]!.detail).not.toMatch(/none was given/);
    expect(state.held.map((e) => e.label)).toEqual(["Opens hdfc_savings_like_encrypted.pdf"]);

    const second = asking([]);
    const again = await planFolder(db, entries, { read, passwords: new RunPasswords(second.ask, new SavedPasswords(store, ids)) });
    expect(second.asked).toEqual([]);
    expect(again.lines[0]!.detail).not.toMatch(/none was given/);
    expect(again.lines[0]!.file.problem).toBeNull();
  }, 30_000);
});

describe("a store that keeps the person waiting", () => {
  beforeEach(() => void vi.useFakeTimers());
  afterEach(() => void vi.useRealTimers());
  const settle = () => vi.advanceTimersByTimeAsync(0);

  /** A store whose calls end only when told to. */
  function slowStore(held: SavedPassword[], mayWait = true) {
    const state = { held, saves: 0, answer: [] as (() => void)[] };
    const wait = () => new Promise<void>((done) => void state.answer.push(done));
    const store: PasswordStore = {
      place: { kind: "system", computer: "this computer", store: "a test store" },
      mayWait,
      load: async () => (await wait(), [...state.held]),
      save: async (list) => {
        state.saves += 1;
        await wait();
        state.held = [...list];
      },
    };
    const answer = async () => {
      state.answer.shift()!();
      await settle();
    };
    return { store, state, answer };
  }

  it("offers after a moment to go on without it, and the statement is then asked for", async () => {
    const { store, answer } = slowStore([entry("a", "p1")]);
    const saved = new SavedPasswords(store);
    const told = vi.fn();
    const stop = saved.onWaiting(told);
    const opened = saved.open(file("p1").attempt);
    await vi.advanceTimersByTimeAsync(2900);
    expect([saved.waiting(), told.mock.calls.length]).toEqual([false, 0]);
    await vi.advanceTimersByTimeAsync(200);
    expect([saved.waiting(), told.mock.calls.length]).toEqual([true, 1]);
    saved.goOnWithout();
    expect(await opened).toBeNull();
    expect([saved.waiting(), told.mock.calls.length]).toEqual([false, 2]);
    expect(saved.problem()).toContain("go on without it");
    // the next statement does not wait again
    expect(await saved.open(file("p1").attempt)).toBeNull();
    // answered at last, and asked for again
    await answer();
    const again = saved.reload();
    await settle();
    await answer();
    expect((await again).map((e) => e.password)).toEqual(["p1"]);
    expect(saved.problem()).toBeNull();
    stop();
  });

  it("one that answers in time, or in the end, offers nothing any more", async () => {
    const { store, answer } = slowStore([entry("a", "p1")]);
    const saved = new SavedPasswords(store);
    const quick = saved.list();
    await answer();
    expect(await quick).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(saved.waiting()).toBe(false);
    const late = saved.reload();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(saved.waiting()).toBe(true);
    await answer();
    expect(await late).toHaveLength(1);
    expect(saved.waiting()).toBe(false);
  });

  it("a save given up: what was read still opens statements, and the list is read again before it is changed", async () => {
    const { store, state, answer } = slowStore([entry("a", "p1")]);
    const saved = new SavedPasswords(store, () => "new");
    const first = saved.list();
    await answer();
    await first;
    const add = saved.add("New", "p2").catch((e: Error) => e.message);
    await vi.advanceTimersByTimeAsync(3100);
    saved.goOnWithout();
    expect(await add).toContain("go on without it");
    expect((await saved.open(file("p1").attempt))?.password).toBe("p1");
    await expect(saved.add("Other", "p3")).rejects.toThrow("go on without it");
    expect(state.saves).toBe(1);
    // the save lands after all, and nothing of it is lost
    await answer();
    const again = saved.reload();
    await settle();
    await answer();
    expect((await again).map((e) => e.password).sort()).toEqual(["p1", "p2"]);
  });

  it("the Keychain and Credential Manager are waited for as they always were", async () => {
    const { store, answer } = slowStore([entry("a", "p1")], false);
    const saved = new SavedPasswords(store);
    const list = saved.list();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(saved.waiting()).toBe(false);
    await answer();
    expect(await list).toHaveLength(1);
  });
});
