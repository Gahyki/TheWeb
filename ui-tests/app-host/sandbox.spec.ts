import { expect, type Page, type Route } from "@playwright/test";
import { waitForSunPhase } from "../helpers";
import { APP, newMember } from "./accounts";
import { expectSandbox, signIn, test } from "./appHost";

async function openSandbox(page: Page) {
  const member = await newMember();
  await page.goto(`${APP}/void`);
  await waitForSunPhase(page, "formed");
  await signIn(page, member);
  await expectSandbox(page, member, "Member");
}

test("the sandbox page sends a refused /api/me to /void, and says when sign-in is down", async ({ page }) => {
  await openSandbox(page);
  for (const [status, code] of [
    [401, "signed_out"],
    [403, "not_allowed"],
  ] as const) {
    await page.route(`${APP}/api/me`, (route) => route.fulfill({ status, json: { error: "Refused.", code } }));
    await page.reload();
    await expect(page, `${status}`).toHaveURL(`${APP}/void`);
    await page.unroute(`${APP}/api/me`);
    await page.goto(`${APP}/`);
    await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
  }
  await page.route(`${APP}/api/me`, (route) =>
    route.fulfill({ status: 503, json: { error: "Sign-in is temporarily unavailable.", code: "unavailable" } }),
  );
  await page.reload();
  await expect(page.getByRole("status")).toHaveText("Sign-in is unavailable.");
  await expect(page).toHaveURL(`${APP}/`);
});

test("a failed Sign out says so and stays, and Sign out works again after", async ({ page }) => {
  await openSandbox(page);
  const button = page.getByRole("button", { name: "Sign out" });
  const failures = [(route: Route) => route.fulfill({ status: 503, json: {} }), (route: Route) => route.abort()];
  for (const [index, fail] of failures.entries()) {
    let failed = false;
    await page.route(`${APP}/api/auth/sign-out`, async (route) => {
      await fail(route);
      failed = true;
    });
    await button.click();
    await expect.poll(() => failed, `failure ${index}`).toBe(true);
    await expect(page.getByRole("alert")).toHaveText("Sign-out failed. Try again.");
    await expect(page).toHaveURL(`${APP}/`);
    await page.unroute(`${APP}/api/auth/sign-out`);
  }
  await button.click();
  await expect(page).toHaveURL(`${APP}/void`);
  await page.goto(`${APP}/`);
  await expect(page).toHaveURL(`${APP}/void`);
});
