// Browser-preview saved passwords: memory only, gone when the page closes. Never localStorage or any other browser storage.
import type { PasswordStore, SavedPassword } from "@/core/importers/savedPasswords";

let held: SavedPassword[] = [];

export const browserPasswordStore: PasswordStore = {
  place: null,
  async load() {
    return held.map((e) => ({ ...e }));
  },
  async save(list) {
    held = list.map((e) => ({ ...e }));
  },
};
