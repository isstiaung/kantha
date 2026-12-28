// Your own notes in the document guides. The catalogue has general wording for every guide. Anyone running the app can keep a
// file beside it, catalogue.private.ts (git-ignored), that exports PRIVATE_GUIDE_TEXT: its text for a guide stands in for the
// general text, field by field. The app works the same without the file.

import type { DocumentGuide } from "./types";
import { over } from "./lazyText";

/** Your own text for a guide: any field given replaces the general one (notes as a whole list). */
export type PrivateGuideText = Partial<Pick<DocumentGuide, "title" | "steps" | "range" | "saveAs" | "notes">>;

export type PrivateGuideTexts = Readonly<Record<string, PrivateGuideText>>;

/** The general guides with your own text laid over them, by guide id. A text for an id no guide has is ignored. */
export function withPrivateText(guides: readonly DocumentGuide[], extra: PrivateGuideTexts): DocumentGuide[] {
  return guides.map((g) => {
    const own = Object.hasOwn(extra, g.id) ? extra[g.id] : undefined;
    // a guide's general texts are read from the catalog when asked for: laid over without reading them now
    return own ? over<DocumentGuide>(g, own) : g;
  });
}

/** Your own text, when catalogue.private.ts is there; none otherwise (the glob then matches nothing). */
export function loadPrivateGuideText(): PrivateGuideTexts {
  const found = import.meta.glob<{ PRIVATE_GUIDE_TEXT?: PrivateGuideTexts }>("./catalogue.private.ts", { eager: true });
  return Object.values(found)[0]?.PRIVATE_GUIDE_TEXT ?? {};
}
