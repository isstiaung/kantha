// The words a fund house goes by in bank narrations, from a scheme's name. No imports: reconcile, the fund events and the
// settlement rules all read it.

/** A house's usual abbreviations, by the first word of its schemes' names. */
const FUND_HOUSE_ALIASES: Record<string, string[]> = {
  FRANKLIN: ["FTMF", "TEMPLETON"],
  NIPPON: ["NIMF"],
  ADITYA: ["ABSLMF", "BIRLA"],
  ICICI: ["IPRU", "ICICIPRU"],
  KOTAK: ["KMAMC", "KOTAKMF"],
  AXIS: ["AXISMF"],
  HDFC: ["HDFCMF"],
  SBI: ["SBIMF"],
  UTI: ["UTIMF"],
  MIRAE: ["MIRAEMF"],
  DSP: ["DSPMF"],
  TATA: ["TATAMF"],
};

/** Words a fund house's bank credits carry, from the scheme's name: its first word and the house's usual abbreviations. */
export function fundHouseWords(name: string): string[] {
  const first = name.trim().split(/\s+/)[0]?.toUpperCase().replace(/[^A-Z]/g, "") ?? "";
  return first.length >= 3 ? [first, ...(FUND_HOUSE_ALIASES[first] ?? [])] : [];
}

/**
 * Houses a first word does not name: the scheme's name starts with a word that is no house's own ("Bank of India …"), or with
 * letters and signs a narration prints otherwise ("L&T", "360 ONE", "JM"). By the name's opening, upper-cased.
 */
const HOUSE_PHRASES: [RegExp, string[]][] = [
  [/^BANK OF INDIA\b/, ["BANK OF INDIA", "BOI MF", "BOIMF"]],
  [/^BANK OF BARODA\b|^BARODA\b/, ["BARODA"]],
  [/^L\s*&\s*T\b/, ["L&T", "LNT", "L AND T"]],
  [/^JM\b/, ["JM FINANCIAL", "JM MF", "JMMF"]],
  [/^360\s*ONE\b/, ["360 ONE", "360ONE", "IIFL"]],
  [/^ADITYA BIRLA\b/, ["ADITYA", "BIRLA", "ABSL", "ABSLMF", "BSLMF"]],
  [/^PARAG PARIKH\b/, ["PARAG", "PPFAS"]],
  [/^MOTILAL OSWAL\b/, ["MOTILAL", "MOSL", "MOAMC"]],
];

/** The names a fund house went by before, by the first word of its schemes' names today: a debit of that time says the old name. */
const FORMER_NAMES: Record<string, string[]> = {
  NIPPON: ["RELIANCE"],
  EDELWEISS: ["JP MORGAN", "JPMORGAN"],
  HSBC: ["L&T", "LNT"],
  BANDHAN: ["IDFC MF", "IDFC MUTUAL"],
  INVESCO: ["RELIGARE"],
  BARODA: ["BNP PARIBAS"],
  GROWW: ["INDIABULLS"],
  KOTAK: ["PINEBRIDGE"],
  NAVI: ["ESSEL"],
};

const KNOWN_FIRST_WORDS: ReadonlySet<string> = new Set([...Object.keys(FUND_HOUSE_ALIASES), ...Object.keys(FORMER_NAMES)]);

/**
 * Every way a bank row of any year may name the house of this scheme: the words of `fundHouseWords`, the phrases of a house
 * a first word does not name, and the names the house went by before. For a payment that says it is a fund's.
 */
export function fundHouseNames(name: string): string[] {
  let upper = name.trim().toUpperCase().replace(/\s+/g, " ");
  // a depository lists a scheme under its code: "ABCD - NIPPON INDIA …". A code is no house's name; a house's own first word is
  const coded = upper.match(/^([A-Z0-9]{2,10}) - (.+)$/);
  if (coded && !KNOWN_FIRST_WORDS.has(coded[1]!)) upper = coded[2]!;
  const phrases = HOUSE_PHRASES.find(([re]) => re.test(upper))?.[1];
  const words = phrases ?? fundHouseWords(upper).filter((w) => w !== "BANK");
  const first = words[0] ?? "";
  return [...new Set([...words, ...(FORMER_NAMES[first] ?? [])])];
}

/** A bank's branch code (IFSC: four letters, a zero, six more): "HDFC0000060" is a branch of a bank, not the word HDFC. */
const BRANCH_CODE_RE = /(?<![A-Z0-9])[A-Z]{4}0[A-Z0-9]{6}(?![A-Z0-9])/g;

/**
 * Whether a narration says one of these names, as a word or words of its own, or run together with "MF" or "MUTUAL"
 * ("AXISMUTUALFUND"). A branch code that starts with a bank's name is not that name: most fund houses pay from a collection
 * account at some bank, whose code the narration prints whoever the house is.
 */
export function narrationNamesHouse(narration: string | null | undefined, names: readonly string[]): boolean {
  const n = (narration ?? "").toUpperCase().replace(BRANCH_CODE_RE, " ");
  return names.some((w) => {
    const name = w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/ /g, "\\s*");
    return new RegExp(`(?<![A-Z])${name}(?:(?![A-Z])|(?=MF(?![A-Z])|MUTUAL))`).test(n);
  });
}
