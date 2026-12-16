import { expect } from "@playwright/test";
import { totpCode } from "../../tests/helpers/totp";
import { waitForSunPhase } from "../helpers";
import { APP, newInvite, SITE } from "./accounts";
import { expectSandbox, register, test } from "./appHost";

test("a real invite registers, shows the backup codes until Sign in, then signs in to the sandbox", async ({ page }) => {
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
  await expectSandbox(page, { email: invite.email, password, totpURI: "" }, "Member");
});
