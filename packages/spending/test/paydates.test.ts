// Payment dates: every expected figure below is worked out by hand from the
// history in `household()`, not read back from the code.
import { describe, expect, it } from "vitest";
import {
  type CashAccount,
  type CashFlowItem,
  type Classified,
  forecastCash,
  nearestDay,
  payDateEnd,
  payDateHorizon,
  planPaymentDates,
  runPayDates,
  shiftSeries,
  type TxClass,
} from "../src";

const AS_OF = "2026-11-26";
let n = 0;

function c(date: string, cents: number, name: string, cls: TxClass, detailed: string): Classified {
  return {
    tx: {
      id: `t${++n}`,
      accountId: "chk",
      date,
      amountCents: cents,
      name,
      merchant: null,
      pfcPrimary: detailed.split("_").slice(0, 2).join("_"),
      pfcDetailed: detailed,
      pending: false,
    },
    class: cls,
    essential: false,
    category: detailed,
    reason: "test",
    flags: [],
    transferPairId: null,
    countedCents: 0,
  };
}

/**
 * $200 in checking. Pay of $2,000 on the 15th, but rent ($800, the 1st), a
 * card payment ($900, the 10th) and the phone ($100, the 12th) all come out
 * before it, so every month it goes below zero although $200 more comes in
 * than goes out. No other spending, so the usual pace is $0 a day.
 */
function household(extra: Classified[] = []) {
  const cl: Classified[] = [];
  for (const d of ["2026-08-15", "2026-09-15", "2026-10-15", "2026-11-15"])
    cl.push(c(d, -200_000, "ACME CORP DES:PAYROLL", "income", "INCOME_SALARY"));
  for (const d of ["2026-09-01", "2026-10-01", "2026-11-01"])
    cl.push(c(d, 80_000, "LANDLORD LLC", "living_expense", "RENT_AND_UTILITIES_RENT"));
  for (const d of ["2026-08-10", "2026-09-10", "2026-10-10", "2026-11-10"])
    cl.push(c(d, 90_000, "CAPITAL ONE DES:MOBILE PMT", "transfer", "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT"));
  for (const d of ["2026-09-12", "2026-10-12", "2026-11-12"])
    cl.push(c(d, 10_000, "VERIZON WIRELESS", "living_expense", "RENT_AND_UTILITIES_TELEPHONE"));
  const accounts: CashAccount[] = [
    {
      id: "chk",
      name: "Checking",
      mask: "1234",
      type: "depository",
      subtype: "checking",
      business: false,
      balanceCents: 20_000,
    },
  ];
  return { classified: [...cl, ...extra], accounts };
}

function longForecast(h = household(), more: Partial<Parameters<typeof forecastCash>[0]> = {}, asOf = AS_OF) {
  return forecastCash({
    asOf,
    accounts: h.accounts,
    classified: h.classified,
    cushionCents: 10_000,
    horizonDays: payDateHorizon(asOf),
    ...more,
  });
}

