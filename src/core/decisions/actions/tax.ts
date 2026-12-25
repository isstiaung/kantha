// Tax settings: the owner's slab rate and surcharge, advance tax in one instalment, how a fund is taxed, and the losses
// brought forward as filed. Plain choices, kept exactly; a fund is named by its tax key (ISIN, else symbol, else name as
// printed) and a year by its starting year, so each holds after everything is imported again.

import { D } from "@/core/model/decimal";
import { exactPercent } from "@/core/model/labels";
import type { FundTaxKind } from "@/core/tax/classify";
import { applyTaxSetting, checkedTaxSetting, type TaxSettingChange } from "@/core/tax/settings";
import { t, type StringKey } from "@/strings";
import { financialYear } from "@/strings/format";
import { defineAction, noAccounts } from "../registry";

const FUND_KIND_KEY: Record<FundTaxKind, StringKey> = {
  equity: "core.decisions.taxFundEquity",
  hybrid: "core.decisions.taxFundHybrid",
  debt: "core.decisions.taxFundDebt",
  other: "core.decisions.taxFundOther",
};

export const taxSetting = defineAction({
  kind: "tax.setting",
  accounts: noAccounts,
  retry: true,
  prepare: async (_db, input: TaxSettingChange): Promise<TaxSettingChange> => checkedTaxSetting(input),
  apply: (db, p: TaxSettingChange) => applyTaxSetting(db, p),
  describe: (p) => {
    switch (p.what) {
      case "slabRate":
        return p.percent === null ? t("core.decisions.taxSlabRateNone") : t("core.decisions.taxSlabRate", { percent: exactPercent(D(p.percent)) });
      case "surchargeRate":
        return t("core.decisions.taxSurcharge", { percent: exactPercent(D(p.percent ?? 0)) });
      case "oneInstalment":
        return t(p.on ? "core.decisions.taxOneInstalment" : "core.decisions.taxFourInstalments");
      case "fundKind":
        return p.kind === null ? t("core.decisions.taxFundAsAppReads", { fund: p.name }) : t(FUND_KIND_KEY[p.kind] ?? "core.decisions.taxFundOther", { fund: p.name });
      case "openingLosses":
        return t(p.losses === null ? "core.decisions.taxLossesAsApp" : "core.decisions.taxLossesAsFiled", { year: financialYear(p.fy) });
      default:
        return t("core.decisions.taxSettingOther");
    }
  },
});
