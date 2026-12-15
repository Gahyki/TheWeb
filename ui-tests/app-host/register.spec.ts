import { expect } from "@playwright/test";
import { waitForSunPhase } from "../helpers";
import { APP, readAccounts, SITE, totpCode } from "./accounts";
import { expectSandbox, test } from "./appHost";

test("a real invite registers, shows the backup codes until Sign in, then signs in to the sandbox", async ({ page }) => {
  const [invite] = readAccounts().invites;
  const password = "a long passphrase for the app host";
  await page.goto(`${SITE}/void#invite=${invite.token}`);
  await expect(page).toHaveURL(`${APP}/void`);
  await waitForSunPhase(page, "formed");
  const dialog = page.getByRole("dialog", { name: "Create account" });
  await expect(dialog.getByLabel("Email")).toHaveValue(invite.email);
  await dialog.getByLabel("Password", { exact: true }).fill(password);
  await dialog.getByLabel("Repeat password").fill(password);
  await dialog.getByRole("button", { name: "Continue" }).click();

  const key = (await dialog.getByText(/^(?:[A-Z2-7]{4} )+[A-Z2-7]{1,4}$/).textContent()) ?? "";
  await dialog.getByLabel("Code", { exact: true }).fill(totpCode(key));
  await dialog.getByRole("button", { name: "Create account" }).click();

  const codes = dialog.getByRole("list", { name: "Backup codes" });
  await expect(codes.getByRole("listitem")).toHaveCount(10);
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
