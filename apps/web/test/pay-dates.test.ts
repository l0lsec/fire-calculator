// Payment dates: every figure on the plan adds up, a new date you set up is
// counted (and Undo takes it out), and a date you say cannot change is left
// out of the plan.
import { createHouseholdForUser, createPerson, listAccounts, scopeFor } from "@fire/db";
import { generateKeySpec, loadKeyring } from "@fire/db/crypto";
import { createTestDb, type TestDb } from "@fire/db/testing";
import { PlaidClient } from "@fire/plaid";
import { FakePlaid, FIXTURE_AS_OF } from "@fire/plaid/fake";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Breakdown, evaluateStep } from "../src/lib/breakdown";
import {
  addBill,
  fixDate,
  loadInsights,
  ordinal,
  recordDateChange,
  removeDateChange,
  restoreDateChange,
} from "../src/server/insights";
import {
  payDateAfterBreakdown,
  payDateFeesBreakdown,
  payDateMonthBreakdown,
  payDateMonthlyBreakdown,
} from "../src/server/insights/pay-dates";
import type { PlaidDeps } from "../src/server/plaid/config";
import { exchangePublicToken } from "../src/server/plaid/link";

let t: TestDb;
let deps: PlaidDeps;
let fake: FakePlaid;
const pinned = process.env.FIRE_AS_OF;

beforeAll(async () => {
  process.env.FIRE_AS_OF = FIXTURE_AS_OF;
  t = await createTestDb();
  fake = new FakePlaid();
  deps = {
    plaid: new PlaidClient({
      clientId: fake.clientId,
      secret: fake.secret,
      env: "sandbox",
      baseUrl: "http://fake",
      fetch: fake.fetch,
      sleep: async () => {},
    }),
    ring: await loadKeyring(generateKeySpec(1)),
    webhookUrl: null,
  };
});
afterAll(async () => {
  if (pinned === undefined) delete process.env.FIRE_AS_OF;
  else process.env.FIRE_AS_OF = pinned;
  await t.close();
});

function expectAddsUp(b: Breakdown) {
  for (const s of b.steps) expect(evaluateStep(s)).toBeCloseTo(s.total.value, 2);
}
const totalOf = (b: Breakdown, testId: string) => b.steps.find((s) => s.total.testId === testId)?.total.value;

/** The fixture household with a $9,000 car loan on the 12th, before the pay on the 13th. */
async function tightHousehold() {
  const ctx = { db: t.db, scope: scopeFor(await createHouseholdForUser(t.db, crypto.randomUUID(), "H")) };
  await createPerson(ctx.db, ctx.scope, { name: "Alex", birthMonth: 2026 * 12 + 10 - 40 * 12 });
  await exchangePublicToken(ctx, deps, fake.createPublicToken(), { id: "ins_fixture", name: "Fixture Bank" });
  const chk = (await listAccounts(ctx.db, ctx.scope)).find((a) => a.subtype === "checking");
  if (!chk) throw new Error("no checking");
  const added = await addBill(ctx, {
    name: "Car loan",
    amount: "9,000",
    cadence: "monthly",
    nextDate: "2026-12-12",
    accountId: chk.id,
  });
  expect(added.ok).toBe(true);
  return { ctx, chk };
}

describe("ordinal", () => {
  it("says the day of the month", () => {
    expect([1, 2, 3, 4, 11, 12, 13, 21, 22, 23, 28].map(ordinal)).toEqual([
      "1st",
      "2nd",
      "3rd",
      "4th",
      "11th",
      "12th",
      "13th",
      "21st",
      "22nd",
      "23rd",
      "28th",
    ]);
  });
});

