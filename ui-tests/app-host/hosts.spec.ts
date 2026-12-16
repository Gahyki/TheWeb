import { expect } from "@playwright/test";
import { clickSun, tab, waitForArrival, waitForSunPhase } from "../helpers";
import { APP, PREVIEW_PORT, readAccounts, SITE } from "./accounts";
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

test("on the app host, Contact links to the site's form in a new tab, and the held registration stays", async ({ page }) => {
  const [, invite] = readAccounts().invites;
  await page.goto(`${APP}/void#invite=${invite.token}`);
  await waitForSunPhase(page, "formed");
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(`${APP}/system`);
  await tab(page, "Contact").click();
  await expect(page).toHaveURL(`${APP}/contact`);
  const link = page.getByRole("link", { name: `${new URL(SITE).host}/contact` });
  await expect(link).toHaveAttribute("href", `${SITE}/contact`);
  await expect(link).toHaveAttribute("target", "_blank");
  await expect(page.getByRole("button", { name: "Send message" })).toHaveCount(0);

  const [site] = await Promise.all([page.context().waitForEvent("page"), link.click()]);
  await expect(site).toHaveURL(`${SITE}/contact`);
  await expect(site.getByRole("button", { name: "Send message" })).toBeVisible();
  await site.close();

  await page.goBack();
  await page.goBack();
  await expect(page).toHaveURL(`${APP}/void`);
  await waitForSunPhase(page, "formed");
  await expect(page.getByRole("dialog", { name: "Create account" }).getByLabel("Email")).toHaveValue(invite.email);
});

test("as in vercel.json, the app host sends the resume's pages to the site, and the site has no sign-in API", async ({ request }) => {
  // Node may not resolve *.localhost, so these go to the preview's address with the host named.
  const at = (host: string, path: string, method = "GET") =>
    request.fetch(`http://127.0.0.1:${PREVIEW_PORT}${path}`, { method, headers: { host: new URL(host).host }, maxRedirects: 0 });
  for (const path of ["/system", "/experience", "/thinking", "/github", "/contact", "/home"]) {
    const response = await at(APP, path);
    expect(response.status(), path).toBe(308);
    expect(response.headers().location, path).toBe(`${SITE}${path}`);
  }
  expect((await at(APP, "/api/auth/get-session")).status()).toBe(200);
  expect((await at(APP, "/api/me")).status()).toBe(401);
  expect((await at(SITE, "/api/auth/get-session")).status()).toBe(404);
  expect((await at(SITE, "/api/auth/sign-in/email", "POST")).status()).toBe(404);
  expect((await at(SITE, "/api/me")).status()).toBe(404);
  expect((await at(SITE, "/api/health")).status()).toBe(200);
});
