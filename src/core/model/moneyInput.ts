// A money figure as a person types it into a form, read one way everywhere: a rupee sign
// or "Rs." in front is allowed, as are thousands commas in either grouping and spaces. Words ("4 lakh") are never guessed at.

import { D, type Dec } from "./decimal";

const CURRENCY = /^(?:₹|rs\.?)\s*/i;
const NUMBER = /^(?:\d+\.?\d*|\.\d+)$/;

/**
 * "₹5,678.91", "Rs. 1,00,000", "rs 70", " 70 ", "-₹500", "₹-500" → the number; null when empty or not a number yet ("", ".",
 * "-", "4 lakh", "₹"). The sign is kept: whether a negative figure is allowed is the form's own rule.
 */
export function parseMoneyInput(typed: string): Dec | null {
  let t = typed.trim();
  let negative = false;
  if (t.startsWith("-") || t.startsWith("−")) {
    negative = true;
    t = t.slice(1).trimStart();
  }
  t = t.replace(CURRENCY, "");
  // spaces of any width and thousands commas are only grouping
  t = t.replace(/[,\s\u00a0\u2009\u202f]/g, "");
  if (t.startsWith("-") || t.startsWith("−")) {
    if (negative) return null;
    negative = true;
    t = t.slice(1);
  }
  if (!NUMBER.test(t)) return null;
  try {
    const d = D(t);
    if (!d.isFinite()) return null;
    return negative ? d.neg() : d;
  } catch {
    return null;
  }
}

/**
 * The figure as plain digits for a field the core reads as text (deposit terms, a statement balance): the number when it
 * reads, else the text as typed (trimmed), so the core's own check still names what is wrong with it.
 */
export function moneyText(typed: string): string {
  return parseMoneyInput(typed)?.toFixed() ?? typed.trim();
}
