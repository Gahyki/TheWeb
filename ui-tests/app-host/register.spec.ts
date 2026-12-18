import { expect } from "@playwright/test";
import { totpCode } from "../../tests/helpers/totp";
import { waitForSunPhase } from "../helpers";
import { APP, newInvite, newPremiumInvite, SITE } from "./accounts";
import { accountButton, card, expectLanding, expectSandbox, openAccount, register, signIn, test } from "./appHost";

test("a real invite registers, shows the backup codes until Sign in, then signs in to the landing", async ({ page }) => {
  const invite = await newInvite();
  const password = "a long passphrase for the app host";
  await page.goto(`${SITE}/sign-in#invite=${invite.token}`);
  await expect(page).toHaveURL(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
  const key = await register(page, invite, password);
  const dialog = page.getByRole("dialog", { name: "Create account" });
  const codes = dialog.getByRole("list", { name: "Backup codes" });
  // Nothing moves on by itself: the codes stay until their Sign in.
  await page.waitForTimeout(1_500);
  await expect(page).toHaveURL(`${APP}/sign-in`);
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

test("a premium invite registers a premium account, which lands with the Sandbox card and Premium in its Account panel, and opens the sandbox from it, which says Premium too", async ({ page }) => {
  const invite = await newPremiumInvite();
  const password = "a long passphrase for the app host";
  await page.goto(`${APP}/sign-in#invite=${invite.token}`);
  await waitForSunPhase(page, "formed");
  const key = await register(page, invite, password);
  await page.getByRole("dialog", { name: "Create account" }).getByRole("button", { name: "Sign in" }).click();
  await signIn(page, { email: invite.email, password, totpURI: key });
  await expectLanding(page, invite, "Premium");
  await expect(page.getByText("Member", { exact: true })).toHaveCount(0);
  const panel = await openAccount(page);
  await expect(panel.getByText(invite.email, { exact: true })).toBeVisible();
  await expect(panel.getByText("Premium", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(accountButton(page)).toHaveAttribute("aria-expanded", "false");
  await card(page, "Sandbox").click();
  await expectSandbox(page, invite, "Premium");
});
