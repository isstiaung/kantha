// The forms of a holding's Events list: one per kind of fund event, pre-filled by the app (units held, cost, NAV,
// bank credits that look like the payout) and confirmed by the user; and the wind-up helper, one payout per credit ticked.
import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useDb } from "@/app/DbProvider";
import { useAccounts, useDbMutation } from "@/app/queries";
import type { Db } from "@/core/db/drizzle";
import type { Instrument } from "@/core/db/schema";
import { D, type Dec } from "@/core/model/decimal";
import { isIsoDate } from "@/core/model/dates";
import type { FundEventKind } from "@/core/model/enums";
import {
  createSidePocketInstrument,
  paidToCredit,
  proposeEvent,
  proposeWindUp,
  saveFundEvent,
  saveFundEvents,
  type CandidateCredit,
  type FundEvent,
  type FundEventDraft,
  type FundEventProposal,
  type PaidTo,
} from "@/core/fundevents";
import { Badge, Button, Checkbox, ErrorText, Field, Input, Select, Table, Td, Th } from "@/ui/primitives";
import { fmtDate, fmtMoney, fmtQty } from "@/ui/format";

/** A typed number, or null when it is not one. */
export function decOrNull(s: string): Dec | null {
  const t = s.trim().replace(/,/g, "");
  if (t === "") return null;
  try {
    const d = D(t);
    return d.isFinite() ? d : null;
  } catch {
    return null;
  }
}
const clean = (s: string) => s.trim().replace(/,/g, "");
/** A wind-up tranche as drafted: always a payout extinguishing units. */
type ExtinguishDraft = Extract<FundEventDraft, { kind: "payout_extinguish" }>;
const parseWords = (s: string) => s.split(",").map((w) => w.trim()).filter((w) => w !== "");

/** The app's proposal for the holding on a date, re-read when the date, the account or the "paid by" names change. */
function useProposal(instrumentId: string, accountId: string, date: string, paidBy: readonly string[], eventId?: string, enabled = true) {
  const { db } = useDb();
  const day = isIsoDate(date) ? date : null;
  return useQuery({
    queryKey: ["fundEventProposal", instrumentId, accountId, day, paidBy.join("|"), eventId ?? null],
    queryFn: () => proposeEvent(db, { instrumentId, ...(accountId ? { accountId } : {}), date: day, paidBy, ...(eventId ? { eventId } : {}) }),
    enabled: enabled && instrumentId !== "",
  });
}

function AccountPicker({ proposal, value, onChange }: { proposal: FundEventProposal | undefined; value: string; onChange: (id: string) => void }) {
  const accounts = useAccounts();
  const options = proposal && proposal.accounts.length > 0 ? proposal.accounts.map((a) => ({ id: a.id, label: `${a.label} (${fmtQty(a.units, 3)} units now)` })) : (accounts.data ?? []).filter((a) => a.type !== "bank" && a.type !== "credit_card").map((a) => ({ id: a.id, label: `${a.institution} · ${a.name}` }));
  if (options.length === 1 && options[0]!.id === value) return null;
  return (
    <Field label="Account that holds it">
      <Select value={value} onChange={(e) => onChange(e.target.value)}>
        {value === "" && <option value="">Pick the account</option>}
        {options.map((o) => (
          <option key={o.id} value={o.id}>
            {o.label}
          </option>
        ))}
      </Select>
    </Field>
  );
}

