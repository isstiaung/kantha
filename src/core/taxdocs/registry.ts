// Every tax-document reader, and which one a file belongs to. Its own module, so a reader imports the types without the list.
import type { ParseInput } from "@/core/importers/bespoke/types";
import { PdfPasswordError } from "@/core/importers/pdf/extract";
import { aisPdf } from "./ais";
import { intimationPdf } from "./intimation";
import { itrJson, itrXml } from "./itr";
import { tisPdf } from "./tis";
import type { TaxDocReader } from "./types";

/** Below this, a reader's claim is ignored, as for a statement's reader. */
export const TAX_DOC_MIN_CONFIDENCE = 0.5;

/** One line per reader: each reader's author adds its own line and touches no other. */
export const TAX_DOC_READERS: readonly TaxDocReader[] = [
  // readers:start
  aisPdf,
  tisPdf,
  intimationPdf,
  itrJson,
  itrXml,
  // readers:end
];

/** The reader that claims a file, or null. A reader that fails on a file it does not know says nothing. */
export async function taxDocReaderFor(input: ParseInput, readers: readonly TaxDocReader[] = TAX_DOC_READERS): Promise<TaxDocReader | null> {
  let best: { reader: TaxDocReader; confidence: number } | null = null;
  for (const reader of readers) {
    let confidence = 0;
    try {
      confidence = await reader.detect(input);
    } catch (e) {
      // a locked PDF is the caller's to open (it asks for the password and calls again); any other failure is a file this reader does not know
      if (e instanceof PdfPasswordError) throw e;
    }
    if (confidence >= TAX_DOC_MIN_CONFIDENCE && (best === null || confidence > best.confidence)) best = { reader, confidence };
  }
  return best?.reader ?? null;
}
