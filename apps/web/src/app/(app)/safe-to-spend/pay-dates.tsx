// Payment dates: when a checking account goes below $0 month after month
// because bills come out before the pay that covers them, the bills to ask
// about, their new days, what that changes and the fees it avoids, and the
// new dates the user has set up. Shown on Safe to spend.

import { DATE_CHANGE_DAYS, type PayDatePlan } from "@fire/spending";
import { ButtonForm } from "@/components/action-form";
import { DrillButton, DrillTiles } from "@/components/breakdown";
import { ChargeList } from "@/components/charges";
import { Notice } from "@/components/ui";
import type { Charge } from "@/lib/charges";
import { usdCents } from "@/lib/format";
import { type Insights, ordinal } from "@/server/insights";
import {
  payDateAfterBreakdown,
  payDateFeesBreakdown,
  payDateMonthBreakdown,
  payDateMonthlyBreakdown,
} from "@/server/insights/pay-dates";
import {
  fixDateAction,
  recordDateChangeAction,
  removeDateChangeAction,
  restoreDateChangeAction,
} from "./actions";

/** "Dec 3" */
const short = (iso: string) =>
  new Date(`${iso}T12:00:00`).toLocaleDateString("en-US", { month: "short", day: "numeric" });
const DAY = 86_400_000;
const between = (a: string, b: string) => Math.round((Date.parse(b) - Date.parse(a)) / DAY);
const charges = (n: number) => `${n} ${n === 1 ? "charge" : "charges"}`;

