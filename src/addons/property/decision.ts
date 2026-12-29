// "Add property": the account, the share of it and its estimates as one decision. (A setup saved before this was one decision
// holds an account.create, an instrument.create, a txn.create and price.manual.add for each, and replays as it was made.)

import { accountWithHolding } from "@/core/decisions/actions/accountWithHolding";

export const propertyCreate = accountWithHolding("property.create", "core.decisions.propertyCreate");
