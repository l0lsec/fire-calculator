import { expect, test } from "@playwright/test";
import { seriousViolations } from "../helpers/a11y";
import { createVerifiedUser, signInContext } from "../helpers/auth";
import { fakePlaid } from "../helpers/fake-plaid";

test("a shortfall every month gets new payment dates, and a date you set up is counted", async ({
  page,
  context,
  baseURL,
}) => {
  const user = await createVerifiedUser();
  await signInContext(context, user, baseURL as string);
  await page.goto("/dashboard");
  await page.request.post("/api/plaid/link/exchange", {
    data: { public_token: await fakePlaid.publicToken(), institution: null },
  });
  await page.goto("/safe-to-spend");
  // Before the bill, the fixture's bills and pay line up.
  await expect(page.getByTestId("pay-dates-ok")).toContainText("Your bills and pay line up");

  // A 9,000 car loan on the 12th, the day before the pay on the 13th, every month.
  const form = page.getByTestId("bill-form");
  await form.getByLabel("Name").fill("Car loan");
  await form.getByLabel("Amount ($)").fill("9,000");
  await form.getByLabel("Next due").fill("2026-12-12");
  await form.getByRole("button", { name: "Add bill" }).click();
  await expect(form).toContainText("Added Car loan.");
  await page.reload();

  // The headline says it repeats and links to the plan.
  await page.getByTestId("pay-dates-link").click();
  await expect(page).toHaveURL(/#payment-dates$/);
  const plan = page.getByTestId("pay-date-plan");
  await expect(plan).toContainText(
    "Everyday Checking ...1111 has bills come out below $0 in 3 of the next 3 months",
  );
  const car = plan.getByTestId("pay-date-change").filter({ hasText: "Car loan" });
  await expect(car).toContainText(/Car loan, \$9,000\.00: from the 12th to the \d+(st|nd|rd|th)/);
  await expect(plan.getByTestId("pay-dates-fees")).toContainText(
    /Avoids about \$[\d,]+ in fees over the next 3 months: \d+ fewer charges? below \$0 at \$35\.00 each\./,
  );
  // More goes out than comes in, and that opens too.
  await expect(plan.getByTestId("pay-dates-gap")).toContainText("more goes out of Everyday Checking");

  // Each month's lowest point and the fees open what they are made of, and add up.
  await plan.getByTestId("pay-month-low-1").click();
  await expect(plan.getByTestId("pay-month-total")).toContainText("Lowest point");
  await plan.getByTestId("pay-dates-fees-drill").click();
  await expect(plan.getByTestId("pay-fees-total")).toContainText("Fees avoided");
  await plan.getByTestId("pay-dates-after-drill").click();
  await expect(plan.getByTestId("pay-after-total")).toContainText("Lowest point");
  await expect(plan).not.toContainText("does not add up");

  // On a phone and a laptop the page passes axe and never scrolls sideways.
  for (const width of [375, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto("/safe-to-spend#payment-dates");
    await expect(page.getByTestId("pay-date-plan")).toBeVisible();
    expect(await seriousViolations(page), `at ${width}`).toEqual([]);
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    expect(overflow, `at ${width} scrolls sideways`).toBeLessThanOrEqual(0);
  }

  // I changed it: counted on the new day and no longer suggested; Undo takes it out.
  const record = page
    .getByTestId("pay-date-change")
    .filter({ hasText: "Car loan" })
    .getByTestId("pay-date-record");
  await record.click();
  const toast = page.getByTestId("toast");
  await expect(toast).toContainText(/Counted Car loan on the \d+(st|nd|rd|th), starting [A-Z][a-z]{2} \d+\./);
  await page.reload();
  await expect(page.getByTestId("pay-date-list")).toContainText("Car loan on the");
  await expect(page.getByTestId("pay-date-list")).toContainText("counted on the new date");
  await expect(page.getByTestId("pay-date-change").filter({ hasText: "Car loan" })).toHaveCount(0);
  await page.getByTestId("pay-date-list").getByTestId("pay-date-remove").click();
  await expect(page.getByTestId("toast")).toContainText("The forecast uses your bank's dates again.");
  await page.reload();
  await expect(page.getByTestId("pay-date-list")).toHaveCount(0);

  // Can't change this date: left out, and Let it move brings it back.
  await page
    .getByTestId("pay-date-change")
    .filter({ hasText: "Car loan" })
    .getByTestId("pay-date-fixed")
    .click();
  await expect(page.getByTestId("toast")).toContainText("Kept Car loan on its date.");
  await page.reload();
  await expect(page.getByTestId("pay-date-plan")).toContainText("Left on their dates, as you said");
  await page.getByTestId("pay-date-unfix").click();
  await expect(page.getByTestId("toast")).toContainText("Car loan can move again.");
  await page.reload();
  await expect(page.getByTestId("pay-date-change").filter({ hasText: "Car loan" })).toHaveCount(1);
});
