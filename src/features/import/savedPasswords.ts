// The saved statement passwords of this app: one list for every import flow and for Settings, read from the
// system's password store the first time a protected file or the Settings page needs it.
import { SavedPasswords } from "@/core/importers/savedPasswords";
import { passwordStore } from "@/platform/passwords";

export const savedPasswords = new SavedPasswords(passwordStore);