describe("a plan for payment dates", () => {
  it("finds the shortfall in every month, and every figure adds up", async () => {
    const { ctx, chk } = await tightHousehold();
    const ins = await loadInsights(ctx);
    const plan = ins.payDates.plans.find((p) => p.accountId === chk.id);
    if (!plan) throw new Error("no plan");
    expect(plan.repeats).toBe(true);
    expect(plan.changes.length).toBeGreaterThan(0);
    expect(plan.after.overdrawn.length).toBeLessThan(plan.before.overdrawn.length);
    // The car loan, due the day before the pay on the 13th, moves later in the month.
    const car = plan.changes.find((c) => c.name === "Car loan");
    expect(car?.fromDay).toBe(12);
    expect(car?.afterPay && car.dates[0] && car.afterPay.date < car.dates[0].to).toBe(true);

    const chargesFor = (ids: string[]) => ins.charges.byIds(ids);
    plan.before.months.forEach((m, k) => {
      const b = payDateMonthBreakdown(plan, k, "Checking", chargesFor);
      expectAddsUp(b);
      expect(totalOf(b, "pay-month-total")).toBeCloseTo(m.low.cents / 100, 2);
      // Each month's walk starts where the month before ends.
      expect(b.steps.at(-1)?.lines[0]?.value).toBeCloseTo(m.startCents / 100, 2);
    });
    const after = payDateAfterBreakdown(plan, "Checking", chargesFor);
    expectAddsUp(after);
    expect(totalOf(after, "pay-after-total")).toBeCloseTo(
      (plan.after.months.at(-1)?.low.cents ?? 0) / 100,
      2,
    );
    // The predicted bills open the past charges they come from.
    expect(after.steps.some((s) => s.lines.some((l) => l.charges?.length))).toBe(true);
    const fees = payDateFeesBreakdown(plan, "Checking", chargesFor);
    expectAddsUp(fees);
    expect(totalOf(fees, "pay-fees-total")).toBeCloseTo(plan.feesAvoidedCents / 100, 2);
    expect(totalOf(fees, "pay-fees-before")).toBe(plan.before.overdrawn.length);
    const monthly = payDateMonthlyBreakdown(plan, "Checking");
    expectAddsUp(monthly);
    // $9,000 a month more than the fixture's bills: more goes out than comes in.
    expect(totalOf(monthly, "pay-monthly-total")).toBeLessThan(0);
  });

  it("counts a new date you set up, and Undo takes it out", async () => {
    const { ctx, chk } = await tightHousehold();
    const plan = (await loadInsights(ctx)).payDates.plans.find((p) => p.accountId === chk.id);
    const car = plan?.changes.find((c) => c.name === "Car loan");
    if (!plan || !car) throw new Error("no car loan change");
    const first = car.dates[0]?.to as string;

    const r = await recordDateChange(ctx, { seriesKey: car.seriesKey, day: String(car.toDay) });
    if (!r.ok) throw new Error(r.error);
    const ins = await loadInsights(ctx);
    const left = ins.payDates.plans.find((p) => p.accountId === chk.id)?.before.overdrawn.length ?? 0;
    const fewer = plan.before.overdrawn.length - left;
    expect(fewer).toBeGreaterThan(0);
    const usd = (c: number) => (c / 100).toLocaleString("en-US", { style: "currency", currency: "USD" });
    const day = new Date(`${first}T12:00:00Z`).toLocaleDateString("en-US", {
      month: "short",
      day: "numeric",
    });
    expect(r.data?.message).toBe(
      `Counted Car loan on the ${ordinal(car.toDay)}, starting ${day}. ${fewer} fewer charges come out below $0 in the next 3 months, about ${usd(fewer * plan.fee.perItemCents)} in fees.`,
    );
    // The forecast now has the car loan on its new day; a bill you added keeps it until you remove it.
    const loan = ins.cash.accounts.flatMap((f) => f.items).filter((i) => i.seriesKey === car.seriesKey);
    expect(loan.map((i) => i.date)).toContain(first);
    expect(loan.every((i) => i.date !== "2026-12-12")).toBe(true);
    const recorded = ins.payDates.changes.find((c) => c.seriesKey === car.seriesKey);
    expect(recorded).toMatchObject({ day: car.toDay, applied: true, seenOn: null, name: "Car loan" });
    // It is no longer suggested.
    expect(ins.payDates.plans.flatMap((p) => p.changes).some((c) => c.seriesKey === car.seriesKey)).toBe(
      false,
    );

    const undo = r.data?.undo as Record<string, string>;
    const removed = await removeDateChange(ctx, undo.key as string);
    expect(removed.ok).toBe(true);
    const back = await loadInsights(ctx);
    expect(back.payDates.changes.some((c) => c.seriesKey === car.seriesKey)).toBe(false);
    expect(
      back.cash.accounts
        .flatMap((f) => f.items)
        .some((i) => i.seriesKey === car.seriesKey && i.date === "2026-12-12"),
    ).toBe(true);
    // Undo of Remove counts it again.
    expect((await restoreDateChange(ctx, undo.key as string)).ok).toBe(true);
    expect((await loadInsights(ctx)).payDates.changes.some((c) => c.seriesKey === car.seriesKey)).toBe(true);
  });

  it("leaves out a date you say cannot change, and Undo lets it move again", async () => {
    const { ctx, chk } = await tightHousehold();
    const plan = (await loadInsights(ctx)).payDates.plans.find((p) => p.accountId === chk.id);
    const car = plan?.changes.find((c) => c.name === "Car loan");
    if (!car) throw new Error("no car loan change");
    const r = await fixDate(ctx, { seriesKey: car.seriesKey, fixed: "true", name: "Car loan" });
    if (!r.ok) throw new Error(r.error);
    expect(r.data?.message).toBe(
      "Kept Car loan on its date. The other dates are worked out again without it.",
    );
    const fixed = (await loadInsights(ctx)).payDates.plans.find((p) => p.accountId === chk.id);
    expect(fixed?.fixed.map((f) => [f.name, f.day])).toEqual([["Car loan", 12]]);
    expect(fixed?.changes.some((c) => c.seriesKey === car.seriesKey)).toBe(false);
    const undone = await fixDate(ctx, r.data?.undo as Record<string, string>);
    expect(undone.ok).toBe(true);
    const again = (await loadInsights(ctx)).payDates.plans.find((p) => p.accountId === chk.id);
    expect(again?.fixed).toEqual([]);
    expect(again?.changes.some((c) => c.seriesKey === car.seriesKey)).toBe(true);
  });

  it("refuses a date the plan no longer suggests", async () => {
    const { ctx } = await tightHousehold();
    expect(await recordDateChange(ctx, { seriesKey: "out:nobody|monthly", day: "9" })).toEqual({
      ok: false,
      error: "That date is no longer suggested; reload the page.",
    });
    expect(await removeDateChange(ctx, "hide-recurring:netflix")).toEqual({
      ok: false,
      error: "That date change is gone; reload the page.",
    });
  });
});
