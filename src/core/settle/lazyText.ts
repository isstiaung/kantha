// Texts of data that is built once, when a module loads. The language is set after the modules load, so nothing built
// then may hold a text: it holds a way to ask for one, and the catalog is read each time the text is. No DB, no DOM.

import { t, type StringKey } from "@/strings";

/** Gives `target` a property that is worked out each time it is read. It is listed and compared like any other property. */
export function lazily<T extends object, K extends keyof T>(target: T, key: K, read: () => T[K]): T {
  Object.defineProperty(target, key, { enumerable: true, configurable: true, get: read });
  return target;
}

/** A map of labels, each read from the catalog by its key when it is asked for. */
export function labelsOf<K extends string>(keys: Readonly<Record<K, StringKey>>): Record<K, string> {
  const out = {} as Record<K, string>;
  for (const k of Object.keys(keys) as K[]) lazily(out, k, () => t(keys[k]));
  return out;
}

/** Two objects as one, the second's properties over the first's, keeping every property that is read lazily as it is. */
export function over<T extends object>(base: T, extra: Partial<T>): T {
  return Object.defineProperties({}, { ...Object.getOwnPropertyDescriptors(base), ...Object.getOwnPropertyDescriptors(extra) }) as T;
}