function Plan({
  plan,
  name,
  chargesFor,
  primary,
  hasMove,
}: {
  plan: PayDatePlan;
  name: string;
  chargesFor: (ids: string[]) => Charge[];
  primary: boolean;
  hasMove: boolean;
}) {
  const below = plan.before.months.filter((m) => m.billsBelow.length > 0);
  const net = plan.monthly.inCents - plan.monthly.billsCents - plan.monthly.spendingCents;
  const fewer = Math.max(0, plan.before.overdrawn.length - plan.after.overdrawn.length);
  const left = plan.after.overdrawn;
  const leftSoon = left.length > 0 && left.every((i) => i.date < plan.leadDate);

  if (!plan.repeats) {
    const m = below[0];
    const bill = m?.billsBelow[0];
    return (
      <p className="text-sm text-ink-2" data-testid="pay-dates-once">
        {bill
          ? `${bill.name} comes out on ${short(bill.date)} with ${name} below $0`
          : `${name} goes below $0`}
        {plan.paceDailyCents > 0 ? " once your usual spending from it is counted" : ""}, but only from{" "}
        {m ? `${short(m.start)} to ${short(m.end)}` : "now"}, not in the months after, so its payment dates
        can stay as they are.{" "}
        {hasMove ? (
          <a href="#moves" className="font-medium text-accent underline">
            The move above covers it.
          </a>
        ) : (
          "Hold off on spending from it until money comes in."
        )}
      </p>
    );
  }

  return (
    <div className="flex flex-col gap-4" data-testid="pay-date-plan">
      <div className="flex flex-col gap-1">
        <p className="font-medium">
          {name} has bills come out below $0 in {below.length} of the next {plan.before.months.length} months
        </p>
        <p className="text-sm text-ink-2">
          Bills come out before the pay that covers them, so it happens again each month
          {plan.paceDailyCents > 0
            ? `, counting your usual spending from it (${usdCents(plan.paceDailyCents)} a day)`
            : ""}
          . Lowest point each month:
        </p>
      </div>
      <DrillTiles
        tiles={plan.before.months.map((m, k) => ({
          id: `pay-month-${plan.accountId}-${k}`,
          label: `${short(m.start)} to ${short(m.end)}`,
          figure: <span className={m.low.cents < 0 ? "text-bad" : ""}>{usdCents(m.low.cents)}</span>,
          sub: `${short(m.low.date)}${m.cause ? `, when ${m.cause} comes out` : ""}`,
          testId: `pay-month-low-${k}`,
          breakdown: payDateMonthBreakdown(plan, k, name, chargesFor),
        }))}
      />

      {plan.changes.length ? (
        <div className="flex flex-col gap-3">
          <p className="text-sm font-medium">
            Ask for {plan.changes.length === 1 ? "this new payment date" : "these new payment dates"}
          </p>
          <ol className="flex flex-col gap-4">
            {plan.changes.map((ch, k) => {
              const first = ch.dates[0]?.to;
              const gap = ch.afterPay && first ? between(ch.afterPay.date, first) : null;
              const stays = plan.before.items.filter(
                (i) => i.seriesKey === ch.seriesKey && i.date < plan.leadDate,
              );
              const past = chargesFor(ch.sourceIds);
              return (
                <li key={ch.seriesKey} className="flex flex-col gap-2" data-testid="pay-date-change">
                  <p className="text-sm">
                    <span className="font-medium">{ch.name}</span>,{" "}
                    <span className="num">{usdCents(ch.amountCents, { cents: true })}</span>: from the{" "}
                    {ordinal(ch.fromDay)} to the <span className="font-medium">{ordinal(ch.toDay)}</span>
                  </p>
                  <p className="text-sm text-ink-2">
                    {ch.afterPay && gap !== null && gap <= 7
                      ? `That is ${gap === 1 ? "the day" : `${gap} days`} after your ${ch.afterPay.name} pay on ${short(ch.afterPay.date)}. `
                      : ""}
                    {first ? `First charge on the new date: ${short(first)}.` : ""}
                    {stays.length
                      ? ` ${short((stays[0] as (typeof stays)[number]).date)} stays as it is: too soon to change.`
                      : ""}
                  </p>
                  {past.length ? (
                    <ChargeList
                      charges={past}
                      testId="pay-date-charges"
                      label={`Comes out on the ${ordinal(ch.fromDay)} now: see the ${charges(past.length)}`}
                    />
                  ) : null}
                  <span className="flex flex-wrap items-center gap-2">
                    <ButtonForm
                      action={recordDateChangeAction}
                      label="I changed it"
                      variant={primary && k === 0 ? "primary" : "secondary"}
                      hidden={{ seriesKey: ch.seriesKey, day: String(ch.toDay) }}
                      undo={removeDateChangeAction}
                      testId="pay-date-record"
                    />
                    <ButtonForm
                      action={fixDateAction}
                      label="Can't change this date"
                      hidden={{ seriesKey: ch.seriesKey, fixed: "true", name: ch.name }}
                      undo={fixDateAction}
                      testId="pay-date-fixed"
                    />
                  </span>
                </li>
              );
            })}
          </ol>

          <div className="flex flex-col gap-2 text-sm text-ink-2" data-testid="pay-dates-result">
            <p>
              {left.length === 0
                ? `With the new dates ${name} stays above $0: lowest point ${usdCents(plan.after.low.cents)} on ${short(plan.after.low.date)}.`
                : `With the new dates, ${charges(left.length)} still ${left.length === 1 ? "comes" : "come"} out below $0${leftSoon ? ` before ${short(plan.leadDate)}, too soon to change.` : "."}`}
              {leftSoon && hasMove ? (
                <>
                  {" "}
                  <a href="#moves" className="font-medium text-accent underline">
                    The move above covers {left.length === 1 ? "it" : "them"}.
                  </a>
                </>
              ) : null}
              {left.length === 0 && plan.after.low.cents < plan.cushionCents
                ? ` That is under your ${usdCents(plan.cushionCents)} cushion, so keep spending light before payday.`
                : ""}
            </p>
            {fewer > 0 ? (
              <p data-testid="pay-dates-fees">
                Avoids about{" "}
                <span className="num font-medium text-accent">{usdCents(plan.feesAvoidedCents)}</span> in fees
                over the next 3 months: {fewer} fewer {fewer === 1 ? "charge" : "charges"} below $0 at{" "}
                {usdCents(plan.fee.perItemCents, { cents: true })} each.
              </p>
            ) : null}
            <div className="flex flex-wrap gap-x-4">
              <DrillButton
                breakdown={payDateAfterBreakdown(plan, name, chargesFor)}
                label="How the new dates are worked out"
                testId="pay-dates-after-drill"
              />
              {fewer > 0 ? (
                <DrillButton
                  breakdown={payDateFeesBreakdown(plan, name, chargesFor)}
                  label="How the fees are worked out"
                  testId="pay-dates-fees-drill"
                />
              ) : null}
            </div>
          </div>
        </div>
      ) : (
        <Notice tone="warn">
          {plan.fixed.length
            ? "No new date for the bills that can move would help, and you said the others cannot change."
            : "No new date would help: the money that comes in is not enough for the bills that come out."}
        </Notice>
      )}

      {net < 0 ? (
        <div className="flex flex-col gap-1" data-testid="pay-dates-gap">
          <Notice tone="warn">
            About {usdCents(-net)} more goes out of {name} than comes in each month, so new dates can spread
            the bills out but not close that gap. Cutting a bill or day-to-day spending is what closes it.
          </Notice>
          <DrillButton breakdown={payDateMonthlyBreakdown(plan, name)} testId="pay-dates-gap-drill" />
        </div>
      ) : null}

      {plan.fixed.length ? (
        <div>
          <p className="mb-1 text-xs font-medium text-ink-3">Left on their dates, as you said</p>
          <ul className="divide-y divide-line">
            {plan.fixed.map((f) => (
              <li
                key={f.seriesKey}
                className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm"
              >
                <span>
                  {f.name}, <span className="num">{usdCents(f.amountCents, { cents: true })}</span> on the{" "}
                  {ordinal(f.day)}
                </span>
                <ButtonForm
                  action={fixDateAction}
                  label="Let it move"
                  hidden={{ seriesKey: f.seriesKey, fixed: "false", name: f.name }}
                  undo={fixDateAction}
                  testId="pay-date-unfix"
                />
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}

export function PayDates({
  payDates,
  nameOf,
  chargesFor,
  movedAccounts,
}: {
  payDates: Insights["payDates"];
  nameOf: (id: string) => string;
  chargesFor: (ids: string[]) => Charge[];
  /** Accounts that have a move plan above. */
  movedAccounts: Set<string>;
}) {
  const recorded = payDates.changes.filter((c) => c.key && (c.applied || c.seenOn || c.name));
  const anyChange = payDates.plans.some((p) => p.repeats && p.changes.length);
  return (
    <div className="flex flex-col gap-5">
      {payDates.plans.length ? (
        payDates.plans.map((p, k) => (
          <Plan
            key={p.accountId}
            plan={p}
            name={nameOf(p.accountId)}
            chargesFor={chargesFor}
            primary={k === payDates.plans.findIndex((x) => x.repeats && x.changes.length)}
            hasMove={movedAccounts.has(p.accountId)}
          />
        ))
      ) : (
        <p className="text-sm text-ink-2" data-testid="pay-dates-ok">
          Your bills and pay line up: no bill comes out of a checking account while it is below $0 in the next
          3 months, counting your usual spending.
        </p>
      )}

      {recorded.length ? (
        <div>
          <p className="mb-1 text-xs font-medium text-ink-3">Your new payment dates</p>
          <ul className="divide-y divide-line" data-testid="pay-date-list">
            {recorded.map((c) => (
              <li key={c.key} className="flex flex-wrap items-center justify-between gap-2 py-2 text-sm">
                <span className="min-w-0">
                  <span className="font-medium">{c.name ?? "A bill"}</span> on the {ordinal(c.day)}
                  {c.accountId ? `, from ${nameOf(c.accountId)}` : ""}{" "}
                  <span className="text-xs text-ink-3">
                    {c.seenOn
                      ? `· first charge on it ${short(c.seenOn)}`
                      : c.applied
                        ? "· counted on the new date until the first charge shows up"
                        : `· no charge on it in ${DATE_CHANGE_DAYS} days, so your bank's dates are used`}
                  </span>
                </span>
                <ButtonForm
                  action={removeDateChangeAction}
                  label="Remove"
                  hidden={{ key: c.key }}
                  undo={restoreDateChangeAction}
                  testId="pay-date-remove"
                />
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {anyChange ? (
        <p className="text-xs text-ink-3">
          Ask each company (online or by phone) to move the due date itself, which avoids a late fee. Tap I
          changed it once they confirm: the forecast then counts the new date until the first charge shows up
          on it.
        </p>
      ) : null}
    </div>
  );
}
