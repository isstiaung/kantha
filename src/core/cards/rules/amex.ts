// American Express (India): the personal cards of its Membership Rewards terms, section III "Points earned in the program"
// and the table under it. The corporate cards of the same table are left out: their rule turns on wholesale purchases,
// which nothing a statement prints tells apart.

import type { CardRule, EarnRule } from "./types";

const source = {
  title: "Membership Rewards Terms and Conditions (other American Express Cards)",
  url: "https://www.americanexpress.com/content/dam/amex/in/benefits/Membership_Rewards_Terms_Others.pdf",
  checked: "2026-12-31",
} as const;
const issuer = "American Express";
const programme = "Membership Rewards";

/** "All other Personal Cards": a point for every Rs. 50, none on fuel, insurance and utility services. */
const others: readonly EarnRule[] = [{ base: { points: 1, per: 50 }, classes: { fuel: null, insurance: null, utilities: null } }];

export const AMEX_RULES: readonly CardRule[] = [
  {
    issuer,
    programme,
    source,
    names: ["Platinum Card"],
    rules: [{ base: { points: 1, per: 40 }, classes: { fuel: { points: 5, per: 100, capAMonth: 5000 }, insurance: null, utilities: null }, overseasTimes: 3 }],
  },
  {
    issuer,
    programme,
    source,
    names: ["Gold Card"],
    // fuel stopped earning on 12 June 2025
    rules: [
      { to: "2025-06-11", base: { points: 1, per: 50 }, classes: { fuel: { points: 1, per: 50, capAMonth: 5000 }, insurance: null, utilities: { points: 1, per: 50, capAMonth: 10000 } } },
      { from: "2025-06-12", base: { points: 1, per: 50 }, classes: { fuel: null, insurance: null, utilities: { points: 1, per: 50, capAMonth: 10000 } } },
    ],
  },
  { issuer, programme, source, names: ["Platinum Reserve Credit Card"], rules: others },
  { issuer, programme, source, names: ["Platinum Travel Credit Card"], rules: others },
  { issuer, programme, source, names: ["Membership Rewards Credit Card", "Membership Reward Credit Card"], rules: others },
  { issuer, programme, source, names: ["SmartEarn Credit Card", "Smart Earn Credit Card"], rules: others },
];
