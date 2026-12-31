// Which of the kinds issuers' rules single out a purchase is. An issuer decides by the merchant's category code, which a card
// statement seldom prints; the app decides by what Spending filed the purchase under and the words of who was paid. So a
// class is the app's reading, and a page that uses one lists the purchases it put there.
//
//   insurance: whatever Spending files under Insurance
//   fuel:      of Spending's "Fuel, cabs and commute", a payee that sells fuel
//   utilities: of Spending's "Bills and recharges", electricity, water and gas
//   telecom:   the rest of "Bills and recharges": phone, internet and television
//
// The owner filing a payee elsewhere on the Spending page moves its purchases here too.

import type { SpendCategory } from "@/core/spending";
import type { EarnClass } from "./types";

const FUEL = /\bPETROL|\bDIESEL\b|\bFUEL|\bFILLING ?STATION|\bSERVICE ?STATION|\bGAS ?STATION|\bCNG\b|INDIAN ?OIL|\bIOCL\b|\bBPCL\b|\bHPCL\b|\bSHELL\b|\bNAYARA\b/;
const UTILITY = /ELECTRIC|\bPOWER\b|\bWATER\b|\bGAS\b|\bDISCOM|\bUTILIT/;

/** `text` is who was paid, as Spending names them, and what the statement prints of the purchase. */
export function earnClassOf(category: SpendCategory, text: string): EarnClass | null {
  const s = text.toUpperCase().replace(/\s+/g, " ");
  if (category === "insurance") return "insurance";
  if (category === "transport") return FUEL.test(s) ? "fuel" : null;
  if (category === "bills") return UTILITY.test(s) ? "utilities" : "telecom";
  return null;
}
