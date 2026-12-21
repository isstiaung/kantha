// The user's word on credits the payout rule could only suggest: "these
// credits look like the interest of …" on To settle. Accepting types them, and every credit that sender pays the holding later;
// rejecting keeps the sender off that holding for good. The holding and the bank account are named by what they are, the sender
// by the narration's words, so the answer holds after a rebuild whatever order the statements come in.

import type { Db } from "@/core/db/drizzle";
import { attributeInterestPaidToBank, senderParts } from "@/core/fixedincome/payouts";
import { setPayoutVerdict, type PayoutVerdict } from "@/core/fixedincome/payoutVerdicts";
import { accountRefOf, describeAccount, describeInstrument, instrumentRefOf, need, resolveAccount, resolveInstrument, type AccountRef, type InstrumentRef } from "../refs";
import { defineAction } from "../registry";

type Input = { instrumentId: string; sender: string };
type Payload = { instrument: InstrumentRef; account: AccountRef; words: string };

async function prepare(db: Db, input: Input): Promise<Payload> {
  const { accountId, words } = senderParts(input.sender);
  return { instrument: await instrumentRefOf(db, input.instrumentId), account: await accountRefOf(db, accountId), words };
}

async function record(db: Db, p: Payload, verdict: PayoutVerdict): Promise<string> {
  const instrument = need(await resolveInstrument(db, p.instrument));
  const account = need(await resolveAccount(db, p.account));
  await setPayoutVerdict(db, { instrumentId: instrument.id, sender: `${account.id}|${p.words}`, verdict });
  const lines = await attributeInterestPaidToBank(db);
  const typed = lines.find((l) => l.startsWith(`${instrument.name}: `) && l.includes("found in the bank"));
  return verdict === "accept" ? (typed ?? `${instrument.name}: its credits from that sender are typed as its own`) : `${instrument.name}: credits from that sender are not suggested for it again`;
}

const who = (p: Payload) => `${describeAccount(p.account)} "${p.words}"`;

export const payoutAccept = defineAction({
  kind: "payout.accept",
  ledger: true,
  retry: true,
  prepare,
  apply: (db, p: Payload) => record(db, p, "accept"),
  describe: (p) => `To settle: credits from ${who(p)} are the interest of ${describeInstrument(p.instrument)}`,
});

export const payoutReject = defineAction({
  kind: "payout.reject",
  ledger: true,
  retry: true,
  prepare,
  apply: (db, p: Payload) => record(db, p, "reject"),
  describe: (p) => `To settle: credits from ${who(p)} are not the interest of ${describeInstrument(p.instrument)}`,
});
