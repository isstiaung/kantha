/**
 * How the app's name begins the files it saves for the user (a backup, an unlocked copy, a CSV export). The name shown on
 * screen is in src/strings (app.name) and in src-tauri/tauri.conf.json.
 *
 * If the name on screen ever changes, what the app finds things by must not: the identifier (the data folder, the
 * keychain), the words the lock's key is wrapped with, and the `kind` inside setup and snapshot files.
 */
export const APP_FILE_NAME = "kantha";
