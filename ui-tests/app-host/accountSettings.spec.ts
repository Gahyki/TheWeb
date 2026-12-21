import { expect, type Locator, type Page } from "@playwright/test";
import { expectOutlineOnFocus, expectTouchSized, outlinesOffScreen, systemColor, waitForSunPhase } from "../helpers";
import { APP, type Member, type Names, newMember, newPremium, newPremiumInvite, readOwner } from "./accounts";
import {
  ARCHIVE,
  accountButton,
  accountPanel,
  accountPanelOf,
  accountTab,
  boxOf,
  card,
  expectLanding,
  fullName,
  markDocument,
  NO_NAMES,
  openAccount,
  openSettings,
  REGISTERED_NAMES,
  register,
  sameDocument,
  signIn,
  test,
} from "./appHost";

const NAME_PATH = "/api/auth/account/name";
const DELETE_PATH = "/api/auth/account/delete";
const CHARACTERS = "Names can only use letters (accents are fine), numbers, and basic punctuation.";
const NOTE = "This deletes the account and signs you out. It can't be undone.";

const signInForm = (page: Page) => page.getByRole("dialog", { name: "Sign in" });
const expanded = (page: Page, open: boolean) => expect(accountButton(page)).toHaveAttribute("aria-expanded", `${open}`);

/** A new member on the landing, or a premium account, which has a card to Tab on to. */
async function land(page: Page, role: "Member" | "Premium" = "Member"): Promise<Member> {
  const account = await (role === "Premium" ? newPremium() : newMember());
  await page.goto(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
  await signIn(page, account);
  await expectLanding(page, account, role);
  return account;
}

/** The JSON bodies the page sends to `path` from now on. */
function bodiesTo(page: Page, path: string) {
  const bodies: unknown[] = [];
  page.on("request", (request) => {
    if (new URL(request.url()).pathname === path) {
      bodies.push(request.postDataJSON());
    }
  });
  return bodies;
}

/** The Settings tab's controls, as the page has them now. */
function settingsOf(panel: Locator) {
  return {
    first: panel.getByLabel("First name", { exact: true }),
    last: panel.getByLabel("Last name", { exact: true }),
    save: panel.getByRole("button", { name: "Save", exact: true }),
    remove: panel.getByRole("button", { name: "Delete account", exact: true }),
    word: panel.getByLabel("Type delete", { exact: true }),
    cancel: panel.getByRole("button", { name: "Cancel", exact: true }),
  };
}

/** What /api/me answers the page now. */
const meStatus = (page: Page) => page.evaluate(async () => (await fetch("/api/me")).status);

const SAVE_FAILED = { message: "Saving failed. Try again.", code: "SAVE_FAILED" };
const DELETE_FAILED = { message: "Deleting the account failed. Try again.", code: "DELETE_FAILED" };

/** Holds the requests to `path` from now on until the returned call, then answers each 503 with `json`. */
async function holdFailing(page: Page, path: string, json: typeof SAVE_FAILED) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`${APP}${path}`, async (route) => {
    await held;
    await route.fulfill({ status: 503, json });
  });
  return () => release();
}

/** Deletes the signed-in account from its Settings with `typed`, and checks the page and the API after. */
async function deleteAccount(page: Page, account: { email: string; password: string }, typed: string) {
  await markDocument(page);
  const deletes = bodiesTo(page, DELETE_PATH);
  const panel = await openSettings(page);
  const { remove, word } = settingsOf(panel);
  await remove.click();
  await word.fill(typed);
  await remove.click();
  await expect(page).toHaveURL(`${APP}/sign-in`);
  const form = signInForm(page);
  await expect(form.getByRole("status")).toHaveText("Account deleted.");
  // The form doesn't offer the email of an account that is gone, and starts on it.
  await expect(form.getByLabel("Email")).toHaveValue("");
  await expect(form.getByLabel("Email")).toBeFocused();
  await expect(accountButton(page)).toHaveCount(0);
  expect(await sameDocument(page), "the same page").toBe(true);
  expect(deletes, "one delete, with the contract's word").toEqual([{ confirm: "delete" }]);
  expect(await meStatus(page), "signed out").toBe(401);

  // The account is gone, not only signed out: its password no longer signs in.
  await form.getByLabel("Email").fill(account.email);
  await form.getByLabel("Password").fill(account.password);
  await form.getByRole("button", { name: "Sign in" }).click();
  await expect(form.getByRole("alert")).toHaveText("Wrong email or password.");
  await expect(page).toHaveURL(`${APP}/sign-in`);
}

