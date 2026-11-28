// Leaving the business out of the FI number: personal spending is what retirement
// needs, the business's yearly profit or loss still counts while working, and every
// figure on the spending drill-down still adds up to what the plan uses.
import { createHouseholdForUser, createPerson, getSpendingProfile, listAccounts, scopeFor } from "@fire/db";
import { generateKeySpec, loadKeyring } from "@fire/db/crypto";
import { createTestDb, type TestDb } from "@fire/db/testing";
import { PlaidClient } from "@fire/plaid";
import { FakePlaid, FIXTURE_AS_OF } from "@fire/plaid/fake";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { evaluateStep } from "../src/lib/breakdown";
import { chargesTotal } from "../src/lib/charges";
import { dashboardModel } from "../src/server/dashboard";
import { exportHousehold } from "../src/server/export";
import type { PlaidDeps } from "../src/server/plaid/config";
import { exchangePublicToken } from "../src/server/plaid/link";
import {
  BUSINESS_LOSS_ID,
  BUSINESS_PROFIT_ID,
  businessSplit,
  MEASURED_INCOME_ID,
  planForScenario,
} from "../src/server/snapshot";
import { setAccountBusiness, setExcludeBusiness } from "../src/server/spending";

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

/** A connected household whose checking account is its business account. */
async function businessHousehold() {
  const ctx = { db: t.db, scope: scopeFor(await createHouseholdForUser(t.db, crypto.randomUUID(), "H")) };
  await createPerson(ctx.db, ctx.scope, { name: "Alex", birthMonth: 2026 * 12 + 10 - 35 * 12 });
  await exchangePublicToken(ctx, deps, fake.createPublicToken(), { id: "ins_fixture", name: "Fixture Bank" });
  const accounts = await listAccounts(ctx.db, ctx.scope);
  const chk = accounts.find((a) => a.subtype === "checking") as (typeof accounts)[number];
  expect((await setAccountBusiness(ctx, chk.id, true)).ok).toBe(true);
  return ctx;
}

