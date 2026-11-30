// Payment dates: when a spending account keeps going below zero month after
// month because bills come out before the pay that covers them, find new
// days of the month for the bills that can move so the money is there first.
// Pure: a forecast over the next three months in, a plan per account out.
//
// The forecast here counts the account's usual day-to-day spending as well as
// its bills and pay: over three months the bills alone would leave the
// account looking better every month than it really is. A month counts only
// when a bill, subscription, card payment or transfer comes out below zero,
// one seen at least three times or added by hand: usual spending alone taking
// a balance under zero (an Apple Cash balance with no bills, say), or a
// restaurant that happens to show up twice, has no date to change. A charge counts as
// overdrawn when the balance is below zero right after it comes out (at most
// OVERDRAFT_FEES_PER_DAY a day, like the move plan). Only monthly charges
// that are not pay are moved, never within LEAD_DAYS (a biller usually needs
// a cycle), and at most MAX_CHANGES of them, each kept only if it means fewer
// charges below zero.
//
// Moving a charge later can push the last one past the end of the three
// months, which would look like money saved. So the forecast runs
// PAY_DATE_TAIL_DAYS longer, and a charge is counted by the date it would
// have come out: every charge counted before a change is counted after it.

import {
  type CashFlowItem,
  type CashForecast,
  type FeeBasis,
  type FlowKind,
  feeBasis,
  OVERDRAFT_FEES_PER_DAY,
  type OverdrawnItem,
  shiftSeries,
} from "./cashflow";
import type { Classified } from "./index";

const DAY = 86_400_000;
const dayNum = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / DAY;
const iso = (n: number) => new Date(Math.round(n) * DAY).toISOString().slice(0, 10);
function addMonths(d: string, n: number): string {
  const y = +d.slice(0, 4);
  const m = +d.slice(5, 7) - 1 + n;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return new Date(Date.UTC(y, m, Math.min(+d.slice(8, 10), last))).toISOString().slice(0, 10);
}

/** Months the plan looks ahead. */
export const PAY_DATE_MONTHS = 3;
/** Charges sooner than this stay on their dates: a new date usually takes a cycle to start. */
export const LEAD_DAYS = 10;
/** At most this many bills to call about. */
export const MAX_CHANGES = 3;
/** The latest day offered: every month has it. */
export const LAST_DAY = 28;
/** Cadences that come at least once a month. */
const EVERY_MONTH = new Set(["weekly", "biweekly", "monthly"]);
/** Kinds of charge whose date can usually be changed. */
const MOVABLE: Set<FlowKind> = new Set(["bill", "subscription", "card-payment", "transfer"]);

/** A charge with a date a biller sets: seen three times or more, or a bill you added. */
const isBill = (i: CashFlowItem) =>
  MOVABLE.has(i.kind) && (i.confidence === "confirmed" || i.scheduledId !== undefined);

/** Days past the months the forecast runs, so a charge moved later stays in it. */
export const PAY_DATE_TAIL_DAYS = 16;

/** The last day of the PAY_DATE_MONTHS from `asOf`. */
export function payDateEnd(asOf: string): string {
  return iso(dayNum(addMonths(asOf, PAY_DATE_MONTHS)) - 1);
}

/** Days of forecast the plan needs from `asOf`: the months and the tail. */
export function payDateHorizon(asOf: string): number {
  return dayNum(payDateEnd(asOf)) - dayNum(asOf) + 1 + PAY_DATE_TAIL_DAYS;
}

export interface PayDateDay {
  date: string;
  /** The balance as the day starts: earlier days' bills, pay and usual spending. */
  startCents: number;
  /** After the day's money out, before its money in. */
  lowCents: number;
}

export interface PayDateMonth {
  /** First and last day of this month of the forecast (from today, not calendar months). */
  start: string;
  end: string;
  /** The balance on its first morning. */
  startCents: number;
  low: { date: string; cents: number };
  /** The largest charge on the low day. */
  cause: string | null;
  /** Charges that come out below zero in this month. */
  overdrawn: number;
  /** Of those, the bills, subscriptions, card payments and transfers seen at least three times or added by you: what has a date to change. */
  billsBelow: OverdrawnItem[];
  daysBelowZero: number;
}

