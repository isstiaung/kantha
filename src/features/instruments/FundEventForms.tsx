// The forms of a holding's Events list: one per kind of fund event, pre-filled by the app (units held, cost, NAV,
// bank credits that look like the payout) and confirmed by the user; and the wind-up helper, one payout per credit ticked.
import { useEffect, useMemo, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useDb } from "@/app/DbProvider";
import { useAccounts, useDbMutation } from "@/app/queries";
import { perform } from "@/core/decisions";
import type { Db } from "@/core/db/drizzle";
import type { Instrument } from "@/core/db/schema";
import { D, type Dec } from "@/core/model/decimal";
import { isIsoDate } from "@/core/model/dates";
import { moneyText, parseMoneyInput } from "@/core/model/moneyInput";
import type { FundEventKind } from "@/core/model/enums";
import {
  CREDIT_WINDOW_DAYS,
  paidToCredit,
  proposeEvent,
  proposeWindUp,
  type CandidateCredit,
  type FundEvent,
  type FundEventDraft,
  type FundEventProposal,
  type PaidTo,
} from "@/core/fundevents";
import { Badge, Button, Checkbox, ErrorText, Field, Input, Select, Table, Td, Th, NAME_MAX } from "@/ui/primitives";
import { fmtDate, fmtMoney } from "@/ui/format";
import type { SavingWork } from "@/ui/savingDialog";
import { t } from "@/strings";
import { money, percent, quantity } from "@/strings/format";

/** A typed number, or null when it is not one. */
export function decOrNull(s: string): Dec | null {
  return parseMoneyInput(s);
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
  const options = proposal && proposal.accounts.length > 0 ? proposal.accounts.map((a) => ({ id: a.id, label: t("instruments.eventForm.accountUnits", { account: a.label, units: quantity(a.units, 3) }) })) : (accounts.data ?? []).filter((a) => a.type !== "bank" && a.type !== "credit_card").map((a) => ({ id: a.id, label: `${a.institution} · ${a.name}` }));
  if (options.length === 1 && options[0]!.id === value) return null;
  return (
    <Field label={t("instruments.eventForm.account")}>
      <Select value={value} onChange={(e) => onChange(e.target.value)}>
        {value === "" && <option value="">{t("instruments.eventForm.chooseAccount")}</option>}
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
      <div className="text-xs font-medium text-neutral-600 dark:text-neutral-400">{t("instruments.eventForm.whereMoneyWent")}</div>
      <div className="max-h-56 overflow-y-auto rounded-md border border-neutral-200 p-2 text-sm dark:border-neutral-800">
        {credits.length === 0 && !earlier && <div className="text-xs text-neutral-500">{t("instruments.eventForm.noCredits", { days: CREDIT_WINDOW_DAYS })}</div>}
        {earlier && (
          <label className="flex items-start gap-2 py-0.5">
            <input type="radio" name="paidTo" checked={value === earlier.txnId} onChange={() => onPick(earlier.txnId, null)} />
            <span>
              {t("instruments.eventForm.creditChosenBefore", { date: earlier.date, amount: money(D(earlier.amount), currency) })}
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
                {c.narration ?? t("instruments.eventForm.noNarration")} <Badge tone="blue">{c.matched}</Badge>
              </span>
            </span>
          </label>
        ))}
        <label className="flex items-center gap-2 border-t border-neutral-100 pt-1 dark:border-neutral-800">
          <input type="radio" name="paidTo" checked={value === "untracked"} onChange={() => onPick("untracked", null)} />
          <span>{t("instruments.events.notInApp")}</span>
        </label>
      </div>
      {value === "untracked" && <div className="text-[11px] text-neutral-500">{t("instruments.eventForm.notInAppNote")}</div>}
    </div>
  );
}

export interface EventFormProps {
  /** The holding the event is on. */
  instrument: Instrument;
  instruments: readonly Instrument[];
  kind: FundEventKind;
  initial?: FundEvent;
  dialog: SavingWork;
  /** Told once the event is saved. */
  onDone: () => void;
}