describe("nearestDay and shiftSeries", () => {
  it("finds the nearest date with a day of the month, later on a tie", () => {
    expect(nearestDay("2026-12-10", 16)).toBe("2026-12-16");
    // Jan 1: Dec 16 is 16 days back, Jan 16 is 15 ahead.
    expect(nearestDay("2027-01-01", 16)).toBe("2027-01-16");
    // Jan 1: Dec 28 is 4 days back.
    expect(nearestDay("2027-01-01", 28)).toBe("2026-12-28");
    // Feb has 28 days in 2027, so the 31st becomes the 28th.
    expect(nearestDay("2027-02-20", 31)).toBe("2027-02-28");
  });

  const item = (date: string): CashFlowItem => ({
    key: `out:x@${date}`,
    seriesKey: "out:x",
    accountId: "chk",
    name: "X",
    date,
    deltaCents: -1_000,
    kind: "bill",
    cadence: "monthly",
    confidence: "confirmed",
    late: false,
    sourceIds: [],
  });

  it("moves every charge the same way, keeps the ones too soon to change", () => {
    const moved = shiftSeries([item("2026-12-01"), item("2027-01-01"), item("2027-02-01")], 16, {
      from: "2026-12-06",
      end: "2027-02-25",
    });
    expect(moved.map((i) => [i.date, i.shiftedFrom ?? null])).toEqual([
      ["2026-12-01", null],
      ["2027-01-16", "2027-01-01"],
      ["2027-02-16", "2027-02-01"],
    ]);
  });

  it("brings the charge after the window in when the new day is earlier", () => {
    // The 10th to the 3rd: Mar 10 becomes Mar 3, still after the window; Feb 10 becomes Feb 3.
    const moved = shiftSeries([item("2026-12-10"), item("2027-01-10"), item("2027-02-10")], 3, {
      from: "2026-12-06",
      end: "2027-03-05",
    });
    expect(moved.map((i) => i.date)).toEqual(["2026-12-10", "2027-01-03", "2027-02-03", "2027-03-03"]);
  });
});

describe("runPayDates", () => {
  it("still counts a charge moved past the end of the three months", () => {
    const bill = (date: string, shiftedFrom?: string): CashFlowItem => ({
      key: `out:x@${date}`,
      seriesKey: "out:x",
      accountId: "chk",
      name: "X",
      date,
      deltaCents: -5_000,
      kind: "bill",
      cadence: "monthly",
      confidence: "confirmed",
      late: false,
      sourceIds: [],
      ...(shiftedFrom ? { shiftedFrom } : {}),
    });
    const o = {
      asOf: AS_OF,
      horizon: payDateHorizon(AS_OF),
      countEnd: payDateEnd(AS_OF),
      paceDailyCents: 0,
      cushionCents: 0,
    };
    expect(o.countEnd).toBe("2027-02-25");
    // $0 in the account: the Feb 20 bill comes out below zero, and so it does moved to Mar 5.
    expect(runPayDates(0, [bill("2027-02-20")], o).overdrawn).toHaveLength(1);
    expect(runPayDates(0, [bill("2027-03-05", "2027-02-20")], o).overdrawn).toHaveLength(1);
    // A charge first due after the three months is not counted, wherever it lands.
    expect(runPayDates(0, [bill("2027-02-24", "2027-03-03")], o).overdrawn).toHaveLength(0);
  });
});