export interface PayDateRun {
  items: CashFlowItem[];
  days: PayDateDay[];
  months: PayDateMonth[];
  overdrawn: OverdrawnItem[];
  daysBelowZero: number;
  low: { date: string; cents: number };
  /** Dollar-days under the cushion: how far and how long it sits below it. */
  shortCentsDays: number;
}

export interface PayDateChange {
  seriesKey: string;
  name: string;
  kind: FlowKind;
  amountCents: number;
  /** The day of the month it comes out now, and the one suggested. */
  fromDay: number;
  toDay: number;
  /** Each charge that moves: the date it would come out, and the new one. */
  dates: { from: string; to: string }[];
  /** The last pay before the first new date. */
  afterPay: { name: string; date: string } | null;
  sourceIds: string[];
  scheduledId?: string;
}

/** A charge that could move but the user said its date cannot change. */
export interface FixedDate {
  seriesKey: string;
  name: string;
  amountCents: number;
  day: number;
}

export interface PayDatePlan {
  accountId: string;
  startCents: number;
  paceDailyCents: number;
  cushionCents: number;
  /** A bill comes out below zero in at least two of the months: a timing problem that repeats. */
  repeats: boolean;
  before: PayDateRun;
  after: PayDateRun;
  changes: PayDateChange[];
  fixed: FixedDate[];
  fee: FeeBasis;
  feesAvoidedCents: number;
  /**
   * A month on average: pay and other money in, bills out, usual spending,
   * from what repeats at least monthly. Quarterly and yearly bills and moves
   * you made are left out (`notMonthly`): they do not come every month.
   */
  monthly: {
    inCents: number;
    billsCents: number;
    spendingCents: number;
    notMonthly: { name: string; date: string; cents: number }[];
  };
  /** Charges before this day stay on their dates. */
  leadDate: string;
}

/**
 * Day by day with usual spending, and the charges that come out below zero.
 * Days are kept up to `countEnd`, and a charge counts when the date it would
 * have come out (before any move) is on or before it.
 */
export function runPayDates(
  startCents: number,
  items: CashFlowItem[],
  o: { asOf: string; horizon: number; countEnd: string; paceDailyCents: number; cushionCents: number },
): PayDateRun {
  const today = dayNum(o.asOf);
  const byDate = new Map<string, CashFlowItem[]>();
  for (const i of items) {
    const list = byDate.get(i.date) ?? [];
    list.push(i);
    byDate.set(i.date, list);
  }
  const days: PayDateDay[] = [];
  const overdrawn: OverdrawnItem[] = [];
  const bills: OverdrawnItem[] = [];
  let bal = startCents;
  let below = 0;
  let short = 0;
  for (let k = 0; k < o.horizon; k++) {
    const date = iso(today + k);
    const todays = byDate.get(date) ?? [];
    const startCentsDay = bal;
    let fees = 0;
    for (const i of todays.filter((x) => x.deltaCents < 0).sort((a, b) => a.deltaCents - b.deltaCents)) {
      bal += i.deltaCents;
      // A move between your own accounts is not a charge the bank fees.
      if (bal < 0 && !i.moveId && fees < OVERDRAFT_FEES_PER_DAY) {
        fees++;
        if ((i.shiftedFrom ?? i.date) > o.countEnd) continue;
        const item = {
          key: i.key,
          name: i.name,
          date,
          cents: -i.deltaCents,
          balanceAfterCents: bal,
          sourceIds: i.sourceIds,
        };
        overdrawn.push(item);
        if (isBill(i)) bills.push(item);
      }
    }
    const lowCents = bal;
    for (const i of todays.filter((x) => x.deltaCents > 0)) bal += i.deltaCents;
    bal -= o.paceDailyCents;
    if (date > o.countEnd) continue;
    if (lowCents < 0) below++;
    short += Math.max(0, o.cushionCents - lowCents);
    days.push({ date, startCents: startCentsDay, lowCents });
  }
  const months: PayDateMonth[] = [];
  for (let m = 0; m < PAY_DATE_MONTHS; m++) {
    const start = addMonths(o.asOf, m);
    const next = addMonths(o.asOf, m + 1);
    const span = days.filter((d) => d.date >= start && d.date < next);
    if (!span.length) continue;
    const low = span.reduce((a, b) => (b.lowCents < a.lowCents ? b : a), span[0] as PayDateDay);
    months.push({
      start,
      end: iso(dayNum(next) - 1),
      startCents: (span[0] as PayDateDay).startCents,
      low: { date: low.date, cents: low.lowCents },
      cause:
        (byDate.get(low.date) ?? [])
          .filter((i) => i.deltaCents < 0)
          .sort((a, b) => a.deltaCents - b.deltaCents)[0]?.name ?? null,
      overdrawn: overdrawn.filter((i) => i.date >= start && i.date < next).length,
      billsBelow: bills.filter((i) => i.date >= start && i.date < next),
      daysBelowZero: span.filter((d) => d.lowCents < 0).length,
    });
  }
  const lowDay = days.reduce((a, b) => (b.lowCents < a.lowCents ? b : a), days[0] as PayDateDay);
  return {
    items,
    days,
    months,
    overdrawn,
    daysBelowZero: below,
    low: { date: lowDay.date, cents: lowDay.lowCents },
    shortCentsDays: short,
  };
}

