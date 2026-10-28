export type { CanonicalRow, Grid } from "./types";
export { parseFile, gridFromCells, detectHeaderRow, normaliseHeaders, type ParseFileOptions } from "./generic/parseFile";
export { loadGrid, isPdf, type LoadGridOptions, type LoadedGrid } from "./loadGrid";
export { extractPdfPages, PdfPasswordError, type PdfPage, type PdfTextItem, type PdfPasswordReason, type ExtractPdfOptions } from "./pdf/extract";
export { pdfPagesToCells, pdfPagesToRowsDebug, type PdfTableOptions, type PdfTableResult } from "./pdf/table";
export { parseDate, parseAmount, parseAmountDetailed, inferDateFormat, DATE_FORMATS, type DateFormat, type ParsedAmount, type AmountMarker } from "./generic/parse";
export {
  applyMapping,
  suggestMapping,
  defaultTypeFor,
  type AmountMapping,
  type ColumnMapping,
  type TypeRule,
  type MappingError,
  type ApplyResult,
} from "./generic/mapping";
export { hashRow, hashRows, partitionByHash, sha256Hex, type HashedRow } from "./hash";
export { openingRow, openingPlugsFrom, rederiveOpeningPlugs, type ImpliedOpening, type OpeningPlug, type PlugChange } from "./opening";
export { toNewTransactions, checkpointFromRows, openingBalanceFromRows, balanceContinuity, type BalanceContinuity, type BalanceBreak, type ToTransactionsCtx, type InstrumentRef } from "./toTransactions";
export { PARSERS, parserById, detectAll, detectParser, type BespokeParser, type ParseInput, type ParseOptions, type ParseResult, type ParsedCheckpoint, type Detection } from "./bespoke/registry";
export { resolveInstrument, resolveInstruments, instrumentIdLookup, defaultsForParser, aliasSourceFor, kindFromIsin, type ResolveDefaults, type ResolveHint, type ResolveOptions } from "./resolve";
export type { InstrumentSeen } from "./bespoke/types";
export { FIXED_INCOME_PARSERS } from "./fixedincome";
export { RETIREMENT_PARSERS, PPF_TYPE_RULES, ppfMapping } from "./retirement";
export { commitImport, deleteImport, sha256HexBytes, type CommitImportResult, type DeleteImportResult } from "./commit";
