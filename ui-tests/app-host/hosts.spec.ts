import { expect } from "@playwright/test";
import { clickSun, waitForArrival, waitForSunPhase } from "../helpers";
import { APP, readAccounts, SITE } from "./accounts";
import { test } from "./appHost";

test("the sun on the site opens the sign-in on the app host", async ({ page }) => {
  await page.goto(`${SITE}/system`);
  await waitForArrival(page, "overview");
  await clickSun(page);
  await expect(page).toHaveURL(`${APP}/void`);
  await waitForSunPhase(page, "formed");
  await expect(page.getByRole("dialog", { name: "Sign in" }).getByLabel("Email")).toBeVisible();
});

test("an invite link to the site's /void opens the registration on the app host, and the invite leaves the address bar", async ({
  page,
}) => {
  const [, invite] = readAccounts().invites;
  await page.goto(`${SITE}/void#invite=${invite.token}`);
  await expect(page).toHaveURL(`${APP}/void`);
  await waitForSunPhase(page, "formed");
  const dialog = page.getByRole("dialog", { name: "Create account" });
  await expect(dialog.getByLabel("Email")).toHaveValue(invite.email);
  expect(new URL(page.url()).hash).toBe("");
});

test("vercel.json's 307 from the site's /void keeps an invite link's fragment, though its Location has none", async ({
  page,
}) => {
  const [, invite] = readAccounts().invites;
  await page.route(`${SITE}/void`, (route) => route.fulfill({ status: 307, headers: { location: `${APP}/void` } }));
  await page.goto(`${SITE}/void#invite=${invite.token}`);
  await waitForSunPhase(page, "formed");
  await expect(page).toHaveURL(`${APP}/void`);
  await expect(page.getByRole("dialog", { name: "Create account" }).getByLabel("Email")).toHaveValue(invite.email);
});

test("closing the sign-in on the app host goes back to the site", async ({ page }) => {
  await page.goto(`${APP}/void`);
  await waitForSunPhase(page, "formed");
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(`${SITE}/system`);
  await waitForArrival(page, "overview");
});

test("closing a registration on the app host keeps it in place, so it can be opened again", async ({ page }) => {
  const [, invite] = readAccounts().invites;
  await page.goto(`${APP}/void#invite=${invite.token}`);
  await waitForSunPhase(page, "formed");
  const dialog = page.getByRole("dialog", { name: "Create account" });
  await expect(dialog.getByLabel("Email")).toHaveValue(invite.email);
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(`${APP}/system`);
  await page.goBack();
  await expect(page).toHaveURL(`${APP}/void`);
  await waitForSunPhase(page, "formed");
  await expect(dialog.getByLabel("Email")).toHaveValue(invite.email);
});
