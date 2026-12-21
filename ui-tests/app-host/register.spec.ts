import { expect } from "@playwright/test";
import { waitForSunPhase } from "../helpers";
import { APP, newInvite, newPremiumInvite, SITE } from "./accounts";
import {
  ARCHIVE,
  accountButton,
  card,
  expectArchive,
  expectLanding,
  fullName,
  openAccount,
  REGISTERED_NAMES,
  register,
  signIn,
  stubArchive,
  test,
  verifyCode,
} from "./appHost";

test("a real invite asks for a first and last name, registers, shows the backup codes until Sign in, then signs in to the landing, whose Account tab shows the name", async ({
  page,
}) => {
  const invite = await newInvite();
  const password = "a long passphrase for the app host";
  await page.goto(`${SITE}/sign-in#invite=${invite.token}`);
  await expect(page).toHaveURL(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
  const dialog = page.getByRole("dialog", { name: "Create account" });
  // The names come first, above the password, and both are required.
  const first = dialog.getByLabel("First name", { exact: true });
  await expect(first).toBeFocused();
  for (const [label, autocomplete] of [
    ["First name", "given-name"],
    ["Last name", "family-name"],
  ] as const) {
    await expect(dialog.getByLabel(label, { exact: true })).toHaveAttribute("autocomplete", autocomplete);
    await expect(dialog.getByLabel(label, { exact: true })).toHaveAttribute("required");
  }
  const key = await register(page, invite, password);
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
  // The code registration took works once; this is the next one.
  await verifyCode(page, key);
  await expectLanding(page, { ...invite, ...REGISTERED_NAMES }, "Member");
  const panel = await openAccount(page);
  await expect(panel.getByText(fullName(REGISTERED_NAMES), { exact: true })).toBeVisible();
});

test("a premium invite registers a premium account, which lands with the Archive card and Premium in its Account panel, and opens the Archive's sign-in from it", async ({ page }) => {
  const invite = await newPremiumInvite();
  const password = "a long passphrase for the app host";
  await page.goto(`${APP}/sign-in#invite=${invite.token}`);
  await waitForSunPhase(page, "formed");
  const key = await register(page, invite, password);
  await page.getByRole("dialog", { name: "Create account" }).getByRole("button", { name: "Sign in" }).click();
  await signIn(page, { email: invite.email, password, totpURI: key });
  await expectLanding(page, { ...invite, ...REGISTERED_NAMES }, "Premium");
  await expect(page.getByText("Member", { exact: true })).toHaveCount(0);
  const panel = await openAccount(page);
  await expect(panel.getByText(invite.email, { exact: true })).toBeVisible();
  await expect(panel.getByText("Premium", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(accountButton(page)).toHaveAttribute("aria-expanded", "false");
  await stubArchive(page);
  await card(page, ARCHIVE.label).click();
  await expectArchive(page);
});
