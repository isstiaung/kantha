// Browser-preview file access: <input type=file> for picking, an in-memory store for "paths".
const store = new Map<string, Uint8Array>();
const PREFIX = "browser://";

export async function browserPickFiles(opts: { multiple?: boolean; extensions?: string[] }): Promise<string[]> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.multiple = opts.multiple !== false;
    if (opts.extensions?.length) input.accept = opts.extensions.map((e) => `.${e.replace(/^\./, "")}`).join(",");
    input.style.display = "none";
    input.dataset.testid = "browser-file-input";
    input.onchange = async () => {
      const files = Array.from(input.files ?? []);
      const paths: string[] = [];
      for (const f of files) {
        const path = `${PREFIX}picked/${f.name}`;
        store.set(path, new Uint8Array(await f.arrayBuffer()));
        paths.push(path);
      }
      input.remove();
      resolve(paths);
    };
    input.oncancel = () => {
      input.remove();
      resolve([]);
    };
    document.body.appendChild(input);
    input.click();
  });
}

export async function browserReadBytes(path: string): Promise<Uint8Array> {
  const b = store.get(path);
  if (!b) throw new Error(`No such file in browser preview: ${path}`);
  return b;
}

export async function browserWriteBytes(path: string, bytes: Uint8Array): Promise<void> {
  store.set(path, bytes);
}

/** Hands the visitor a file the app made, as the browser's own download. */
export function browserDownload(name: string, bytes: Uint8Array): void {
  const a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([bytes as Uint8Array<ArrayBuffer>]));
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
}

export function browserDir(name: string): string {
  return `${PREFIX}${name}`;
}