describe("planPaymentDates", () => {
  it("finds the timing problem in every month and the dates that fix it", () => {
    const cash = longForecast();
    // Nov 26 to Feb 25 is 92 days, and 16 more so a charge moved later stays in the forecast.
    expect(cash.horizonDays).toBe(92 + 16);
    const [plan] = planPaymentDates(cash, { classified: household().classified, overdraftFeeCents: null });
    if (!plan) throw new Error("expected a plan");
    expect(plan.repeats).toBe(true);

    // Before: Dec 1 -600, Dec 10 -1,500, Dec 12 -1,600, then pay; the same in Jan (from $400) and Feb (from $600).
    expect(plan.before.months.map((m) => [m.start, m.end, m.low.date, m.low.cents, m.cause])).toEqual([
      ["2026-11-26", "2026-12-25", "2026-12-12", -160_000, "VERIZON WIRELESS"],
      ["2026-12-26", "2027-01-25", "2027-01-12", -140_000, "VERIZON WIRELESS"],
      ["2027-01-26", "2027-02-25", "2027-02-12", -120_000, "VERIZON WIRELESS"],
    ]);
    expect(plan.before.overdrawn).toHaveLength(9);
    // Dec 1 to 15 each month: on payday the low is after the day's money out, before the pay.
    expect(plan.before.daysBelowZero).toBe(45);

    // Card to the 16th first (6 charges below zero), then rent to the 16th (2), then the phone (1).
    expect(plan.changes.map((ch) => [ch.name, ch.fromDay, ch.toDay])).toEqual([
      ["CAPITAL ONE", 10, 16],
      ["LANDLORD LLC", 1, 16],
      ["VERIZON WIRELESS", 12, 16],
    ]);
    const rent = plan.changes[1];
    // Dec 1 is too soon to change, so only January and February move.
    expect(rent?.dates).toEqual([
      { from: "2027-01-01", to: "2027-01-16" },
      { from: "2027-02-01", to: "2027-02-16" },
    ]);
    expect(rent?.afterPay).toEqual({ name: "ACME CORP", date: "2027-01-15" });
    expect(plan.changes[0]?.afterPay).toEqual({ name: "ACME CORP", date: "2026-12-15" });

    // After: only the Dec 1 rent, too soon to move, still comes out below zero.
    expect(plan.after.overdrawn.map((i) => [i.name, i.date, i.balanceAfterCents])).toEqual([
      ["LANDLORD LLC", "2026-12-01", -60_000],
    ]);
    expect(plan.after.months.map((m) => [m.low.date, m.low.cents])).toEqual([
      ["2026-12-01", -60_000],
      ["2026-12-26", 40_000],
      ["2027-01-26", 60_000],
    ]);
    // Eight fewer charges below zero at a typical $35.
    expect(plan.fee.source).toBe("typical");
    expect(plan.feesAvoidedCents).toBe(8 * 3_500);
    expect(plan.monthly).toEqual({ inCents: 200_000, billsCents: 180_000, spendingCents: 0, notMonthly: [] });
    expect(plan.leadDate).toBe("2026-12-06");
  });

  it("leaves out a date you said cannot change", () => {
    const [plan] = planPaymentDates(longForecast(), {
      classified: household().classified,
      overdraftFeeCents: 2_500,
      fixed: new Set(["out:landlord|monthly"]),
    });
    expect(plan?.fixed).toEqual([
      { seriesKey: "out:landlord|monthly", name: "LANDLORD LLC", amountCents: 80_000, day: 1 },
    ]);
    expect(plan?.changes.map((ch) => ch.name)).not.toContain("LANDLORD LLC");
    // Rent stays on the 1st: Jan 1 and Feb 1 still come out below zero, with Dec 1.
    expect(plan?.after.overdrawn.map((i) => i.date)).toEqual(["2026-12-01", "2027-01-01", "2027-02-01"]);
    expect(plan?.feesAvoidedCents).toBe((9 - 3) * 2_500);
  });

  it("does not move dates for a one-off shortfall", () => {
    // From $1,700: Dec 12 is -$100, then pay leaves $1,900, so Jan 12 is +$100 and Feb 12 +$300.
    const h = household();
    h.accounts[0] = { ...(h.accounts[0] as CashAccount), balanceCents: 170_000 };
    const [plan] = planPaymentDates(longForecast(h), { classified: h.classified, overdraftFeeCents: null });
    expect(plan?.before.months.map((m) => m.low.cents)).toEqual([-10_000, 10_000, 30_000]);
    expect(plan?.repeats).toBe(false);
    expect(plan?.changes).toEqual([]);
  });

  it("has nothing to say when only usual spending takes it below zero", () => {
    // $6 and no bills or pay, like an Apple Cash balance: $10 of meals at a
    // different place every 3 days from Aug 27. The history is older than 90
    // days, so the pace is the last 90 (Aug 28 to Nov 25): the 30 meals from
    // Aug 30, $300, is $3.33 a day, so the balance is under zero by Nov 27.
    // No bill comes out below zero, so there is no date to change.
    const meals: Classified[] = [];
    for (let k = 0; k <= 30; k++) {
      const date = new Date(Date.UTC(2026, 7, 27 + 3 * k)).toISOString().slice(0, 10);
      meals.push(c(date, 1_000, `CAFE NUMBER ${k}`, "living_expense", "FOOD_AND_DRINK_RESTAURANT"));
    }
    const h = {
      classified: meals,
      accounts: [{ ...(household().accounts[0] as CashAccount), balanceCents: 600 }],
    };
    const cash = longForecast(h);
    expect(cash.accounts[0]?.paceDailyCents).toBe(333);
    expect(cash.accounts[0]?.items).toEqual([]);
    expect(planPaymentDates(cash, { classified: h.classified, overdraftFeeCents: null })).toEqual([]);
  });

  it("does not count a charge seen only twice as a bill", () => {
    // $6 and a $15 burger place on Sep 20 and Oct 20: the forecast expects it
    // again on Dec 20 (Nov 20 is more than 5 days gone) and it takes the
    // balance to -$9, but two visits are not a date a biller sets.
    const h = {
      classified: [
        c("2026-09-20", 1_500, "BURGER PLACE", "living_expense", "FOOD_AND_DRINK_FAST_FOOD"),
        c("2026-10-20", 1_500, "BURGER PLACE", "living_expense", "FOOD_AND_DRINK_FAST_FOOD"),
      ],
      accounts: [{ ...(household().accounts[0] as CashAccount), balanceCents: 600 }],
    };
    const cash = longForecast(h);
    const first = cash.accounts[0]?.items[0];
    expect([first?.date, first?.deltaCents, first?.confidence]).toEqual(["2026-12-20", -1_500, "likely"]);
    expect(planPaymentDates(cash, { classified: h.classified, overdraftFeeCents: null })).toEqual([]);
  });

  it("has nothing to say when the account never goes below zero", () => {
    const h = household();
    h.accounts[0] = { ...(h.accounts[0] as CashAccount), balanceCents: 300_000 };
    expect(planPaymentDates(longForecast(h), { classified: h.classified, overdraftFeeCents: null })).toEqual(
      [],
    );
  });
});