const dom = (d: string) => +d.slice(8, 10);

/** Better is fewer charges below zero, then fewer days below zero, then less time under the cushion. */
function better(a: PayDateRun, b: PayDateRun): boolean {
  if (a.overdrawn.length !== b.overdrawn.length) return a.overdrawn.length < b.overdrawn.length;
  if (a.daysBelowZero !== b.daysBelowZero) return a.daysBelowZero < b.daysBelowZero;
  return a.shortCentsDays < b.shortCentsDays;
}

/**
 * A plan for each personal spending account where a bill, subscription, card
 * payment or transfer comes out below zero in the forecast (made with
 * horizonDays = payDateHorizon(asOf)). `repeats` says whether it happens in
 * two or more of the months; only then are new dates looked for (a one-off is
 * the move plan's job). Usual spending alone going under zero is left to the
 * safe-to-spend figure: there is no date to change.
 */
export function planPaymentDates(
  cash: CashForecast,
  o: {
    classified: Classified[];
    overdraftFeeCents: number | null;
    /** Series keys whose date the user said cannot change. */
    fixed?: Set<string>;
    /** Series keys the user already set a new date for: not suggested again. */
    changed?: Set<string>;
  },
): PayDatePlan[] {
  const fixedKeys = o.fixed ?? new Set<string>();
  const changedKeys = o.changed ?? new Set<string>();
  const asOf = cash.asOf;
  const horizon = cash.horizonDays;
  const end = iso(dayNum(asOf) + horizon - 1);
  const countEnd = payDateEnd(asOf);
  const leadDate = iso(dayNum(asOf) + LEAD_DAYS);
  const plans: PayDatePlan[] = [];
  for (const f of cash.accounts) {
    if (f.role !== "spending") continue;
    const run = (items: CashFlowItem[]) =>
      runPayDates(f.startCents, items, {
        asOf,
        horizon,
        countEnd,
        paceDailyCents: f.paceDailyCents,
        cushionCents: cash.cushionCents,
      });
    const before = run(f.items);
    const monthsBelow = before.months.filter((m) => m.billsBelow.length > 0).length;
    if (!monthsBelow) continue;
    const repeats = monthsBelow >= 2;

    // The monthly charges that are not pay, one entry per series.
    const series = new Map<string, CashFlowItem[]>();
    for (const i of f.items) {
      if (i.deltaCents >= 0 || i.moveId || i.cadence !== "monthly" || !MOVABLE.has(i.kind)) continue;
      const list = series.get(i.seriesKey) ?? [];
      list.push(i);
      series.set(i.seriesKey, list);
    }
    const fixed: FixedDate[] = [];
    const movable = new Map<string, CashFlowItem[]>();
    for (const [key, list] of series) {
      if (changedKeys.has(key)) continue;
      const first = list.find((i) => !i.late) ?? (list[0] as CashFlowItem);
      if (fixedKeys.has(key))
        fixed.push({
          seriesKey: key,
          name: first.name,
          amountCents: -first.deltaCents,
          day: dom(first.shiftedFrom ?? first.date),
        });
      else movable.set(key, list);
    }

    // Greedy: the one new day that helps most, up to MAX_CHANGES times.
    const chosen = new Map<string, number>();
    const itemsWith = (plan: Map<string, number>) => {
      const out: CashFlowItem[] = [];
      for (const i of f.items) if (!plan.has(i.seriesKey)) out.push(i);
      for (const [key, day] of plan)
        out.push(...shiftSeries(movable.get(key) as CashFlowItem[], day, { from: leadDate, end }));
      return out.sort((a, b) => a.date.localeCompare(b.date) || a.deltaCents - b.deltaCents);
    };
    let best = before;
    if (repeats)
      while (chosen.size < MAX_CHANGES) {
        let pick: { key: string; day: number; run: PayDateRun; shift: number } | null = null;
        for (const [key, list] of movable) {
          if (chosen.has(key)) continue;
          const now = dom(list.find((i) => !i.late)?.date ?? (list[0] as CashFlowItem).date);
          for (let day = 1; day <= LAST_DAY; day++) {
            if (day === now) continue;
            const r = run(itemsWith(new Map([...chosen, [key, day]])));
            const shift = Math.min(Math.abs(day - now), 31 - Math.abs(day - now));
            if (!pick || better(r, pick.run) || (!better(pick.run, r) && shift < pick.shift))
              pick = { key, day, run: r, shift };
          }
        }
        if (!pick || pick.run.overdrawn.length >= best.overdrawn.length) break;
        chosen.set(pick.key, pick.day);
        best = pick.run;
      }

    const changes: PayDateChange[] = [...chosen].map(([key, day]) => {
      const list = movable.get(key) as CashFlowItem[];
      const first = list.find((i) => !i.late) ?? (list[0] as CashFlowItem);
      const moved = best.items.filter(
        (i) => i.seriesKey === key && i.shiftedFrom && (i.shiftedFrom as string) <= countEnd,
      );
      const firstNew = moved[0]?.date ?? first.date;
      // Pay on the same day comes in after the day's money out, so it is the pay before.
      const pay = best.items
        .filter((i) => i.deltaCents > 0 && i.kind === "income" && i.date < firstNew)
        .at(-1);
      return {
        seriesKey: key,
        name: first.name,
        kind: first.kind,
        amountCents: -first.deltaCents,
        fromDay: dom(first.date),
        toDay: day,
        dates: moved.map((i) => ({ from: i.shiftedFrom as string, to: i.date })),
        afterPay: pay ? { name: pay.name, date: pay.date } : null,
        sourceIds: first.sourceIds,
        ...(first.scheduledId ? { scheduledId: first.scheduledId } : {}),
      };
    });

    const fee = feeBasis(f.account.id, o.classified, dayNum(asOf), o.overdraftFeeCents);
    const months = before.months.length || 1;
    const inWindow = f.items.filter((i) => i.date <= countEnd);
    const everyMonth = (i: CashFlowItem) => !i.moveId && EVERY_MONTH.has(i.cadence);
    const counted = inWindow.filter(everyMonth);
    const inCents = counted.filter((i) => i.deltaCents > 0).reduce((s, i) => s + i.deltaCents, 0);
    const billsCents = counted.filter((i) => i.deltaCents < 0).reduce((s, i) => s - i.deltaCents, 0);
    plans.push({
      accountId: f.account.id,
      startCents: f.startCents,
      paceDailyCents: f.paceDailyCents,
      cushionCents: cash.cushionCents,
      repeats,
      before,
      after: best,
      changes,
      fixed,
      fee,
      feesAvoidedCents: Math.max(0, before.overdrawn.length - best.overdrawn.length) * fee.perItemCents,
      monthly: {
        inCents: Math.round(inCents / months),
        billsCents: Math.round(billsCents / months),
        spendingCents: Math.round((f.paceDailyCents * before.days.length) / months),
        notMonthly: inWindow
          .filter((i) => !everyMonth(i))
          .map((i) => ({ name: i.name, date: i.date, cents: i.deltaCents })),
      },
      leadDate,
    });
  }
  return plans;
}