/** The bank credits that look like the payout, and "an account not in the app": the one the money reached. */
function PaidToPicker({ credits, value, initial, currency, onPick }: { credits: readonly CandidateCredit[]; value: string; initial: PaidTo | null; currency: string; onPick: (choice: string, credit: CandidateCredit | null) => void }) {
  // the credit picked before, when the candidates no longer list it (the date moved away from it)
  const earlier = initial?.kind === "credit" && !credits.some((c) => c.txnId === initial.txnId) ? initial : null;
  return (
    <div className="space-y-1">
      <div className="text-xs font-medium text-neutral-600 dark:text-neutral-400">Where the money went</div>
      <div className="max-h-56 overflow-y-auto rounded-md border border-neutral-200 p-2 text-sm dark:border-neutral-800">
        {credits.length === 0 && !earlier && <div className="text-xs text-neutral-500">No bank credit names a payer within 15 days of the date. Add a payer's name, or change the date.</div>}
        {earlier && (
          <label className="flex items-start gap-2 py-0.5">
            <input type="radio" name="paidTo" checked={value === earlier.txnId} onChange={() => onPick(earlier.txnId, null)} />
            <span>
              The credit picked before: {fmtDate(earlier.date)}, {fmtMoney(D(earlier.amount), currency)}
              {earlier.narration ? <span className="text-neutral-500"> · {earlier.narration}</span> : null}
            </span>
          </label>
        )}
        {credits.map((c) => (
          <label key={c.txnId} className="flex items-start gap-2 py-0.5">
            <input type="radio" name="paidTo" checked={value === c.txnId} onChange={() => onPick(c.txnId, c)} />
            <span>
              {fmtDate(c.date)} · {fmtMoney(c.amount, c.currency)} · {c.account}
              <span className="block text-xs text-neutral-500">
                {c.narration ?? "No narration"} <Badge tone="blue">{c.matched}</Badge>
              </span>
            </span>
          </label>
        ))}
        <label className="flex items-center gap-2 border-t border-neutral-100 pt-1 dark:border-neutral-800">
          <input type="radio" name="paidTo" checked={value === "untracked"} onChange={() => onPick("untracked", null)} />
          <span>An account not in the app</span>
        </label>
      </div>
      {value === "untracked" && <div className="text-[11px] text-neutral-500">The money is recorded as leaving to that account, so net worth stays right. To settle lists it until you import that account and tick its credit here.</div>}
    </div>
  );
}

export interface EventFormProps {
  /** The holding the event is on. */
  instrument: Instrument;
  instruments: readonly Instrument[];
  kind: FundEventKind;
  initial?: FundEvent;
  onDone: () => void;
  onCancel: () => void;
}

/** One event: a payout extinguishing units, a payout keeping them, a side-pocket allotment or a scheme merger. */
export function EventForm({ instrument, instruments, kind, initial, onDone, onCancel }: EventFormProps) {
  const p = (initial?.params ?? {}) as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  const initialPaidTo = (p.paidTo as PaidTo | undefined) ?? null;

  const [accountId, setAccountId] = useState(initial?.accountId ?? "");
  const [date, setDate] = useState(initial?.date ?? "");
  const [note, setNote] = useState(initial?.note ?? "");
  const [units, setUnits] = useState(str(p.units));
  const [unitsTouched, setUnitsTouched] = useState(initial !== undefined);
  const [amount, setAmount] = useState(str(p.amount));
  const [final, setFinal] = useState(p.final === true);
  const [paidByText, setPaidByText] = useState(Array.isArray(p.paidBy) ? (p.paidBy as string[]).join(", ") : "");
  const [paidTo, setPaidTo] = useState<string>(initialPaidTo?.kind === "credit" ? initialPaidTo.txnId : initialPaidTo?.kind === "untracked" ? "untracked" : "");
  const [pickedCredit, setPickedCredit] = useState<CandidateCredit | null>(null);
  const [treatment, setTreatment] = useState<"income" | "return_of_capital">((p.treatment as "income" | "return_of_capital") ?? "income");
  const [incomeType, setIncomeType] = useState<"DIVIDEND" | "INTEREST">((p.incomeType as "DIVIDEND" | "INTEREST") ?? "DIVIDEND");
  const [side, setSide] = useState(str(p.sideInstrumentId));
  const [newName, setNewName] = useState(`${instrument.name} (Segregated Portfolio)`);
  const [newIsin, setNewIsin] = useState("");
  const [navSide, setNavSide] = useState(str(p.navSide));
  const [navSideTouched, setNavSideTouched] = useState(initial !== undefined);
  const [navTotal, setNavTotal] = useState(str(p.navTotal));
  const [navTotalTouched, setNavTotalTouched] = useState(initial !== undefined);
  const [target, setTarget] = useState(str(p.toInstrumentId));
  const [ratio, setRatio] = useState(str(p.ratio));
  const [ratioTouched, setRatioTouched] = useState(initial !== undefined);

  const payout = kind === "payout_extinguish" || kind === "payout_keep";
  const paidBy = useMemo(() => parseWords(paidByText), [paidByText]);
  const proposal = useProposal(instrument.id, accountId, date, paidBy, initial?.id);
  const pr = proposal.data;
  // the other instrument's price on the date: a side pocket's NAV, or the merger's scheme for the ratio
  const otherId = kind === "side_pocket" ? (side !== "new" ? side : "") : kind === "merger" ? target : "";
  const other = useProposal(otherId, "", date, [], undefined, otherId !== "" && isIsoDate(date));

  // what the app proposes fills what the user has not typed
  useEffect(() => {
    if (!pr) return;
    if (accountId === "" && pr.accountId) setAccountId(pr.accountId);
    if (paidByText === "" && pr.paidBy.length > 0) setPaidByText(pr.paidBy.join(", "));
    if (!unitsTouched && kind === "payout_extinguish") setUnits(pr.units.gt(0) ? pr.units.toFixed() : "");
    if (!navTotalTouched && kind === "side_pocket") setNavTotal(pr.navBefore ? pr.navBefore.price.toFixed() : "");
  }, [pr]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => {
    if (kind === "side_pocket" && !navSideTouched) setNavSide(other.data?.nav ? other.data.nav.price.toFixed() : "");
    if (kind === "merger" && !ratioTouched) {
      const a = pr?.nav?.price;
      const b = other.data?.nav?.price;
      setRatio(a && b && b.gt(0) ? a.div(b).toDecimalPlaces(6).toFixed() : "");
    }
  }, [other.data, pr]); // eslint-disable-line react-hooks/exhaustive-deps

  const currency = instrument.currency;
  const sameKind = instruments.filter((i) => i.id !== instrument.id && i.kind === instrument.kind);
  const funds = instruments.filter((i) => i.id !== instrument.id && i.kind === "mf");

  const save = useDbMutation(async (dbx: Db, _: void) => {
    const base = { instrumentId: instrument.id, accountId, date, note: note.trim() || null, ...(initial ? { id: initial.id } : {}) };
    // nothing picked stays null, and the core's check says to pick where the money went
    const paid = (): PaidTo | null => {
      if (paidTo === "untracked") return { kind: "untracked" };
      if (pickedCredit && pickedCredit.txnId === paidTo) return paidToCredit(pickedCredit);
      const fromList = pr?.credits.find((c) => c.txnId === paidTo);
      if (fromList) return paidToCredit(fromList);
      if (initialPaidTo?.kind === "credit" && initialPaidTo.txnId === paidTo) return initialPaidTo;
      return null;
    };
    let draft: FundEventDraft;
    switch (kind) {
      case "payout_extinguish":
        draft = { ...base, kind, params: { units: clean(units), amount: clean(amount), final, paidBy, paidTo: paid() as PaidTo } };
        break;
      case "payout_keep":
        draft = { ...base, kind, params: { amount: clean(amount), treatment, incomeType, paidBy, paidTo: paid() as PaidTo } };
        break;
      case "side_pocket": {
        let sideId = side;
        if (side === "new") sideId = (await createSidePocketInstrument(dbx, instrument, { name: newName, isin: newIsin || null })).id;
        draft = { ...base, kind, params: { sideInstrumentId: sideId, units: clean(units) === "" ? null : clean(units), navSide: clean(navSide), navTotal: clean(navTotal) } };
        break;
      }
      case "merger":
        draft = { ...base, kind, params: { toInstrumentId: target, ratio: clean(ratio) } };
        break;
    }
    return saveFundEvent(dbx, draft);
  });

  const fSide = decOrNull(navSide);
  const fTotal = decOrNull(navTotal);
  const share = fSide && fTotal && fTotal.gt(0) ? fSide.div(fTotal) : null;
  const r = decOrNull(ratio);
  const amt = decOrNull(amount);

  return (
    <div className="space-y-3 text-sm">
      <div className="grid grid-cols-2 gap-3">
        <AccountPicker proposal={pr} value={accountId} onChange={setAccountId} />
        <Field label={kind === "side_pocket" ? "Split date" : kind === "merger" ? "Merger date" : "Date"} hint={pr && isIsoDate(date) ? `${fmtQty(pr.units, 3)} units held, settled, that day${pr.nav ? `; NAV ${pr.nav.price.toFixed()} on ${fmtDate(pr.nav.date)}` : ""}.` : undefined}>
          <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </Field>
      </div>

      {kind === "payout_extinguish" && (
        <div className="grid grid-cols-2 gap-3">
          <Field label="Units extinguished" hint={final ? "Final: every unit left goes, whatever this says." : "From the fund's statement."}>
            <Input
              inputMode="decimal"
              value={units}
              onChange={(e) => {
                setUnits(e.target.value);
                setUnitsTouched(true);
              }}
            />
          </Field>
          <Field label="Amount paid">
            <Input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </Field>
          <Checkbox label="Final: extinguishes every unit left" checked={final} onChange={(e) => setFinal(e.target.checked)} />
        </div>
      )}

      {kind === "payout_keep" && (
        <div className="grid grid-cols-2 gap-3">
          <Field label="Amount paid">
            <Input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </Field>
          <Field
            label="Booked as"
            hint={
              treatment === "return_of_capital"
                ? `${pr ? `The holding's cost that day is ${fmtMoney(pr.cost, currency)}. ` : ""}The cost goes down by the amount, to nil at most, and anything beyond it is income. Use this only for a wind-up or recovery payment where the units are kept, or a foreign fund's return of capital. Since FY 2020-21 a dividend (IDCW) from an Indian fund is income in full, whatever part the fund calls a capital withdrawal.`
                : "Income of the holding. The units and their cost stay as they are. A dividend (IDCW) from an Indian fund is always booked this way."
            }
          >
            <Select value={treatment} onChange={(e) => setTreatment(e.target.value as "income" | "return_of_capital")}>
              <option value="income">Income</option>
              <option value="return_of_capital">Return of capital</option>
            </Select>
          </Field>
          {treatment === "income" && (
            <Field label="Income type">
              <Select value={incomeType} onChange={(e) => setIncomeType(e.target.value as "DIVIDEND" | "INTEREST")}>
                <option value="DIVIDEND">Dividend</option>
                <option value="INTEREST">Interest</option>
              </Select>
            </Field>
          )}
        </div>
      )}

      {payout && (
        <>
          <Field label="Paid by" hint="Names the bank credit carries, separated by commas. The fund house's are filled in; add another payer, such as a distributor appointed to pay a wind-up.">
            <Input value={paidByText} onChange={(e) => setPaidByText(e.target.value)} />
          </Field>
          <PaidToPicker
            credits={pr?.credits ?? []}
            value={paidTo}
            initial={initialPaidTo}
            currency={currency}
            onPick={(choice, credit) => {
              setPaidTo(choice);
              setPickedCredit(credit);
              if (credit) {
                if (date === "") setDate(credit.date);
                if (amount === "") setAmount(credit.amount.toFixed());
              }
            }}
          />
          {amt && pickedCredit && !pickedCredit.amount.eq(amt) && <div className="text-xs text-amber-700 dark:text-amber-400">The credit is {fmtMoney(pickedCredit.amount, pickedCredit.currency)}; the payout is {fmtMoney(amt, currency)}.</div>}
        </>
      )}

      {kind === "side_pocket" && (
        <div className="grid grid-cols-2 gap-3">
          <Field label="Side pocket">
            <Select value={side} onChange={(e) => setSide(e.target.value)}>
              <option value="">Pick its instrument</option>
              {funds.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.name}
                  {i.isin ? ` (${i.isin})` : ""}
                </option>
              ))}
              <option value="new">New instrument…</option>
            </Select>
          </Field>
          {side === "new" ? (
            <div className="grid grid-cols-2 gap-2">
              <Field label="Name">
                <Input value={newName} onChange={(e) => setNewName(e.target.value)} />
              </Field>
              <Field label="ISIN">
                <Input value={newIsin} onChange={(e) => setNewIsin(e.target.value)} placeholder="INF…" />
              </Field>
            </div>
          ) : (
            <div />
          )}
          <Field label="Units allotted" hint={`Blank is one per unit held, settled, that day${pr && isIsoDate(date) ? `: ${fmtQty(pr.units, 3)}` : ""}.`}>
            <Input
              inputMode="decimal"
              value={units}
              onChange={(e) => {
                setUnits(e.target.value);
                setUnitsTouched(true);
              }}
            />
          </Field>
          <div />
          <Field label="Side pocket's NAV on the split" hint="0 when it was valued at nothing.">
            <Input
              inputMode="decimal"
              value={navSide}
              onChange={(e) => {
                setNavSide(e.target.value);
                setNavSideTouched(true);
              }}
            />
          </Field>
          <Field label="Fund's NAV just before the split" hint={pr?.navBefore ? `The last price before the date was ${pr.navBefore.price.toFixed()} on ${fmtDate(pr.navBefore.date)}.` : "The whole fund's NAV, side pocket included."}>
            <Input
              inputMode="decimal"
              value={navTotal}
              onChange={(e) => {
                setNavTotal(e.target.value);
                setNavTotalTouched(true);
              }}
            />
          </Field>
          <div className="col-span-2 text-xs text-neutral-500">
            The side pocket takes the cost times its NAV over the whole NAV, and the fund keeps the rest. It is nil when the side pocket was valued at zero.
            {share && pr && share.gte(0) && share.lt(1) ? ` Here ${share.times(100).toDecimalPlaces(4).toFixed()}% of ${fmtMoney(pr.cost, currency)}: ${fmtMoney(pr.cost.times(share), currency)} moves.` : ""} Its units keep the original purchase dates.
          </div>
        </div>
      )}

      {kind === "merger" && (
        <div className="grid grid-cols-2 gap-3">
          <Field label="Merged into">
            <Select value={target} onChange={(e) => setTarget(e.target.value)}>
              <option value="">Pick the scheme</option>
              {sameKind.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field
            label="New units per old unit"
            hint={r && pr && isIsoDate(date) ? `${fmtQty(pr.units, 3)} units become ${fmtQty(pr.units.times(r), 3)}. Cost and purchase dates carry over.` : "The old NAV over the new one on the day. Cost and purchase dates carry over."}
          >
            <Input
              inputMode="decimal"
              value={ratio}
              onChange={(e) => {
                setRatio(e.target.value);
                setRatioTouched(true);
              }}
            />
          </Field>
        </div>
      )}

      <Field label="Note">
        <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder="Optional" />
      </Field>
      <ErrorText error={proposal.error ?? save.error} />
      <div className="flex justify-end gap-2">
        <Button onClick={onCancel}>Cancel</Button>
        <Button variant="primary" disabled={save.isPending || accountId === "" || !isIsoDate(date)} onClick={() => save.mutate(undefined, { onSuccess: onDone })}>
          {initial ? "Save" : "Add"}
        </Button>
      </div>
    </div>
  );
}

/** A wind-up paid in tranches: tick the credits, get one payout per credit with units shared by amount, edit, save all. */
export function WindUpForm({ instrument, onDone, onCancel }: { instrument: Instrument; onDone: () => void; onCancel: () => void }) {
  const { db } = useDb();
  const [accountId, setAccountId] = useState("");
  const [paidByText, setPaidByText] = useState("");
  const paidBy = useMemo(() => parseWords(paidByText), [paidByText]);
  const proposal = useProposal(instrument.id, accountId, "", paidBy);
  const pr = proposal.data;
  const [ticked, setTicked] = useState<Set<string>>(new Set());
  const [drafts, setDrafts] = useState<ExtinguishDraft[] | null>(null);
  const [heldAt, setHeldAt] = useState<{ units: Dec; date: string } | null>(null);
  const [error, setError] = useState<unknown>(null);

  useEffect(() => {
    if (!pr) return;
    if (accountId === "" && pr.accountId) setAccountId(pr.accountId);
    if (paidByText === "" && pr.paidBy.length > 0) setPaidByText(pr.paidBy.join(", "));
  }, [pr]); // eslint-disable-line react-hooks/exhaustive-deps

  const save = useDbMutation((dbx: Db, list: FundEventDraft[]) => saveFundEvents(dbx, list));

  const propose = async () => {
    setError(null);
    try {
      const picked = (pr?.credits ?? []).filter((c) => ticked.has(c.txnId)).sort((a, b) => a.date.localeCompare(b.date));
      if (picked.length === 0) return;
      // units held, settled, on the first tranche's day
      const first = await proposeEvent(db, { instrumentId: instrument.id, accountId, date: picked[0]!.date, paidBy });
      setHeldAt({ units: first.units, date: picked[0]!.date });
      setDrafts(proposeWindUp(instrument.id, accountId, first.units, picked, paidBy));
    } catch (e) {
      setError(e);
    }
  };
  const setUnitsAt = (k: number, v: string) =>
    setDrafts((ds) => (ds ? ds.map((d, i) => (i === k ? { ...d, params: { ...d.params, units: v } } : d)) : ds));

  return (
    <div className="space-y-3 text-sm">
      <p className="text-xs text-neutral-500">Tick the bank credits of the wind-up. The app proposes one payout per credit, with the units shared by amount and the last one final. Then correct each payout's units from the fund's statement.</p>
      <div className="grid grid-cols-2 gap-3">
        <AccountPicker proposal={pr} value={accountId} onChange={setAccountId} />
        <Field label="Paid by" hint="Names the bank credits carry, separated by commas.">
          <Input value={paidByText} onChange={(e) => setPaidByText(e.target.value)} />
        </Field>
      </div>
      {drafts === null ? (
        <>
          <div className="max-h-64 overflow-y-auto rounded-md border border-neutral-200 p-2 dark:border-neutral-800">
            {(pr?.credits ?? []).length === 0 && <div className="text-xs text-neutral-500">No bank credit over the holding's life names a payer. Add the payer's name above.</div>}
            {(pr?.credits ?? []).map((c) => (
              <label key={c.txnId} className="flex items-start gap-2 py-0.5">
                <input
                  type="checkbox"
                  checked={ticked.has(c.txnId)}
                  onChange={(e) =>
                    setTicked((s) => {
                      const n = new Set(s);
                      if (e.target.checked) n.add(c.txnId);
                      else n.delete(c.txnId);
                      return n;
                    })
                  }
                />
                <span>
                  {fmtDate(c.date)} · {fmtMoney(c.amount, c.currency)} · {c.account}
                  <span className="block text-xs text-neutral-500">
                    {c.narration ?? "No narration"} <Badge tone="blue">{c.matched}</Badge>
                  </span>
                </span>
              </label>
            ))}
          </div>
          <ErrorText error={proposal.error ?? error} />
          <div className="flex justify-end gap-2">
            <Button onClick={onCancel}>Cancel</Button>
            <Button variant="primary" disabled={ticked.size === 0 || accountId === ""} onClick={() => void propose()}>
              One payout per credit
            </Button>
          </div>
        </>
      ) : (
        <>
          {heldAt && (
            <div className="text-xs text-neutral-500">
              {fmtQty(heldAt.units, 3)} units held, settled, on {fmtDate(heldAt.date)}.
            </div>
          )}
          <Table>
            <thead>
              <tr>
                <Th>Date</Th>
                <Th right>Amount</Th>
                <Th>Units extinguished</Th>
                <Th>Credit</Th>
              </tr>
            </thead>
            <tbody>
              {drafts.map((d, k) => (
                <tr key={k}>
                  <Td>{fmtDate(d.date)}</Td>
                  <Td right>{fmtMoney(D(d.params.amount), instrument.currency)}</Td>
                  <Td>
                    <div className="flex items-center gap-2">
                      <Input inputMode="decimal" className="w-32" value={d.params.units} onChange={(e) => setUnitsAt(k, e.target.value)} />
                      {d.params.final && <Badge tone="amber">final</Badge>}
                    </div>
                  </Td>
                  <Td className="text-xs text-neutral-500">{d.params.paidTo.kind === "credit" ? (d.params.paidTo.narration ?? "") : "An account not in the app"}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
          <div className="text-[11px] text-neutral-500">The final payout extinguishes every unit left, whatever its units say.</div>
          <ErrorText error={save.error} />
          <div className="flex justify-end gap-2">
            <Button onClick={() => setDrafts(null)}>Back</Button>
            <Button
              variant="primary"
              disabled={save.isPending}
              onClick={() => save.mutate(drafts.map((d) => ({ ...d, params: { ...d.params, units: clean(d.params.units) } })), { onSuccess: onDone })}
            >
              Save all {drafts.length}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