describe("leaving the business out of the FI number", () => {
  it("counts personal spending for retirement and the business's profit or loss only while working", async () => {
    const ctx = await businessHousehold();
    const before = await planForScenario(ctx, null, FIXTURE_AS_OF);
    const d = before.data.derivedSpending;
    expect(d && d.businessCents > 0).toBe(true);
    if (!d || !before.input) throw new Error("plan did not run");
    // Off by default: everything counts, as before.
    expect((await getSpendingProfile(ctx.db, ctx.scope))?.excludeBusiness).toBe(false);
    expect(businessSplit(before.data)).toBeNull();
    expect(before.input.spending.currentAnnual).toBeCloseTo(d.livingCents / 100, 2);

    const r = await setExcludeBusiness(ctx, true);
    expect(r).toMatchObject({ ok: true, data: { undo: { exclude: "false" } } });
    const after = await planForScenario(ctx, null, FIXTURE_AS_OF);
    const biz = businessSplit(after.data);
    if (!biz || !after.input) throw new Error("business split missing");

    // Worked by hand from the measured figures.
    const costs = d.businessCents / 100;
    const income = d.businessIncomeCents / 100;
    expect(biz).toMatchObject({ costs, income });
    expect(biz.net).toBeCloseTo(income - costs, 2);
    expect(biz.personal).toBeCloseTo((d.livingCents - d.businessCents) / 100, 2);
    const loss = Math.max(0, costs - income);
    expect(after.input.spending.currentAnnual).toBeCloseTo(biz.personal + loss, 2);
    expect(after.input.spending.currentEssentialAnnual).toBeCloseTo(
      (d.livingEssentialCents - d.businessEssentialCents) / 100,
      2,
    );

    // Pay: personal deposits only; a profit is its own working-years line, a loss ends at retirement.
    const pay = after.input.income.find((s) => s.id === MEASURED_INCOME_ID);
    expect(pay?.monthly).toBeCloseTo((d.incomeCents - d.businessIncomeCents) / 1200, 2);
    const profit = after.input.income.find((s) => s.id === BUSINESS_PROFIT_ID);
    const stops = after.input.spending.retirementAdjustments.find((a) => a.id === BUSINESS_LOSS_ID);
    if (biz.net > 0) {
      expect(profit).toMatchObject({ phase: "working" });
      expect(profit?.monthly).toBeCloseTo(biz.net / 12, 2);
      expect(stops).toBeUndefined();
    } else {
      expect(profit).toBeUndefined();
      expect(stops?.annual).toBeCloseTo(biz.net, 2);
    }

    // Retirement needs only personal spending, so the FI number is lower.
    const fiBefore = dashboardModel(before).headline?.spendingPart ?? 0;
    const fiAfter = dashboardModel(after).headline?.spendingPart ?? 0;
    expect(fiAfter).toBeLessThan(fiBefore);

    // The export carries the same income the plan uses.
    const ex = await exportHousehold(ctx, FIXTURE_AS_OF);
    const exPay = ex.income.find((i) => i.name === "Take-home pay (measured)");
    expect(exPay?.monthlyCents).toBe(Math.round((d.incomeCents - d.businessIncomeCents) / 12));

    // Undo: turning it back off restores the plan exactly.
    await setExcludeBusiness(ctx, false);
    const back = await planForScenario(ctx, null, FIXTURE_AS_OF);
    expect(back.input?.spending.currentAnnual).toBeCloseTo(before.input.spending.currentAnnual, 2);
    expect(back.input?.income.map((s) => s.id)).toEqual(before.input.income.map((s) => s.id));
  });

  it("the spending drill-down adds up and its personal line opens only personal charges", async () => {
    const ctx = await businessHousehold();
    await setExcludeBusiness(ctx, true);
    const plan = await planForScenario(ctx, null, FIXTURE_AS_OF);
    const biz = businessSplit(plan.data);
    const b = dashboardModel(plan).breakdowns?.spending;
    if (!b || !biz || !plan.input) throw new Error("breakdown missing");
    for (const s of b.steps) expect(evaluateStep(s)).toBeCloseTo(s.total.value, 2);
    const personal = b.steps[0]?.lines.find((l) => l.testId === "sp-living");
    expect(personal).toMatchObject({ label: "Personal spending" });
    expect(personal?.value).toBeCloseTo(biz.personal, 2);
    const business = plan.data.accounts.filter((a) => a.business).map((a) => a.name);
    const charges = personal?.charges ?? [];
    expect(charges.length).toBeGreaterThan(0);
    expect(charges.some((c) => business.some((n) => c.account.startsWith(n)))).toBe(false);
    // A full year of history: the charges' total is the personal figure itself.
    if (plan.data.derivedSpending?.monthsOfData === 12)
      expect(chargesTotal(charges) / 100).toBeCloseTo(biz.personal, 0);
    const lossLine = b.steps[0]?.lines.find((l) => l.testId === "sp-business-loss");
    if (biz.net < 0) expect(lossLine?.value).toBeCloseTo(-biz.net, 2);
    else expect(lossLine).toBeUndefined();
    // Living spending plus escrow is the plan's spending.
    expect(b.steps[0]?.total.value).toBeCloseTo(
      plan.input.spending.currentAnnual + plan.input.debts.reduce((s, x) => s + x.escrowMonthly * 12, 0),
      2,
    );
  });

  it("one household's choice does not change another's plan", async () => {
    const a = await businessHousehold();
    const other = await businessHousehold();
    const otherBefore = await planForScenario(other, null, FIXTURE_AS_OF);
    await setExcludeBusiness(a, true);
    expect((await getSpendingProfile(other.db, other.scope))?.excludeBusiness).toBe(false);
    const otherAfter = await planForScenario(other, null, FIXTURE_AS_OF);
    expect(otherAfter.input?.spending.currentAnnual).toBe(otherBefore.input?.spending.currentAnnual);
  });
});