test("the panel's tabs: it opens on Account; a click, the arrow keys, which wrap, and Home and End select a tab and show only its panel; Tab goes from the button to the selected tab, then its panel's controls, then on out, which closes it; Escape on a tab closes it", async ({
  page,
}) => {
  await land(page, "Premium");
  const button = accountButton(page);
  const panel = await openAccount(page);
  const tabs = { Account: accountTab(panel, "Account"), Settings: accountTab(panel, "Settings") };
  await expect(panel.getByRole("tablist")).toHaveAccessibleName("Account");

  /** `name` is the selected tab, the only one in the Tab order, and the only panel shown is its own. */
  const expectSelected = async (name: keyof typeof tabs) => {
    for (const [other, tab] of Object.entries(tabs)) {
      await expect(tab).toHaveAttribute("aria-selected", `${other === name}`);
      await expect(tab).toHaveAttribute("tabindex", other === name ? "0" : "-1");
      const tabpanel = panel.locator(`[id="${await tab.getAttribute("aria-controls")}"]`);
      await expect(tabpanel).toHaveAttribute("role", "tabpanel");
      await expect(tabpanel).toHaveAttribute("aria-labelledby", (await tab.getAttribute("id")) ?? "");
      await expect(tabpanel)[other === name ? "toBeVisible" : "toBeHidden"]();
    }
    await expect(panel.getByRole("tabpanel")).toHaveAccessibleName(name);
    // The other panel's controls aren't there at all.
    const signOut = panel.getByRole("button", { name: "Sign out", includeHidden: true });
    await expect(signOut).toHaveCount(name === "Account" ? 1 : 0);
    await expect(panel.getByRole("textbox", { includeHidden: true })).toHaveCount(name === "Settings" ? 2 : 0);
  };

  await expectSelected("Account");
  await tabs.Settings.click();
  await expectSelected("Settings");
  await expect(settingsOf(panel).first).toBeVisible();
  await tabs.Account.click();
  await expectSelected("Account");

  // Automatic activation: a key moves focus and selects.
  for (const [key, name] of [
    ["ArrowRight", "Settings"],
    ["ArrowRight", "Account"],
    ["ArrowLeft", "Settings"],
    ["ArrowLeft", "Account"],
    ["End", "Settings"],
    ["End", "Settings"],
    ["Home", "Account"],
    ["Home", "Account"],
  ] as const) {
    await page.keyboard.press(key);
    await expect(tabs[name], `${key} to ${name}`).toBeFocused();
    await expectSelected(name);
  }
  await expanded(page, true);

  // Tab: the button, the selected tab, its panel's controls, then on out.
  await button.focus();
  await page.keyboard.press("Tab");
  await expect(tabs.Account).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(panel.getByRole("button", { name: "Sign out" })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await page.keyboard.press("ArrowRight");
  await expectSelected("Settings");
  await button.focus();
  await page.keyboard.press("Tab");
  await expect(tabs.Settings, "only the selected tab").toBeFocused();
  const { first, last, save, remove } = settingsOf(panel);
  for (const control of [first, last, save, remove]) {
    await page.keyboard.press("Tab");
    await expect(control).toBeFocused();
  }
  for (const control of [save, last, first, tabs.Settings, button]) {
    await page.keyboard.press("Shift+Tab");
    await expect(control).toBeFocused();
  }
  await expanded(page, true);
  for (let i = 0; i < 6; i += 1) {
    await page.keyboard.press("Tab");
  }
  await expect(card(page, ARCHIVE.label)).toBeFocused();
  await expanded(page, false);
  await expect(await accountPanelOf(page)).toBeHidden();

  // Closed, it opens on the Account tab again.
  await openAccount(page);
  await expectSelected("Account");
  await page.keyboard.press("Tab");
  await expect(tabs.Account).toBeFocused();
  await page.keyboard.press("Escape");
  await expanded(page, false);
  await expect(button).toBeFocused();
});

test("Settings saves the names, trimmed and normalized by the server, which the Account tab then shows over the email and a reload keeps; closing the panel drops an edit not saved", async ({
  page,
}) => {
  const member = await land(page);
  const saves = bodiesTo(page, NAME_PATH);
  const panel = await openSettings(page);
  const { first, last, save } = settingsOf(panel);
  await expect(first).toHaveValue(member.firstName);
  await expect(last).toHaveValue(member.lastName);
  for (const [field, autocomplete] of [
    [first, "given-name"],
    [last, "family-name"],
  ] as const) {
    await expect(field).toHaveAttribute("autocomplete", autocomplete);
    await expect(field).toHaveAttribute("required");
    await expect(field).toHaveAttribute("maxlength", "100");
  }

  // An "e" with a combining mark, which NFC makes one letter, and a phone keyboard's apostrophe.
  const typed = { firstName: "  Zoe\u0308 ", lastName: "O\u2019Brien" };
  const stored: Names = { firstName: "Zo\u00eb", lastName: "O'Brien" };
  await first.fill(typed.firstName);
  await last.fill(typed.lastName);
  await save.click();
  await expect(panel.getByRole("status")).toHaveText("Saved.");
  await expect(page.getByRole("alert")).toHaveCount(0);
  expect(saves, "sent trimmed").toEqual([{ firstName: "Zoe\u0308", lastName: "O\u2019Brien" }]);
  await expect(first, "as the server stored it").toHaveValue(stored.firstName);
  await expect(last).toHaveValue(stored.lastName);

  await accountTab(panel, "Account").click();
  const name = panel.getByText(fullName(stored), { exact: true });
  await expect(name).toBeVisible();
  await expect(panel.getByText(fullName(member), { exact: true })).toHaveCount(0);
  const [nameBox, emailBox] = [await boxOf(name), await boxOf(panel.getByText(member.email, { exact: true }))];
  expect(nameBox.y + nameBox.height, "on its own line, over the email").toBeLessThanOrEqual(emailBox.y);

  await page.reload();
  await expectLanding(page, { ...member, ...stored }, "Member");
  expect(await page.evaluate(async () => (await (await fetch("/api/me")).json()) as unknown)).toMatchObject(stored);

  // An edit not saved goes with the panel. The locators find the panel again, as it is now.
  await openSettings(page);
  await first.fill("Unsaved");
  await page.keyboard.press("Escape");
  await expanded(page, false);
  await openSettings(page);
  await expect(first).toHaveValue(stored.firstName);
  expect(saves, "nothing more sent").toHaveLength(1);
});

test("a blank name is refused before anything is sent, and a character the server's rule refuses comes back on its own field; the saved names stay", async ({
  page,
}) => {
  const member = await land(page);
  const saves = bodiesTo(page, NAME_PATH);
  const panel = await openSettings(page);
  const { first, last, save } = settingsOf(panel);
  const alert = panel.getByRole("alert");

  // Spaces alone pass the browser's required check, then the page's own.
  await first.fill("   ");
  await save.click();
  await expect(alert).toHaveText("Enter your first name.");
  await expect(first).toHaveAttribute("aria-invalid", "true");
  await expect(first).toHaveAccessibleDescription("Enter your first name.");
  await expect(first).toBeFocused();
  await expect(last).not.toHaveAttribute("aria-invalid", "true");
  await first.fill(member.firstName);
  await last.fill(" ");
  await save.click();
  await expect(alert).toHaveText("Enter your last name.");
  await expect(last).toHaveAttribute("aria-invalid", "true");
  await expect(last).toBeFocused();
  await expect(first).not.toHaveAttribute("aria-invalid", "true");
  // Empty, the browser's required check holds the form.
  await last.fill("");
  await save.click();
  expect(await last.evaluate((input: HTMLInputElement) => input.validity.valueMissing)).toBe(true);
  expect(saves, "nothing sent").toEqual([]);

  // Greek isn't in the contact form's Latin set; the server names the field, not the value.
  await last.fill("Ωmega");
  await save.click();
  await expect(alert).toHaveText(CHARACTERS);
  await expect(last).toHaveAttribute("aria-invalid", "true");
  await expect(last).toBeFocused();
  await expect(first).not.toHaveAttribute("aria-invalid", "true");
  await expect(alert, "said once").toHaveCount(1);
  expect(saves).toEqual([{ firstName: member.firstName, lastName: "Ωmega" }]);

  await accountTab(panel, "Account").click();
  await expect(panel.getByText(fullName(member), { exact: true }), "the saved name").toBeVisible();
  await page.reload();
  await expectLanding(page, member, "Member");
});

test("a move to the other tab drops a refusal that marked a field, a name or the typed word, as a close does, and Settings comes back as saved; a failure that marked none stays", async ({
  page,
}) => {
  const member = await land(page);
  const panel = await openSettings(page);
  const { first, save, remove, word } = settingsOf(panel);
  const tabs = { Account: accountTab(panel, "Account"), Settings: accountTab(panel, "Settings") };
  const signOut = panel.getByRole("button", { name: "Sign out" });
  const alert = page.getByRole("alert");

  // By a click.
  await first.fill("   ");
  await save.click();
  await expect(alert).toHaveText("Enter your first name.");
  await tabs.Account.click();
  await expect(alert).toHaveCount(0);
  await expect(signOut).toHaveAccessibleDescription(member.email);
  await tabs.Settings.click();
  await expect(first).toHaveValue(member.firstName);
  await expect(first).not.toHaveAttribute("aria-invalid", "true");
  await expect(first).toHaveAccessibleDescription("");
  await expect(alert).toHaveCount(0);

  // By an arrow key on the tab.
  await remove.click();
  await word.fill("nope");
  await word.press("Enter");
  await expect(alert).toHaveText("Type delete to confirm.");
  await tabs.Settings.focus();
  await page.keyboard.press("ArrowLeft");
  await expect(tabs.Account).toBeFocused();
  await expect(alert).toHaveCount(0);
  await page.keyboard.press("ArrowRight");
  await expect(word).toHaveCount(0);
  await expect(remove).toHaveAccessibleDescription("");
  await expect(alert).toHaveCount(0);

  // A failure marks no field, so it stays on either tab.
  await page.route(`${APP}${NAME_PATH}`, (route) => route.fulfill({ status: 503, json: SAVE_FAILED }));
  await save.click();
  await expect(alert).toHaveText(SAVE_FAILED.message);
  await tabs.Account.click();
  await expect(alert).toHaveText(SAVE_FAILED.message);
  await expect(signOut).toHaveAccessibleDescription(`${member.email} ${SAVE_FAILED.message}`);
});

test("Delete account asks for the word first: a wrong one sends nothing and says so on the field; Escape cancels the confirmation, back on Delete account, and the next Escape closes the panel; Cancel, a click outside or Tab out cancel it too", async ({
  page,
}) => {
  const premium = await land(page, "Premium");
  const deletes = bodiesTo(page, DELETE_PATH);
  const panel = await openSettings(page);
  const { remove, word, cancel } = settingsOf(panel);
  await remove.click();
  await expect(word).toBeFocused();
  await expect(word).toHaveAttribute("autocomplete", "off");
  await expect(word).toHaveAccessibleDescription(NOTE);
  await expect(panel.getByText(NOTE, { exact: true })).toBeVisible();
  await expect(remove, "the confirmation's own Delete account").toHaveAttribute("type", "submit");

  const alert = panel.getByRole("alert");
  for (const wrong of ["", "remove", "deletee"]) {
    await word.fill(wrong);
    await word.press("Enter");
    await expect(alert).toHaveText("Type delete to confirm.");
    // Each refusal is a new alert, so screen readers hear the same words again.
    await expect(alert, "a new alert").not.toHaveAttribute("data-heard");
    await alert.evaluate((node) => node.setAttribute("data-heard", ""));
    await expect(page.getByRole("alert"), "said once").toHaveCount(1);
    await expect(word).toHaveAttribute("aria-invalid", "true");
    await expect(word).toHaveAccessibleDescription(`Type delete to confirm. ${NOTE}`);
    await expect(word).toBeFocused();
  }
  expect(deletes, "nothing sent").toEqual([]);

  // Escape: first the confirmation, with its refusal, then the panel.
  await page.keyboard.press("Escape");
  await expect(word).toHaveCount(0);
  await expect(remove).toBeFocused();
  await expect(remove).toHaveAttribute("type", "button");
  await expect(page.getByRole("alert")).toHaveCount(0);
  await expanded(page, true);
  await page.keyboard.press("Escape");
  await expanded(page, false);
  await expect(accountButton(page)).toBeFocused();

  // Cancel does what the first Escape does.
  await openSettings(page);
  await remove.click();
  await word.fill("nope");
  await word.press("Enter");
  await expect(panel.getByRole("alert")).toHaveText("Type delete to confirm.");
  await cancel.click();
  await expect(word).toHaveCount(0);
  await expect(remove).toBeFocused();
  await expect(page.getByRole("alert")).toHaveCount(0);

  // A click outside closes the panel, and the confirmation with it.
  await remove.click();
  await word.fill("delete");
  await page.mouse.click(200, 400);
  await expanded(page, false);
  await openAccount(page);
  await expect(accountTab(panel, "Account"), "it opens on the Account tab").toHaveAttribute("aria-selected", "true");
  await accountTab(panel, "Settings").click();
  await expect(remove).toBeVisible();
  await expect(word).toHaveCount(0);

  // So does focus leaving: past the word, Delete account and Cancel to the card.
  await remove.click();
  await expect(word).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(remove).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(cancel).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(card(page, ARCHIVE.label)).toBeFocused();
  await expanded(page, false);
  await openSettings(page);
  await expect(remove).toBeVisible();
  await expect(word).toHaveCount(0);

  expect(deletes, "nothing sent").toEqual([]);
  expect(await meStatus(page), "still signed in").toBe(200);
  await page.keyboard.press("Escape");
  await expectLanding(page, premium, "Premium");
});

test("while a delete is out, Escape in its confirmation, which then doesn't cancel it, or a click outside closes the panel; the failure opens it again on Settings with the confirmation and the word kept for a retry", async ({
  page,
}) => {
  await land(page);
  const deletes = bodiesTo(page, DELETE_PATH);
  const panel = await openSettings(page);
  const { remove, word } = settingsOf(panel);
  await remove.click();
  await word.fill("delete");
  for (const [way, close] of [
    ["Escape", () => word.press("Escape")],
    ["a click outside", () => page.mouse.click(200, 400)],
  ] as const) {
    const release = await holdFailing(page, DELETE_PATH, DELETE_FAILED);
    await word.press("Enter");
    await expect(panel.getByRole("status"), way).toHaveText("Deleting the account…");
    await expect(remove).toHaveAttribute("aria-disabled", "true");
    await close();
    await expanded(page, false);
    release();
    await expect(panel.getByRole("alert"), way).toHaveText(DELETE_FAILED.message);
    await expect(page.getByRole("alert"), "said once").toHaveCount(1);
    await expanded(page, true);
    await expect(accountTab(panel, "Settings"), way).toHaveAttribute("aria-selected", "true");
    await expect(word, `${way}: the confirmation stays`).toHaveValue("delete");
    await expect(remove).toHaveAttribute("aria-disabled", "false");
  }
  expect(deletes).toEqual([{ confirm: "delete" }, { confirm: "delete" }]);
  await expect(page).toHaveURL(`${APP}/`);
  expect(await meStatus(page), "still signed in").toBe(200);
});

test("while a save is out, Escape closes the panel; the failure opens it again on Settings with the names as typed, for a retry", async ({
  page,
}) => {
  await land(page);
  const saves = bodiesTo(page, NAME_PATH);
  const panel = await openSettings(page);
  const { first, last, save } = settingsOf(panel);
  const typed: Names = { firstName: "Grace", lastName: "Hopper" };
  await first.fill(typed.firstName);
  await last.fill(typed.lastName);
  const release = await holdFailing(page, NAME_PATH, SAVE_FAILED);
  await save.click();
  await expect(panel.getByRole("status")).toHaveText("Saving…");
  await page.keyboard.press("Escape");
  await expanded(page, false);
  await expect(accountButton(page)).toBeFocused();
  release();
  await expect(panel.getByRole("alert")).toHaveText(SAVE_FAILED.message);
  await expect(page.getByRole("alert"), "said once").toHaveCount(1);
  await expanded(page, true);
  await expect(accountTab(panel, "Settings")).toHaveAttribute("aria-selected", "true");
  await expect(first, "kept").toHaveValue(typed.firstName);
  await expect(last, "kept").toHaveValue(typed.lastName);
  expect(saves).toEqual([typed]);
});

test("confirming with the word, in any case and with spaces around it, deletes the member: /sign-in's form shows in place with Account deleted. and an empty email, /api/me answers 401, and the old password is wrong", async ({
  page,
}) => {
  const member = await land(page);
  await deleteAccount(page, member, "  DeLeTe ");
});

test("a premium account registered from an invite with its names shows them on its Account tab, and deletes itself the same way", async ({
  page,
}) => {
  const invite = await newPremiumInvite();
  const password = "a long passphrase for the app host";
  await page.goto(`${APP}/sign-in#invite=${invite.token}`);
  await waitForSunPhase(page, "formed");
  const key = await register(page, invite, password);
  await page.getByRole("dialog", { name: "Create account" }).getByRole("button", { name: "Sign in" }).click();
  await signIn(page, { email: invite.email, password, totpURI: key });
  await expectLanding(page, { ...invite, ...REGISTERED_NAMES }, "Premium");
  const panel = await openAccount(page);
  await expect(panel.getByText(fullName(REGISTERED_NAMES), { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await deleteAccount(page, { email: invite.email, password }, "delete");
});

test("the owner's Settings has its name fields and Save but no Delete account; a line says the owner scripts remove it", async ({
  page,
}) => {
  // The owner is shared by every worker: this test only looks, and never saves.
  const owner = readOwner();
  await page.goto(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
  await signIn(page, owner);
  await expectLanding(page, { ...owner, ...NO_NAMES }, "Owner");
  const panel = await openSettings(page);
  const { first, last, save, remove } = settingsOf(panel);
  for (const control of [first, last, save]) {
    await expect(control).toBeVisible();
  }
  await expect(first).toBeEditable();
  await expect(last).toBeEditable();
  await expect(remove).toHaveCount(0);
  await expect(panel.getByText("The owner account is removed with the owner scripts.", { exact: true })).toBeVisible();
  await page.keyboard.press("Escape");
  await expanded(page, false);
});

/** Asserts `part`, scrolled into the panel's view unless `scroll` is false, is drawn inside the panel's box and the viewport. */
async function expectInPanel(page: Page, part: Locator, viewport: { width: number; height: number }, scroll = true) {
  if (scroll) {
    await part.scrollIntoViewIfNeeded();
  }
  const [box, sheet] = [await boxOf(part), await boxOf(accountPanel(page))];
  expect(box.x, `${part} inside the panel`).toBeGreaterThanOrEqual(sheet.x);
  expect(box.x + box.width, `${part} inside the panel`).toBeLessThanOrEqual(sheet.x + sheet.width);
  expect(box.y, `${part} inside the panel`).toBeGreaterThanOrEqual(sheet.y);
  expect(box.y + box.height, `${part} inside the panel`).toBeLessThanOrEqual(sheet.y + sheet.height);
  expect(sheet.x, "the panel on screen").toBeGreaterThanOrEqual(0);
  expect(sheet.y + sheet.height, "the panel on screen").toBeLessThanOrEqual(viewport.height);
  expect(box.x + box.width, `${part} on screen`).toBeLessThanOrEqual(viewport.width);
}

for (const [device, viewport, touch] of [
  // As with the developer tools open under the page.
  ["wide, very short window", { width: 1024, height: 240 }, false],
  ["desktop zoomed to 400%", { width: 320, height: 256 }, false],
  // Narrower than 18rem and its margins, as on a desktop zoomed to 500%.
  ["very narrow phone", { width: 280, height: 653 }, true],
] as const) {
  // As MOBILE_MEDIA_QUERY: up to 768px wide, or touch.
  const phoneLayout = touch || viewport.width <= 768;
  test.describe(`on a ${device}`, () => {
    test.use({ viewport, isMobile: touch, hasTouch: touch });

    test(`Settings and its confirmation keep every control and a failure inside the panel, in reach by scrolling${phoneLayout ? ", as 44px+ targets with 16px text," : ""}; under forced colors the selected tab keeps its line and every control an outline on screen`, async ({
      page,
    }) => {
      await land(page);
      const panel = await openSettings(page);
      const tabs = [accountTab(panel, "Account"), accountTab(panel, "Settings")];
      const { first, last, save, remove, word, cancel } = settingsOf(panel);
      const tabpanel = panel.getByRole("tabpanel");
      for (const control of [...tabs, first, last, save, remove]) {
        await expectInPanel(page, control, viewport);
      }
      if (phoneLayout) {
        await expectTouchSized(tabpanel);
        for (const tab of tabs) {
          expect((await boxOf(tab)).height, `${tab}, a 44px+ target`).toBeGreaterThanOrEqual(44);
        }
      }

      await remove.click();
      await expect(word).toBeFocused();
      for (const control of [word, remove, cancel]) {
        await expectInPanel(page, control, viewport);
      }
      if (phoneLayout) {
        await expectTouchSized(tabpanel);
      }

      await page.route(`${APP}${DELETE_PATH}`, (route) =>
        route.fulfill({ status: 503, json: { message: "Deleting the account failed. Try again.", code: "DELETE_FAILED" } }),
      );
      await word.fill("delete");
      await remove.click();
      const alert = panel.getByRole("alert");
      await expect(alert).toHaveText("Deleting the account failed. Try again.");
      await expect(page.getByRole("alert"), "said once").toHaveCount(1);
      await expect(page).toHaveURL(`${APP}/`);
      await expectInPanel(page, alert, viewport, false);
      await expect(word, "the confirmation stays for a retry").toBeVisible();

      await page.emulateMedia({ forcedColors: "active" });
      await expect(panel).toHaveCSS("background-color", await systemColor(page, "Canvas"));
      // Only the selected tab has its line, which forced colors draw as any border.
      const line = (tab: Locator) => tab.locator("[aria-hidden='true']");
      await expect(line(tabs[0])).toHaveCount(0);
      await expect(line(tabs[1])).toHaveCSS("border-bottom-style", "solid");
      await expect(line(tabs[1])).toHaveCSS("border-bottom-width", "1px");
      await expect(line(tabs[1])).not.toHaveCSS("border-bottom-color", "rgba(0, 0, 0, 0)");
      const controls = page.locator("[data-account-disclosure] :is(button, input)");
      expect(await outlinesOffScreen(controls), "outlines off the screen").toEqual([]);
      for (const control of [...tabs, first, last, save, word, remove, cancel]) {
        await expectOutlineOnFocus(control);
      }
    });
  });
}
