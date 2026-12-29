// The packing of a backup, on a thread of its own: the page goes on being drawn (zip.ts).
import { pack, unpack } from "./packing";
import type { Answer, Asked } from "./zip";

const page = self as unknown as { postMessage: (answer: Answer, give?: Transferable[]) => void; onmessage: ((e: MessageEvent<Asked>) => void) | null };

page.onmessage = ({ data }) => {
  try {
    if (data.files) {
      let said = 0;
      const zip = pack(data.files, (part) => {
        // a hundred steps are enough for a bar
        if (part < 1 && part - said < 0.01) return;
        said = part;
        page.postMessage({ part });
      });
      page.postMessage({ zip }, [zip.buffer]);
    } else {
      const files = unpack(data.zip);
      page.postMessage({ files }, buffersOf(Object.values(files)));
    }
  } catch (e) {
    page.postMessage({ error: e instanceof Error ? e.message : String(e) });
  }
};
const buffersOf = (all: readonly Uint8Array[]): Transferable[] => [...new Set(all.map((b) => b.buffer as ArrayBuffer))];

page.postMessage({ ready: true });