describe("recorded date changes in the forecast", () => {
  it("moves the charges to the new day until one comes out on it", () => {
    const cash = longForecast(household(), {
      horizonDays: 30,
      dateChanges: [{ seriesKey: "out:capital one des|monthly", day: 16, since: AS_OF }],
    });
    const card = cash.accounts[0]?.items.filter((i) => i.seriesKey === "out:capital one des|monthly");
    expect(card?.map((i) => [i.date, i.shiftedFrom])).toEqual([["2026-12-16", "2026-12-10"]]);
    expect(cash.dateChanges).toEqual([
      {
        seriesKey: "out:capital one des|monthly",
        day: 16,
        since: AS_OF,
        seenOn: null,
        applied: true,
        accountId: "chk",
        name: "CAPITAL ONE",
      },
    ]);
  });

  it("stops moving them once the bank shows a charge on the new day", () => {
    const later = "2026-12-20";
    const h = household([
      c("2026-12-15", -200_000, "ACME CORP DES:PAYROLL", "income", "INCOME_SALARY"),
      c("2026-12-01", 80_000, "LANDLORD LLC", "living_expense", "RENT_AND_UTILITIES_RENT"),
      c("2026-12-16", 90_000, "CAPITAL ONE DES:MOBILE PMT", "transfer", "LOAN_PAYMENTS_CREDIT_CARD_PAYMENT"),
      c("2026-12-12", 10_000, "VERIZON WIRELESS", "living_expense", "RENT_AND_UTILITIES_TELEPHONE"),
    ]);
    const cash = longForecast(
      h,
      { horizonDays: 30, dateChanges: [{ seriesKey: "out:capital one des|monthly", day: 16, since: AS_OF }] },
      later,
    );
    expect(cash.dateChanges[0]).toMatchObject({ seenOn: "2026-12-16", applied: false });
    const card = cash.accounts[0]?.items.filter((i) => i.seriesKey === "out:capital one des|monthly");
    // The history now repeats on the 16th by itself.
    expect(card?.map((i) => [i.date, i.shiftedFrom ?? null])).toEqual([["2027-01-16", null]]);
  });
});
