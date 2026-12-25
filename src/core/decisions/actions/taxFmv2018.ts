// Tax: the owner's own 31 Jan 2018 value of an instrument, kept under the instrument's tax key (its ISIN, else its
// symbol, else its name as the statement prints it) so that it holds after a full re-import.

import { D } from "@/core/model/decimal";
import { priceText } from "@/core/model/labels";
import { setOwnerFmv2018 } from "@/core/tax/fmv2018";
import { t } from "@/strings";
import { defineAction, noAccounts } from "../registry";

/** `key`: the instrument's `taxKey`. `name`: the instrument as the page shows it, for the line under Settings only. `value`: per unit, INR; null takes the owner's value back. */
type OwnFmv2018 = { key: string; name: string; value: string | null };

/** The fair market value per unit on 31 Jan 2018 as the owner enters or corrects it: it wins over the value fetched from the public files. */
export const taxFmv2018 = defineAction({
  kind: "tax.fmv2018",
  accounts: noAccounts,
  retry: true,
  apply: (db, p: OwnFmv2018) => setOwnerFmv2018(db, p.key, p.value),
  describe: (p) => (p.value === null ? t("core.decisions.fmv2018Clear", { instrument: p.name }) : t("core.decisions.fmv2018Set", { instrument: p.name, price: priceText(D(p.value), "INR") })),
});
