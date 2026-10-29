// Import batches the app writes itself rather than reads from a statement file. Their sha256 names no file: a decision
// does not wait for them, and they do not count as an institution's statement.

/** Holdings rebuilt from a broker's reports. */
export const RECONSTRUCTION_SOURCE = "holdings_reconstruction";

export const DERIVED_BATCH_SOURCES: ReadonlySet<string> = new Set([RECONSTRUCTION_SOURCE]);
