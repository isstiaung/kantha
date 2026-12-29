// Property, owned in whole or in part: an account of its own, and one holding in it whose units are the person's share. The whole
// property is valued by the person's own estimates, and a sale of it is taxed as land and buildings are.
//
// This add-on ships with the app (src/addons/shipped.ts), so everyone has it. It is written as any other: it fills lists the app
// reads and changes nothing of the app.

import { LONG_TERM_MONTHS } from "@/core/analytics/realised";
import { OUTSIDE_PART_KEYS } from "@/core/analytics/networthSplit";
import { ACTIONS } from "@/core/decisions/actions";
import { ACCOUNT_WITH_HOLDING_KINDS } from "@/core/decisions/registry";
import { ESTIMATED_KINDS } from "@/core/engine/market";
import { ACCOUNT_CLASS } from "@/core/engine/valuation";
import { CASHLESS_ACCOUNT_TYPES, TRADES_SETTLED_OUTSIDE_TYPES } from "@/core/holdings/cashless";
import { ACCOUNT_TYPES, ASSET_CLASSES, HAND_VALUED_ACCOUNT_TYPES, INSTRUMENT_KINDS } from "@/core/model/enums";
import { ACCOUNT_TYPE_KEYS, ASSET_CLASS_KEYS, INSTRUMENT_KIND_KEYS } from "@/core/model/labelKeys";
import { TYPE_WORD } from "@/core/settle/catalogue";
import { GROUP_OF_ACCOUNT_TYPE, SOURCE_GROUPS, sourceGroup } from "@/core/settle/sources";
import { CLASS_OF_KIND } from "@/core/tax/classify";
import { CHANGE_2024, D2024_BEFORE, GAIN_RULES, lt112, ST_SLAB, TAX_CLASSES, type GainRule } from "@/core/tax/rules";
import { NOT_REPORTED_SALES } from "@/core/taxdocs/compare";
import { OWN_FORMS } from "@/features/accounts/ownForms";
import { ASSET_CLASS_COLORS, STACK_ORDER } from "@/features/dashboard/palette";
import { KIND_DEFAULTS } from "@/features/instruments/kinds";
import type { Keys } from "@/strings";
import { ADD_ON_INTERFACE, type AddOn } from "../types";
import { propertyCreate } from "./decision";
import { NewPropertyForm, propertyHolding, PropertyUpdateForm } from "./PropertyDialog";
import words from "./strings/en.json";

declare module "@/core/model/enums" {
  interface AddOnAccountTypes {
    property: true;
  }
  interface AddOnInstrumentKinds {
    real_estate: true;
  }
  interface AddOnAssetClasses {
    real_estate: true;
  }
}
declare module "@/core/tax/rules" {
  interface AddOnTaxClasses {
    property: true;
  }
}
declare module "@/core/decisions/actions" {
  interface AddOnActions {
    "property.create": typeof propertyCreate;
  }
}
type Words = Record<Keys<typeof words>, true>;
declare module "@/strings" {
  // eslint-disable-next-line @typescript-eslint/no-empty-object-type
  interface AddOnWords extends Words {}
}

/** Land or a building (Income-tax Act s.2(42A) and s.112): long-term after 24 months. */
const LAND_AND_BUILDINGS: readonly GainRule[] = [
  { row: "property, to Jul 2024", classes: ["property"], soldTo: D2024_BEFORE, longTermMonths: 24, short: ST_SLAB, long: lt112("20", true), sure: true },
  { row: "property, bought to Jul 2024", classes: ["property"], soldFrom: CHANGE_2024, acquiredTo: D2024_BEFORE, longTermMonths: 24, short: ST_SLAB, long: lt112("12.5"), longAlt: lt112("20", true), sure: true },
  { row: "property", classes: ["property"], soldFrom: CHANGE_2024, acquiredFrom: CHANGE_2024, longTermMonths: 24, short: ST_SLAB, long: lt112("12.5"), sure: true },
];

export const ADD_ON: AddOn = {
  name: "property",
  interface: ADD_ON_INTERFACE,
  shipped: true,
  install(fill) {
    fill.words(words);

    // the kinds of account, holding and asset class, their names and colour
    fill.list(ACCOUNT_TYPES, ["property"]);
    fill.record(ACCOUNT_TYPE_KEYS, { property: "app.labels.accountType.property" });
    fill.list(INSTRUMENT_KINDS, ["real_estate"], (x) => x === "nps_scheme");
    fill.record(INSTRUMENT_KIND_KEYS, { real_estate: "app.labels.instrumentKind.real_estate" }, "nps_scheme");
    fill.record(KIND_DEFAULTS, { real_estate: { assetClass: "real_estate", geography: "india", currency: "INR", liquidity: "illiquid", manualValued: false, priceSource: "manual" } }, "nps_scheme");
    fill.list(ASSET_CLASSES, ["real_estate"], (x) => x === "cash");
    fill.record(ASSET_CLASS_KEYS, { real_estate: "app.labels.assetClass.real_estate" }, "cash");
    fill.map(ACCOUNT_CLASS, [["property", "real_estate"]]);
    fill.record(ASSET_CLASS_COLORS, { real_estate: { light: "#8a6a4a", dark: "#b08d68" } }, "cash");
    fill.list(STACK_ORDER, ["real_estate"], (x) => x === "cash");

    // the account holds the property and no money: what is paid for a share comes from outside it, and what is received leaves it
    fill.set(HAND_VALUED_ACCOUNT_TYPES, ["property"]);
    fill.set(CASHLESS_ACCOUNT_TYPES, ["property"]);
    fill.set(TRADES_SETTLED_OUTSIDE_TYPES, ["property"]);
    fill.record(OUTSIDE_PART_KEYS, { property: "allocation.outside.property" }, "other");
    fill.map(ESTIMATED_KINDS, [
      [
        "real_estate",
        {
          none: "reconcile.health.property.noEstimate",
          noneDetail: "reconcile.health.property.noEstimateDetail",
          old: "reconcile.health.property.oldEstimate",
          oldDetail: "reconcile.health.property.oldEstimateDetail",
        },
      ],
    ]);

    // adding one, and a new value or share
    fill.record(ACTIONS, { "property.create": propertyCreate }, "instrument.create");
    fill.set(ACCOUNT_WITH_HOLDING_KINDS, ["property.create"]);
    fill.map(OWN_FORMS, [
      [
        "property",
        {
          add: { button: "accounts.property.add", title: "accounts.property.title", Form: NewPropertyForm },
          hint: "accounts.property.typeHint",
          update: { button: "accounts.property.valueAndShare", has: (account, rows) => propertyHolding(rows, account.id) !== null, Form: PropertyUpdateForm },
        },
      ],
    ]);

    // its word and its group on Sources, should an account of the kind ever be fed by a file
    fill.record(TYPE_WORD, { property: "property" });
    fill.list(SOURCE_GROUPS, [sourceGroup("property", "reconcile.sources.groups.property")]);
    fill.record(GROUP_OF_ACCOUNT_TYPE, { property: "property" });

    // tax on a sale, which no depository or registrar reports
    fill.list(TAX_CLASSES, ["property"]);
    fill.map(CLASS_OF_KIND, [["real_estate", { taxClass: "property" }]]);
    fill.list(GAIN_RULES, LAND_AND_BUILDINGS);
    fill.map(LONG_TERM_MONTHS, [["real_estate", 24]]);
    fill.set(NOT_REPORTED_SALES, ["property"]);
  },
};
