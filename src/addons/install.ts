// Puts an add-on into the app and takes it out again (tests put in a small one of their own). The app's lists stay where they
// are read and are `readonly` to everyone else; here is the one place that changes them, and it notes how each was.

import { forgetCatalogueAccounts } from "@/core/settle/catalogue";
import { addWords } from "@/strings";
import { ADD_ON_INTERFACE, type AddOn, type Fill } from "./types";

const installed = new Set<AddOn>();
/** Whether this copy of the app has an add-on that the published download does not. */
export const hasAddOns = (): boolean => [...installed].some((a) => !a.shipped);

/** Installs an add-on; what comes back takes it out again. */
export function installAddOn(addOn: AddOn): () => void {
  if (addOn.interface !== ADD_ON_INTERFACE) {
    throw new Error(`The add-on "${addOn.name}" is written for version ${addOn.interface} of the add-on interface, and this app has version ${ADD_ON_INTERFACE}.`);
  }
  const undo: (() => void)[] = [];
  const takeOut = () => {
    for (const back of undo.reverse()) back();
    undo.length = 0;
    installed.delete(addOn);
    forgetCatalogueAccounts();
  };
  try {
    addOn.install(filler(undo));
  } catch (e) {
    takeOut();
    throw e;
  }
  installed.add(addOn);
  forgetCatalogueAccounts();
  return takeOut;
}

function filler(undo: (() => void)[]): Fill {
  return {
    list<T>(list: readonly T[], items: readonly T[], before?: (item: T) => boolean) {
      const live = list as T[];
      const was = [...live];
      const at = before ? live.findIndex(before) : -1;
      live.splice(at < 0 ? live.length : at, 0, ...items);
      undo.push(() => live.splice(0, live.length, ...was));
    },
    set<T>(set: ReadonlySet<T>, items: readonly T[]) {
      const live = set as Set<T>;
      const added = items.filter((x) => !live.has(x));
      for (const x of added) live.add(x);
      undo.push(() => added.forEach((x) => live.delete(x)));
    },
    map<K, V>(map: ReadonlyMap<K, V>, entries: readonly (readonly [K, V])[]) {
      const live = map as Map<K, V>;
      const was = [...live];
      for (const [k, v] of entries) live.set(k, v);
      undo.push(() => {
        live.clear();
        for (const [k, v] of was) live.set(k, v);
      });
    },
    record<K extends string, V>(record: Readonly<Partial<Record<K, V>>>, entries: Readonly<Partial<Record<K, V>>>, before?: K) {
      const live = record as Partial<Record<K, V>>;
      const added = Object.entries(entries) as [K, V][];
      const replaced = added.filter(([k]) => Object.hasOwn(live, k)).map(([k]): [K, V] => [k, live[k]!]);
      // a record is read in the order it was written: what comes after the new entries is written again
      const keys = Object.keys(live) as K[];
      const at = before === undefined ? -1 : keys.indexOf(before);
      const after = (at < 0 ? [] : keys.slice(at)).map((k): [K, V] => [k, live[k]!]);
      for (const [k] of after) delete live[k];
      for (const [k, v] of [...added, ...after.filter(([k]) => !Object.hasOwn(entries, k))]) live[k] = v;
      undo.push(() => {
        for (const [k] of added) delete live[k];
        for (const [k, v] of replaced) live[k] = v;
      });
    },
    words(words) {
      undo.push(addWords(words));
    },
  };
}
