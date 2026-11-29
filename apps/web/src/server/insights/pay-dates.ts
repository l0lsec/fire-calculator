// What each payment-date figure is made of: each month's lowest point walked
// from today's balance, item by item, with the usual spending; and the fees
// the new dates avoid, down to the charges that would come out below $0.
import type { CashFlowItem, FeeBasis, PayDatePlan, PayDateRun } from "@fire/spending";
import type { Breakdown, BreakdownLine, BreakdownStep } from "@/lib/breakdown";
import type { Charge } from "@/lib/charges";
import { usdCents } from "@/lib/format";

type ChargesFor = (ids: string[]) => Charge[];

const DAY = 86_400_000;
const dayNum = (d: string) => Date.parse(`${d}T00:00:00Z`) / DAY;
/** "Dec 3" */
const shortDate = (iso: string) =>
  new Date(`${iso}T12:00:00Z`).toLocaleDateString("en-US", {
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
const d = (cents: number) => cents / 100;

function itemLine(i: CashFlowItem, chargesFor: ChargesFor): BreakdownLine {
  const charges = chargesFor(i.sourceIds);
  return {
    op: i.deltaCents < 0 ? "-" : "+",
    label: `${i.name}, ${shortDate(i.date)}`,
    value: Math.abs(d(i.deltaCents)),
    detail: i.shiftedFrom
      ? `moved from ${shortDate(i.shiftedFrom)}`
      : i.scheduledId
        ? "a bill you added"
        : i.moveId
          ? "a move you made"
          : i.late
            ? "was due earlier, so counted today"
            : charges.length
              ? `predicted from ${charges.length} past ${i.deltaCents < 0 ? "charges" : "deposits"}`
              : undefined,
    ...(charges.length ? { charges, chargesIn: i.deltaCents > 0 } : {}),
  };
}

function spendingLine(paceDailyCents: number, days: number, until: string): BreakdownLine {
  return {
    op: "-",
    label: `Usual day-to-day spending, ${days} ${days === 1 ? "day" : "days"}`,
    value: d(paceDailyCents * days),
    detail: `${usdCents(paceDailyCents, { cents: true })} a day until ${until} (the last 90 days, bills left out)`,
  };
}

/**
 * Month by month from today's balance: each month's walk to its lowest point,
 * then the rest of that month into the next one, up to month `upTo`. The low
 * is after a day's money out and before its money in; spending is taken at
 * the end of each day.
 */
export function payDateSteps(
  plan: Pick<PayDatePlan, "startCents" | "paceDailyCents">,
  run: PayDateRun,
  upTo: number,
  chargesFor: ChargesFor,
  testId: string,
): BreakdownStep[] {
  const steps: BreakdownStep[] = [];
  const months = run.months.slice(0, upTo + 1);
  months.forEach((m, k) => {
    const lowNum = dayNum(m.low.date);
    const walk = run.items.filter(
      (i) => i.date >= m.start && (i.date < m.low.date || (i.date === m.low.date && i.deltaCents < 0)),
    );
    const daysBefore = lowNum - dayNum(m.start);
    steps.push({
      title: `${shortDate(m.start)} to ${shortDate(m.end)}: lowest point`,
      lines: [
        {
          op: "+",
          label: `Balance on ${shortDate(m.start)}`,
          value: d(m.startCents),
          detail: k === 0 ? "available balance now" : "where the month before ends, above",
        },
        ...walk.map((i) => itemLine(i, chargesFor)),
        ...(daysBefore > 0 && plan.paceDailyCents > 0
          ? [spendingLine(plan.paceDailyCents, daysBefore, shortDate(m.low.date))]
          : []),
      ],
      total: {
        label: `Lowest point, ${shortDate(m.low.date)}`,
        value: d(m.low.cents),
        ...(k === months.length - 1 ? { testId } : {}),
      },
    });
    const next = run.months[k + 1];
    if (!next || k === months.length - 1) return;
    const rest = run.items.filter(
      (i) => i.date < next.start && (i.date > m.low.date || (i.date === m.low.date && i.deltaCents > 0)),
    );
    const daysAfter = dayNum(next.start) - lowNum;
    steps.push({
      title: `Into ${shortDate(next.start)}`,
      lines: [
        { op: "+", label: `Lowest point, ${shortDate(m.low.date)}`, value: d(m.low.cents) },
        ...rest.map((i) => itemLine(i, chargesFor)),
        ...(plan.paceDailyCents > 0 ? [spendingLine(plan.paceDailyCents, daysAfter, shortDate(m.end))] : []),
      ],
      total: { label: `Balance on ${shortDate(next.start)}`, value: d(next.startCents) },
    });
  });
  return steps;
}

/** One month's lowest point, walked from today's balance. */
export function payDateMonthBreakdown(
  plan: PayDatePlan,
  month: number,
  accountName: string,
  chargesFor: ChargesFor,
): Breakdown {
  const m = plan.before.months[month];
  return {
    id: `pay-month-${plan.accountId}-${month}`,
    title: `${accountName}, lowest point${m ? ` ${shortDate(m.start)} to ${shortDate(m.end)}` : ""}`,
    intro:
      "Your balance now, then every bill and paycheck that repeats in this account's history, in date order, with your usual day-to-day spending, month by month to this month's lowest day.",
    steps: payDateSteps(plan, plan.before, month, chargesFor, "pay-month-total"),
    links: [{ href: "#coming-up", label: "Every bill and paycheck in the next 30 days, below" }],
  };
}

/** The months again with the new dates. */
export function payDateAfterBreakdown(
  plan: PayDatePlan,
  accountName: string,
  chargesFor: ChargesFor,
): Breakdown {
  return {
    id: `pay-after-${plan.accountId}`,
    title: `${accountName} with the new dates`,
    intro: `The same three months with each suggested bill on its new day. Charges before ${shortDate(plan.leadDate)} stay where they are: a new date usually takes a cycle to start.`,
    steps: payDateSteps(plan, plan.after, plan.after.months.length - 1, chargesFor, "pay-after-total"),
    facts: [
      {
        label: "Lowest point with the new dates",
        value: `${usdCents(plan.after.low.cents)} on ${shortDate(plan.after.low.date)}`,
      },
    ],
    links: [{ href: "#cushion", label: "Your cushion and overdraft fee" }],
  };
}

const FEE_FROM: Record<FeeBasis["source"], string> = {
  yours: "the fee you set below",
  history: "what your bank charged you before",
  typical: "a typical bank fee; set your bank's fee below",
};

function overdrawnStep(
  title: string,
  run: PayDateRun,
  chargesFor: ChargesFor,
  testId: string,
): BreakdownStep {
  return {
    title,
    lines: run.overdrawn.map((i) => {
      const charges = chargesFor(i.sourceIds);
      return {
        op: "+" as const,
        label: `${i.name}, ${shortDate(i.date)}`,
        value: 1,
        format: "number" as const,
        detail: `leaves it at ${usdCents(i.balanceAfterCents)}`,
        ...(charges.length ? { charges } : {}),
      };
    }),
    total: { label: "Charges below $0", value: run.overdrawn.length, format: "number", testId },
  };
}

/** The fees the new dates avoid: charges below $0 now, less those left, times the fee. */
export function payDateFeesBreakdown(
  plan: PayDatePlan,
  accountName: string,
  chargesFor: ChargesFor,
): Breakdown {
  const past = plan.fee.source === "history" ? chargesFor(plan.fee.feeIds) : [];
  const fewer = Math.max(0, plan.before.overdrawn.length - plan.after.overdrawn.length);
  return {
    id: `pay-fees-${plan.accountId}`,
    title: `Fees the new dates avoid on ${accountName}`,
    intro:
      "Each charge that would come out while the account is below $0 in the next three months, with your usual spending counted, at most 3 a day (a common bank limit), with today's dates and with the new ones.",
    steps: [
      overdrawnStep("With today's dates", plan.before, chargesFor, "pay-fees-before"),
      overdrawnStep("With the new dates", plan.after, chargesFor, "pay-fees-after"),
      {
        title: "Fees avoided",
        lines: [
          {
            op: "+",
            label: "Charges below $0 with today's dates",
            value: plan.before.overdrawn.length,
            format: "number",
          },
          {
            op: "-",
            label: "Charges below $0 with the new dates",
            value: plan.after.overdrawn.length,
            format: "number",
          },
          {
            op: "×",
            label: "Fee for each one",
            value: d(plan.fee.perItemCents),
            format: "usd",
            detail:
              plan.fee.source === "history"
                ? `the middle of ${past.length} overdraft ${past.length === 1 ? "fee" : "fees"} charged ${plan.fee.ownAccount ? "on this account" : "on your other accounts"} in the last 2 years`
                : FEE_FROM[plan.fee.source],
            ...(past.length ? { charges: past } : {}),
          },
        ],
        total: {
          label: `Fees avoided (${fewer} fewer charges)`,
          value: d(plan.feesAvoidedCents),
          testId: "pay-fees-total",
        },
      },
    ],
    links: [{ href: "#cushion", label: "Your overdraft fee" }],
  };
}

/** A month on average: money in, less bills and usual spending. */
export function payDateMonthlyBreakdown(plan: PayDatePlan, accountName: string): Breakdown {
  const m = plan.monthly;
  return {
    id: `pay-monthly-${plan.accountId}`,
    title: `${accountName}, a month on average`,
    intro:
      "What repeats in and out of this account every month or more often over the next three months, divided by 3. When more goes out than comes in, new dates can spread the bills out but cannot close the gap.",
    steps: [
      {
        lines: [
          { op: "+", label: "Pay and other money that repeats in", value: d(m.inCents) },
          { op: "-", label: "Bills, card payments and transfers out", value: d(m.billsCents) },
          {
            op: "-",
            label: "Usual day-to-day spending",
            value: d(m.spendingCents),
            detail: `${usdCents(plan.paceDailyCents, { cents: true })} a day`,
          },
        ],
        total: {
          label: "Left over each month",
          value: d(m.inCents - m.billsCents - m.spendingCents),
          testId: "pay-monthly-total",
        },
      },
    ],
    ...(m.notMonthly.length
      ? {
          notCounted: m.notMonthly.map((i) => ({
            label: `${i.name}, ${shortDate(i.date)}`,
            value: Math.abs(d(i.cents)),
            reason: "does not come every month",
          })),
        }
      : {}),
    links: [
      { href: "#coming-up", label: "Every bill and paycheck, below" },
      { href: "/spending", label: "Spending" },
    ],
  };
}
