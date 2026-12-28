// What a <dialog> does with a `close` or `cancel` event it is told of. React hands both to every dialog the one that closed sits in,
// so a question asked inside a form ("Remove this price?") must not close the form with it.

export interface DialogCloseEvent {
  /** The event is this dialog's own, not that of a dialog inside it. */
  own: boolean;
  /** Closes the app itself asked for whose event is still to come. */
  pendingCloses: number;
  busy: boolean;
  open: boolean;
}

/** `ignore`: another dialog's. `swallow`: the app closed it, nothing to tell. `reopen`: its work is still under way. `close`: the
 * user closed it. */
export function onDialogClosed({ own, pendingCloses, busy, open }: DialogCloseEvent): "ignore" | "swallow" | "reopen" | "close" {
  if (!own) return "ignore";
  if (pendingCloses > 0) return "swallow";
  // closed in spite of `busy` (a WebView lets a second Esc through): it comes back
  if (busy && open) return "reopen";
  return "close";
}