/** One event: a payout extinguishing units, a payout keeping them, a side-pocket allotment or a scheme merger. */
export function EventForm({ instrument, instruments, kind, initial, dialog, onDone }: EventFormProps) {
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
        draft = { ...base, kind, params: { units: clean(units), amount: moneyText(amount), final, paidBy, paidTo: paid() as PaidTo } };
        break;
      case "payout_keep":
        draft = { ...base, kind, params: { amount: moneyText(amount), treatment, incomeType, paidBy, paidTo: paid() as PaidTo } };
        break;
      case "side_pocket": {
        draft = { ...base, kind, params: { sideInstrumentId: side, units: clean(units) === "" ? null : clean(units), navSide: moneyText(navSide), navTotal: moneyText(navTotal) } };
        break;
      }
      case "merger":
        draft = { ...base, kind, params: { toInstrumentId: target, ratio: clean(ratio) } };
        break;
    }
    // a new side pocket's instrument is created by the action
    return perform(dbx, "fundEvent.save", { draft, ...(side === "new" ? { newSide: { name: newName, isin: newIsin || null } } : {}) });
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
        <Field
          label={kind === "side_pocket" ? t("instruments.eventForm.splitDate") : kind === "merger" ? t("instruments.eventForm.mergerDate") : t("terms.date")}
          hint={
            pr && isIsoDate(date)
              ? pr.nav
                ? t("instruments.eventForm.heldThatDayNav", { units: quantity(pr.units, 3), nav: quantity(pr.nav.price), date: pr.nav.date })
                : t("instruments.eventForm.heldThatDay", { units: quantity(pr.units, 3) })
              : undefined
          }
        >
          <Input type="date" value={date} onChange={(e) => setDate(e.target.value)} />
        </Field>
      </div>

      {kind === "payout_extinguish" && (
        <div className="grid grid-cols-2 gap-3">
          <Field label={t("instruments.eventForm.unitsCancelled")} hint={final ? t("instruments.eventForm.unitsCancelledHintLast") : t("instruments.eventForm.unitsCancelledHint")}>
            <Input
              inputMode="decimal"
              value={units}
              onChange={(e) => {
                setUnits(e.target.value);
                setUnitsTouched(true);
              }}
            />
          </Field>
          <Field label={t("instruments.eventForm.amountPaid")}>
            <Input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </Field>
          <Checkbox label={t("instruments.eventForm.last")} checked={final} onChange={(e) => setFinal(e.target.checked)} />
        </div>
      )}

      {kind === "payout_keep" && (
        <div className="grid grid-cols-2 gap-3">
          <Field label={t("instruments.eventForm.amountPaid")}>
            <Input inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </Field>
          <Field
            label={t("instruments.eventForm.countsAs")}
            hint={
              treatment === "return_of_capital"
                ? pr
                  ? t("instruments.eventForm.countsAsCapitalHintCost", { cost: money(pr.cost, currency) })
                  : t("instruments.eventForm.countsAsCapitalHint")
                : t("instruments.eventForm.countsAsIncomeHint")
            }
          >
            <Select value={treatment} onChange={(e) => setTreatment(e.target.value as "income" | "return_of_capital")}>
              <option value="income">{t("instruments.eventForm.income")}</option>
              <option value="return_of_capital">{t("instruments.eventForm.capitalPaidBack")}</option>
            </Select>
          </Field>
          {treatment === "income" && (
            <Field label={t("instruments.eventForm.incomeType")}>
              <Select value={incomeType} onChange={(e) => setIncomeType(e.target.value as "DIVIDEND" | "INTEREST")}>
                <option value="DIVIDEND">{t("instruments.eventForm.dividend")}</option>
                <option value="INTEREST">{t("instruments.eventForm.interest")}</option>
              </Select>
            </Field>
          )}
        </div>
      )}

      {payout && (
        <>
          <Field label={t("instruments.eventForm.paidBy")} hint={t("instruments.eventForm.paidByHint")}>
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
          {amt && pickedCredit && !pickedCredit.amount.eq(amt) && <div className="text-xs text-amber-700 dark:text-amber-400">{t("instruments.eventForm.creditDiffers", { credit: money(pickedCredit.amount, pickedCredit.currency), amount: money(amt, currency) })}</div>}
        </>
      )}

      {kind === "side_pocket" && (
        <div className="grid grid-cols-2 gap-3">
          <Field label={t("instruments.eventForm.sidePocket")}>
            <Select value={side} onChange={(e) => setSide(e.target.value)}>
              <option value="">{t("instruments.eventForm.chooseSidePocket")}</option>
              {funds.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.name}
                  {i.isin ? ` (${i.isin})` : ""}
                </option>
              ))}
              <option value="new">{t("instruments.eventForm.newInstrument")}</option>
            </Select>
          </Field>
          {side === "new" ? (
            <div className="grid grid-cols-2 gap-2">
              <Field label={t("instruments.fields.name")}>
                <Input maxLength={NAME_MAX} value={newName} onChange={(e) => setNewName(e.target.value)} />
              </Field>
              <Field label={t("instruments.fields.isin")}>
                <Input value={newIsin} onChange={(e) => setNewIsin(e.target.value)} placeholder={t("instruments.eventForm.newIsinPlaceholder")} />
              </Field>
            </div>
          ) : (
            <div />
          )}
          <Field label={t("instruments.eventForm.unitsAllotted")} hint={pr && isIsoDate(date) ? t("instruments.eventForm.unitsAllottedHintHeld", { units: quantity(pr.units, 3) }) : t("instruments.eventForm.unitsAllottedHint")}>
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
          <Field label={t("instruments.eventForm.navSide")} hint={t("instruments.eventForm.navSideHint")}>
            <Input
              inputMode="decimal"
              value={navSide}
              onChange={(e) => {
                setNavSide(e.target.value);
                setNavSideTouched(true);
              }}
            />
          </Field>
          <Field label={t("instruments.eventForm.navTotal")} hint={pr?.navBefore ? t("instruments.eventForm.navTotalHintLast", { nav: quantity(pr.navBefore.price), date: pr.navBefore.date }) : t("instruments.eventForm.navTotalHint")}>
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
            {t("instruments.eventForm.costSplit")}
            {share && pr && share.gte(0) && share.lt(1) ? ` ${t("instruments.eventForm.costSplitHere", { percent: percent(share.times(100), 2), cost: money(pr.cost, currency), moved: money(pr.cost.times(share), currency) })}` : ""} {t("instruments.eventForm.costSplitDates")}
          </div>
        </div>
      )}

      {kind === "merger" && (
        <div className="grid grid-cols-2 gap-3">
          <Field label={t("instruments.eventForm.mergedInto")}>
            <Select value={target} onChange={(e) => setTarget(e.target.value)}>
              <option value="">{t("instruments.eventForm.chooseFund")}</option>
              {sameKind.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.name}
                </option>
              ))}
            </Select>
          </Field>
          <Field
            label={t("instruments.eventForm.ratio")}
            hint={r && pr && isIsoDate(date) ? t("instruments.eventForm.ratioHintUnits", { units: quantity(pr.units, 3), after: quantity(pr.units.times(r), 3) }) : t("instruments.eventForm.ratioHint")}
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

      <Field label={t("instruments.eventForm.note")}>
        <Input value={note} onChange={(e) => setNote(e.target.value)} placeholder={t("instruments.eventForm.notePlaceholder")} />
      </Field>
      <ErrorText error={dialog.error ?? proposal.error} />
      <div className="flex justify-end gap-2">
        <Button onClick={dialog.close} disabled={dialog.busy}>
          {t("terms.actions.cancel")}
        </Button>
        <Button variant="primary" disabled={dialog.busy || accountId === "" || !isIsoDate(date)} onClick={() => dialog.save(() => save.mutateAsync(undefined), onDone)}>
          {initial ? t("terms.actions.save") : t("terms.actions.add")}
        </Button>
      </div>
    </div>
  );
}

