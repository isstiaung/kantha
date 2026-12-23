// What read an imported file, as the pages name it: the reader's own label, never its id. Kept out of labels.ts so the plain
// label maps do not pull every statement reader in with them.
import { parserById } from "@/core/importers";
import { t } from "@/strings";

export function readerLabel(source: string): string {
  const parser = parserById(source);
  if (parser) return parser.label;
  if (source === "generic") return t("app.reader.ownLayout");
  return source.replace(/[_-]+/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}
