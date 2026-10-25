/** True when running inside the Tauri shell; false in a plain browser (dev preview / UI tests). */
export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}