/** A wind-up paid in tranches: tick the credits, get one payout per credit with units shared by amount, edit, save all. */
export function WindUpForm({ instrument, dialog, onDone }: { instrument: Instrument; dialog: SavingWork; onDone: () => void }) {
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

  const save = useDbMutation((dbx: Db, list: FundEventDraft[]) => perform(dbx, "fundEvents.saveAll", list));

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
      <p className="text-xs text-neutral-500">{t("instruments.windUp.intro")}</p>
      <div className="grid grid-cols-2 gap-3">
        <AccountPicker proposal={pr} value={accountId} onChange={setAccountId} />
        <Field label={t("instruments.eventForm.paidBy")} hint={t("instruments.windUp.paidByHint")}>
          <Input value={paidByText} onChange={(e) => setPaidByText(e.target.value)} />
        </Field>
      </div>
      {drafts === null ? (
        <>
          <div className="max-h-64 overflow-y-auto rounded-md border border-neutral-200 p-2 dark:border-neutral-800">
            {(pr?.credits ?? []).length === 0 && <div className="text-xs text-neutral-500">{t("instruments.windUp.noCredits")}</div>}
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
                    {c.narration ?? t("instruments.eventForm.noNarration")} <Badge tone="blue">{c.matched}</Badge>
                  </span>
                </span>
              </label>
            ))}
          </div>
          <ErrorText error={proposal.error ?? error} />
          <div className="flex justify-end gap-2">
            <Button onClick={dialog.close}>{t("terms.actions.cancel")}</Button>
            <Button variant="primary" disabled={ticked.size === 0 || accountId === ""} onClick={() => void propose()}>
              {t("instruments.windUp.propose")}
            </Button>
          </div>
        </>
      ) : (
        <>
          {heldAt && (
            <div className="text-xs text-neutral-500">
              {t("instruments.windUp.heldOn", { units: quantity(heldAt.units, 3), date: heldAt.date })}
            </div>
          )}
          <Table>
            <thead>
              <tr>
                <Th>{t("terms.date")}</Th>
                <Th right>{t("terms.amount")}</Th>
                <Th>{t("instruments.eventForm.unitsCancelled")}</Th>
                <Th>{t("instruments.windUp.credit")}</Th>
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
                      {d.params.final && <Badge tone="amber">{t("instruments.windUp.last")}</Badge>}
                    </div>
                  </Td>
                  <Td className="text-xs text-neutral-500">{d.params.paidTo.kind === "credit" ? (d.params.paidTo.narration ?? "") : t("instruments.events.notInApp")}</Td>
                </tr>
              ))}
            </tbody>
          </Table>
          <div className="text-[11px] text-neutral-500">{t("instruments.windUp.lastNote")}</div>
          <ErrorText error={dialog.error} />
          <div className="flex justify-end gap-2">
            <Button onClick={() => setDrafts(null)} disabled={dialog.busy}>{t("terms.actions.back")}</Button>
            <Button
              variant="primary"
              disabled={dialog.busy}
              onClick={() => dialog.save(() => save.mutateAsync(drafts.map((d) => ({ ...d, params: { ...d.params, units: clean(d.params.units) } }))), onDone)}
            >
              {t("instruments.windUp.saveAll", { count: drafts.length })}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
