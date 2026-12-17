import { expect } from "@playwright/test";
import { totpCode } from "../../tests/helpers/totp";
import { waitForSunPhase } from "../helpers";
import { APP, newInvite, newPremiumInvite, SITE } from "./accounts";
import { expectLanding, expectSandbox, register, signIn, test } from "./appHost";

test("a real invite registers, shows the backup codes until Sign in, then signs in to the landing", async ({ page }) => {
  const invite = await newInvite();
  const password = "a long passphrase for the app host";
  await page.goto(`${SITE}/void#invite=${invite.token}`);
  await expect(page).toHaveURL(`${APP}/void`);
  await waitForSunPhase(page, "formed");
  const key = await register(page, invite, password);
  const dialog = page.getByRole("dialog", { name: "Create account" });
  const codes = dialog.getByRole("list", { name: "Backup codes" });
  // Nothing moves on by itself: the codes stay until their Sign in.
  await page.waitForTimeout(1_500);
  await expect(page).toHaveURL(`${APP}/void`);
  await expect(codes.getByRole("listitem")).toHaveCount(10);

  await dialog.getByRole("button", { name: "Sign in" }).click();
  const form = page.getByRole("dialog", { name: "Sign in" });
  await expect(form.getByLabel("Email")).toHaveValue(invite.email);
  await form.getByLabel("Password").fill(password);
  await form.getByRole("button", { name: "Sign in" }).click();
  await form.getByLabel("Code", { exact: true }).fill(totpCode(key));
  await form.getByRole("button", { name: "Verify" }).click();
  await expectLanding(page, invite, "Member");
});

test("a premium invite registers a premium account, which lands as Premium and opens the sandbox, which says Premium too", async ({ page }) => {
  const invite = await newPremiumInvite();
  const password = "a long passphrase for the app host";
  await page.goto(`${APP}/void#invite=${invite.token}`);
  await waitForSunPhase(page, "formed");
  const key = await register(page, invite, password);
  await page.getByRole("dialog", { name: "Create account" }).getByRole("button", { name: "Sign in" }).click();
  await signIn(page, { email: invite.email, password, totpURI: key });
  await expectLanding(page, invite, "Premium");
  await expect(page.getByText("Member", { exact: true })).toHaveCount(0);
  await page.getByRole("navigation", { name: "Menu" }).getByRole("link", { name: "Sandbox" }).click();
  await expectSandbox(page, invite, "Premium");
});
