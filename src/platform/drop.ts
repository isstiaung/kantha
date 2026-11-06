import { getCurrentWebview } from "@tauri-apps/api/webview";
import { isTauri } from "./env";

/**
 * Files and folders dropped on the window: `onDrop` gets their absolute paths; `onHover` says whether something is being dragged
 * over. Resolves to the function that stops listening. Nothing happens in the browser preview.
 */
export async function onFilesDropped(onDrop: (paths: string[]) => void, onHover?: (over: boolean) => void): Promise<() => void> {
  if (!isTauri()) return () => undefined;
  return getCurrentWebview().onDragDropEvent((event) => {
    const p = event.payload;
    if (p.type === "enter" || p.type === "over") onHover?.(true);
    else if (p.type === "leave") onHover?.(false);
    else if (p.type === "drop") {
      onHover?.(false);
      if (p.paths.length > 0) onDrop(p.paths);
    }
  });
}
