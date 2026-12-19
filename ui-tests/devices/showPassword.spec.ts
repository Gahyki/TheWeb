import { expect, type Locator, type Page } from "@playwright/test";
import { test } from "../fixtures";
import { expectOutlineOnFocus, expectPasswordShown, expectTouchSized, waitForSunPhase } from "../helpers";

const PASSWORD = "correct horse battery 42";

test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

/** /sign-in, with sign-in not set up. */
async function openSignIn(page: Page) {
  await page.route("**/api/me", (route) => route.fulfill({ status: 503, json: { error: "Sign-in is not configured." } }));
  await page.goto("/sign-in");
  await waitForSunPhase(page, "formed");
  return page.getByRole("dialog", { name: "Sign in" });
}

/** The registration from an invite link, at its password step. */
async function openRegistration(page: Page) {
  await page.route("**/api/me", (route) => route.fulfill({ status: 401, json: { error: "Sign in to continue." } }));
  await page.route("**/api/auth/register/check", (route) => route.fulfill({ json: { email: "member@example.com" } }));
  await page.goto("/sign-in#invite=aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dE");
  await waitForSunPhase(page, "formed");
  const dialog = page.getByRole("dialog", { name: "Create account" });
  // The step starts on its first field, the first name.
  await expect(dialog.getByLabel("First name", { exact: true })).toBeFocused();
  return dialog;
}

/**
 * Asserts the show button of the field labelled `label` is a 44px+ target over the field's right
 * end, with the typed text kept clear of it, and that a tap shows the password and another hides
 * it, keeping the text and the focus on the button.
 */
async function expectTapToShow(dialog: Locator, label: string) {
  const field = dialog.getByLabel(label, { exact: true });
  const show = dialog.getByRole("button", { name: `Show ${label.toLowerCase()}`, exact: true });
  const fieldBox = (await field.boundingBox()) ?? { x: 0, y: 0, width: 0, height: 0 };
  const showBox = (await show.boundingBox()) ?? { x: 0, y: 0, width: 0, height: 0 };
  expect(showBox.width, "44px+ wide").toBeGreaterThanOrEqual(44);
  expect(showBox.height, "44px+ tall").toBeGreaterThanOrEqual(44);
  expect([showBox.y, showBox.height, showBox.x + showBox.width], "over the field's right end").toEqual([
    fieldBox.y,
    fieldBox.height,
    fieldBox.x + fieldBox.width,
  ]);
  const room = await field.evaluate((input) => Number.parseFloat(getComputedStyle(input).paddingRight));
  expect(room, "the typed text stops short of it").toBeGreaterThanOrEqual(showBox.width);

  await field.fill(PASSWORD);
  await show.tap();
  await expectPasswordShown(dialog, label, true);
  await expect(show).toBeFocused();
  await expect(field).toHaveValue(PASSWORD);
  await show.tap();
  await expectPasswordShown(dialog, label, false);
  await expect(show).toBeFocused();
  await expect(field).toHaveValue(PASSWORD);
}

test("on a phone, the sign-in's Show password is a 44px+ target in its field, and a tap shows and hides the password", async ({
  page,
}) => {
  const dialog = await openSignIn(page);
  await expectTouchSized(dialog);
  await expectTapToShow(dialog, "Password");
});

test("on a phone, the registration's two show buttons are 44px+ targets in their fields, and each tap shows or hides only its own field", async ({
  page,
}) => {
  const dialog = await openRegistration(page);
  await expectTouchSized(dialog);
  await expectTapToShow(dialog, "Password");
  await dialog.getByRole("button", { name: "Show password", exact: true }).tap();
  await expectTapToShow(dialog, "Repeat password");
  await expectPasswordShown(dialog, "Password", true);
});

test("on a phone under forced colors, the show buttons sit inside their fields' borders, still 44px+, and draw their focus outline inside", async ({
  page,
}) => {
  // Dark, where ButtonFace matches Canvas and a backplate over the border would hide it.
  await page.emulateMedia({ forcedColors: "active", colorScheme: "dark" });
  const dialog = await openRegistration(page);
  for (const label of ["Password", "Repeat password"]) {
    const field = dialog.getByLabel(label, { exact: true });
    const show = dialog.getByRole("button", { name: `Show ${label.toLowerCase()}`, exact: true });
    const border = await field.evaluate((input) => Number.parseFloat(getComputedStyle(input).borderTopWidth));
    expect(border, "the field has a border").toBeGreaterThan(0);
    const fieldBox = (await field.boundingBox()) ?? { x: 0, y: 0, width: 0, height: 0 };
    const showBox = (await show.boundingBox()) ?? { x: 0, y: 0, width: 0, height: 0 };
    expect([showBox.y, showBox.height, showBox.x + showBox.width], "at the right end, inside the border").toEqual([
      fieldBox.y + border,
      fieldBox.height - 2 * border,
      fieldBox.x + fieldBox.width - border,
    ]);
    expect(showBox.width, "44px+ wide").toBeGreaterThanOrEqual(44);
    expect(showBox.height, "44px+ tall").toBeGreaterThanOrEqual(44);
    await expectOutlineOnFocus(show);
    await expect(show).toHaveCSS("outline-offset", "-2px");
  }
});
