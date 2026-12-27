// What read an imported file, as the pages name it: the reader's own label, never its id. Kept out of labels.ts so the plain
// label maps do not pull every statement reader in with them.
import { parserById } from "@/core/importers";
import { TAX_DOC_READERS } from "@/core/taxdocs/registry";
import { t } from "@/strings";

export function readerLabel(source: string): string {
  const parser = parserById(source);
  if (parser) return parser.label;
  const taxReader = TAX_DOC_READERS.find((r) => r.id === source);
  if (taxReader) return taxReader.label;
  if (source === "generic") return t("app.reader.ownLayout");
  return source.replace(/[_-]+/g, " ").replace(/^\w/, (c) => c.toUpperCase());
}
