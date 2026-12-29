// What an add-on is: something added to the app without changing a line of it, such as a reader for one more bank, or a kind
// of holding with its prices and its guide. One lives in a folder of its own here, `src/addons/<name>/index.ts`, exports
// ADD_ON, and is built in with the app, however many there are (docs/ADD-ONS.md). `property` ships with the app and is one to read first.

import type { Catalog } from "@/strings";

/**
 * The number of the interface add-ons are written to: what is in this file, and the lists an add-on fills. Raise it whenever a
 * change to one of them would break an add-on written to the number before.
 */
export const ADD_ON_INTERFACE = 1;

/** Puts what an add-on brings into the lists the app reads, each in place, so whoever holds the list sees it too. */
export interface Fill {
  /** Items for a list, before the first item `before` says yes to; at the end when none is, or when it is left out. */
  list<T>(list: readonly T[], items: readonly NoInfer<T>[], before?: (item: NoInfer<T>) => boolean): void;
  set<T>(set: ReadonlySet<T>, items: readonly NoInfer<T>[]): void;
  /** Entries for a map; one already there is replaced. */
  map<K, V>(map: ReadonlyMap<K, V>, entries: readonly NoInfer<readonly [K, V]>[]): void;
  /** Entries for a record, before its entry `before`; one already there is replaced where it stands. */
  record<K extends string, V>(record: Readonly<Partial<Record<K, V>>>, entries: Readonly<Partial<Record<NoInfer<K>, NoInfer<V>>>>, before?: NoInfer<K>): void;
  /** Texts laid over the English catalog: new ones, and other wording for one that is there. */
  words(words: Catalog): void;
}

export interface AddOn {
  name: string;
  /** The ADD_ON_INTERFACE it was written to. */
  interface: number;
  /** It ships with the app (shipped.ts), so every copy has it. One of your own leaves this out. */
  shipped?: true;
  install(fill: Fill): void;
}
