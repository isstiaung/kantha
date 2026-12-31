// The parts of the Transfers page another page can land on (`focusOn`, src/app/focusRow.ts), by name.
export const TRANSFER_SECTIONS = {
  /** Linked transfers the app would not link today. */
  doubtful: "part:doubtful",
  /** Transfers whose other side no statement shows. */
  otherSides: "part:otherSides",
} as const;

/**
 * The transaction another page asked for when none of the page's lists has it (a transfer whose other side no account of
 * the owner's shows): the page then says so, and leads to the transaction itself. Null when a part of the page was asked
 * for, when nothing was, or when the row is listed.
 */
export function askedAndNotListed(asked: string | null, listed: Iterable<string>): string | null {
  if (asked === null || (Object.values(TRANSFER_SECTIONS) as string[]).includes(asked)) return null;
  for (const id of listed) if (id === asked) return null;
  return asked;
}
