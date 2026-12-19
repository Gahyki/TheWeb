import { expect, type Locator, type Page } from "@playwright/test";
import { NAME_MAX_LENGTH } from "../../src/contract/registration";
import { expectOutlineOnFocus, outlinesOffScreen, systemColor, waitForSunPhase } from "../helpers";
import { APP, type Names, newMember } from "./accounts";
import {
  accountButton,
  accountPanel,
  accountPanelOf,
  accountTab,
  appsHeading,
  boxOf,
  card,
  documentLoads,
  expectLanding,
  fullName,
  markDocument,
  openAccount,
  readableText,
  sameDocument,
  signIn,
  test,
} from "./appHost";

const signInForm = (page: Page) => page.getByRole("dialog", { name: "Sign in" });
const wordmark = (page: Page) => page.getByRole("button", { name: "gahyki" });

/** A new member on the landing; `before` runs on /sign-in first, with the form shown. */
async function land(page: Page, before?: () => Promise<void>) {
  const member = await newMember();
  await page.goto(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
  await before?.();
  await signIn(page, member);
  await expectLanding(page, member, "Member");
  return member;
}

/** The text a screen reader can reach, in lower case: the tree has it as drawn, so "Sign out" is "SIGN OUT". */
const heard = async (page: Page) => (await readableText(page)).map((text) => text?.toLowerCase());

const expanded = (page: Page, open: boolean) => expect(accountButton(page)).toHaveAttribute("aria-expanded", `${open}`);

/** Holds Sign out's request until the returned call, then fails it. */
async function holdSignOut(page: Page) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`${APP}/api/auth/sign-out`, async (route) => {
    await held;
    await route.fulfill({ status: 503, json: {} });
  });
  return () => release();
}

/** Whether focus is on no control, as after a click on the black hole. */
const focusIsNowhere = (page: Page) => page.evaluate(() => document.activeElement === document.body);

test("the Account button shows its panel on a click and hides it on the next; closed, the tabs, name, email, role and Sign out are out of sight, screen readers and Tab", async ({
  page,
}) => {
  const member = await land(page);
  const name = fullName(member);
  const button = accountButton(page);
  // A person drawn for sight only: the button's name is "Account".
  await expect(button.locator("svg")).toHaveAttribute("aria-hidden", "true");
  await expect(button).toHaveAccessibleName("Account");
  const readable = await heard(page);
  expect(readable, "the cards, while closed").toContain("sandbox");
  for (const text of ["settings", name.toLowerCase(), member.email, "member", "sign out"]) {
    expect(readable, `${text}, while closed`).not.toContain(text);
  }
  await button.focus();
  await page.keyboard.press("Tab");
  await expect(card(page, "Sandbox"), "Tab passes the closed panel").toBeFocused();

  await button.click();
  await expanded(page, true);
  // The pointer is still on the button after the click.
  const look = () => button.evaluate((node) => [getComputedStyle(node).color, getComputedStyle(node).borderColor]);
  const hovered = await look();
  await page.mouse.move(640, 700);
  expect(hovered, "hovered, it keeps the open look").toEqual(await look());
  const panel = accountPanel(page);
  await expect(panel).toHaveAttribute("id", (await button.getAttribute("aria-controls")) ?? "");
  // It opens on the Account tab: the name over the email, the role and Sign out, with no "Signed in" over them.
  await expect(accountTab(panel, "Account")).toHaveAttribute("aria-selected", "true");
  for (const text of [name, member.email, "Member"]) {
    await expect(panel.getByText(text, { exact: true })).toBeVisible();
  }
  await expect(panel.getByText("Signed in", { exact: true })).toHaveCount(0);
  const nameBox = await boxOf(panel.getByText(name, { exact: true }));
  const emailBox = await boxOf(panel.getByText(member.email, { exact: true }));
  expect(nameBox.y + nameBox.height, "the name on its own line, above the email").toBeLessThanOrEqual(emailBox.y);
  const signOut = panel.getByRole("button", { name: "Sign out" });
  await expect(signOut).toBeVisible();
  // Sign out reads the email alone, not the name.
  await expect(signOut).toHaveAccessibleDescription(member.email);
  expect(await heard(page)).toEqual(
    expect.arrayContaining(["account", "settings", name.toLowerCase(), member.email, "member", "sign out"]),
  );

  await button.click();
  await expanded(page, false);
  await expect(await accountPanelOf(page)).toBeHidden();
});

test("by keyboard, Enter and Space open and close the panel, Tab goes into it, by its selected tab, and on out of it, which closes it, and it never holds focus", async ({
  page,
}) => {
  await land(page);
  const button = accountButton(page);
  await button.focus();
  await page.keyboard.press("Enter");
  await expanded(page, true);
  await expect(button, "opening leaves focus on the button").toBeFocused();
  await page.keyboard.press("Space");
  await expanded(page, false);
  await page.keyboard.press("Space");
  await expanded(page, true);

  await page.keyboard.press("Tab");
  await expect(accountTab(accountPanel(page), "Account"), "the selected tab first").toBeFocused();
  await page.keyboard.press("Tab");
  await expect(accountPanel(page).getByRole("button", { name: "Sign out" })).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(accountTab(accountPanel(page), "Account")).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(button).toBeFocused();
  await expanded(page, true);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(card(page, "Sandbox")).toBeFocused();
  await expanded(page, false);
  await expect(await accountPanelOf(page)).toBeHidden();

  await button.focus();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Shift+Tab");
  await expect(wordmark(page)).toBeFocused();
  await expanded(page, false);
});

test("Escape closes the panel and puts focus on its button, from inside the panel or with focus nowhere, and the landing stays", async ({
  page,
}) => {
  const member = await land(page);
  const loads = documentLoads(page);
  const button = accountButton(page);
  const panel = await openAccount(page);
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  await expect(panel.getByRole("button", { name: "Sign out" })).toBeFocused();
  await page.keyboard.press("Escape");
  await expanded(page, false);
  await expect(button).toBeFocused();
  await expect(await accountPanelOf(page)).toBeHidden();

  // Closed, Escape does what it does on the landing: nothing, and focus stays.
  await card(page, "Sandbox").focus();
  await page.keyboard.press("Escape");
  await page.waitForTimeout(1_000);
  await expect(card(page, "Sandbox")).toBeFocused();
  await expectLanding(page, member, "Member");

  await openAccount(page);
  // As after a click on nothing that takes focus: the panel stays open.
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await expanded(page, true);
  await page.keyboard.press("Escape");
  await expanded(page, false);
  await expect(button).toBeFocused();
  await page.waitForTimeout(1_000);
  await expectLanding(page, member, "Member");
  expect(loads, "no page load").toEqual([]);
});

test("a click outside the panel closes it, on the black hole or the wordmark, which keeps the landing; a click inside keeps it open", async ({
  page,
}) => {
  const member = await land(page);
  const panel = await openAccount(page);
  await panel.getByText(member.email, { exact: true }).click();
  await expanded(page, true);
  await page.mouse.click(200, 400);
  await expanded(page, false);

  await openAccount(page);
  await wordmark(page).click();
  await expanded(page, false);
  await page.waitForTimeout(1_000);
  await expectLanding(page, member, "Member");
});

test("Sign out in the panel says it is signing out; a failure says so there, opening the panel again if it was closed, and stays; then Sign out shows /sign-in's form in place, its live line saying so", async ({
  page,
}) => {
  const member = await land(page);
  await markDocument(page);
  const release = await holdSignOut(page);
  // The column's live line, which screen readers already know: it says Signed in, and later Signed out.
  const line = page.locator('[role="status"]').filter({ hasText: /^Signed in\.$/ });
  await expect(line).toHaveCount(1);
  await line.evaluate((node) => node.setAttribute("data-test-line", ""));

  const panel = await openAccount(page);
  const signOut = panel.getByRole("button", { name: "Sign out" });
  await signOut.click();
  await expect(panel.getByRole("status")).toHaveText("Signing out…");
  await expect(signOut).toHaveAttribute("aria-disabled", "true");
  await page.keyboard.press("Escape");
  await expect(await accountPanelOf(page)).toBeHidden();
  release();
  await expect(panel.getByRole("alert")).toHaveText("Sign-out failed. Try again.");
  await expect(page.getByRole("alert"), "said once").toHaveCount(1);
  await expanded(page, true);
  await expect(panel.getByRole("status")).toHaveText("");
  await expect(signOut).toHaveAttribute("aria-disabled", "false");
  await expect(signOut).toHaveAccessibleDescription(`${member.email} Sign-out failed. Try again.`);
  await expect(page).toHaveURL(`${APP}/`);

  await page.unroute(`${APP}/api/auth/sign-out`);
  await signOut.click();
  await expect(page).toHaveURL(`${APP}/sign-in`);
  await expect(signInForm(page).getByLabel("Password")).toBeFocused();
  await expect(signInForm(page).getByRole("status")).toHaveText("Signed out.");
  await expect(signInForm(page).getByRole("status"), "the same line").toHaveAttribute("data-test-line", "");
  await expect(accountButton(page)).toHaveCount(0);
  expect(await sameDocument(page), "the same page").toBe(true);
});

test("a Sign out that fails after a click on the black hole, with focus nowhere, opens the panel again to show it", async ({
  page,
}) => {
  await land(page);
  const release = await holdSignOut(page);
  const panel = await openAccount(page);
  await panel.getByRole("button", { name: "Sign out" }).click();
  await expect(panel.getByRole("status")).toHaveText("Signing out…");
  await page.mouse.click(200, 400);
  await expanded(page, false);
  expect(await focusIsNowhere(page), "focus nowhere").toBe(true);
  release();
  await expect(panel.getByRole("alert")).toHaveText("Sign-out failed. Try again.");
  await expect(page.getByRole("alert"), "said once").toHaveCount(1);
  await expanded(page, true);
});

test("with no cards, Tab past Sign out leaves the page with the panel open, and the next Tab, on the wordmark, closes it", async ({
  page,
}) => {
  await land(page);
  // What an API from before the cards sends, as after a rollback.
  await page.route(`${APP}/api/me`, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), menu: [{ path: "/sandbox", label: "Sandbox" }] } });
  });
  await page.goto(`${APP}/`);
  await expect(accountButton(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Tab");
  await expect(accountTab(accountPanel(page), "Account")).toBeFocused();
  await page.keyboard.press("Tab");
  await expect(accountPanel(page).getByRole("button", { name: "Sign out" })).toBeFocused();
  await page.keyboard.press("Tab");
  expect(await focusIsNowhere(page), "off the page").toBe(true);
  await expanded(page, true);
  await page.keyboard.press("Tab");
  await expect(wordmark(page)).toBeFocused();
  await expanded(page, false);
});

for (const [device, viewport, touch] of [
  ["phone on its side", { width: 667, height: 375 }, true],
  ["desktop zoomed to 400%", { width: 320, height: 256 }, false],
] as const) {
  test.describe(`on a ${device}`, () => {
    test.use({ viewport, isMobile: touch, hasTouch: touch });

    test("a Sign out that fails after Tab moved on to a card leaves the panel closed, off the card, and screen readers hear it once; the panel shows it in sight when opened", async ({
      page,
    }) => {
      const member = await land(page);
      const release = await holdSignOut(page);
      const panel = await openAccount(page);
      await panel.getByRole("button", { name: "Sign out" }).click();
      await expect(panel.getByRole("status")).toHaveText("Signing out…");
      await page.keyboard.press("Tab");
      const sandbox = card(page, "Sandbox");
      await expect(sandbox).toBeFocused();
      await expanded(page, false);
      release();
      const alert = page.getByRole("alert");
      await expect(alert).toHaveText("Sign-out failed. Try again.");
      await expect(alert, "said once").toHaveCount(1);
      await expanded(page, false);
      await expect(sandbox).toBeFocused();
      const box = await boxOf(sandbox);
      const atCenter = await page.evaluate(
        ([x, y]) => Boolean(document.elementFromPoint(x, y)?.closest('a[href="/sandbox"]')),
        [box.x + box.width / 2, box.y + box.height / 2],
      );
      expect(atCenter, "the focused card in sight").toBe(true);

      await openAccount(page);
      const shownAlert = panel.getByRole("alert");
      await expect(shownAlert).toHaveText("Sign-out failed. Try again.");
      await expectInside(shownAlert, await boxOf(panel), viewport.height);
      await expect(alert, "said once").toHaveCount(1);
      await expect(panel.getByRole("button", { name: "Sign out" })).toHaveAccessibleDescription(
        `${member.email} Sign-out failed. Try again.`,
      );
    });
  });
}

test("with reduced motion, the Account button and its panel show at once, without a fade", async ({ page }) => {
  await land(page);
  const button = accountButton(page);
  await expect(button).toHaveCSS("transition-property", "none");
  await expect(page.locator("[data-account-disclosure] > div")).toHaveCSS("transition-duration", "0s");
  await button.click();
  const opacity = await accountPanel(page).evaluate((node) => {
    let value = 1;
    for (let part: Element | null = node; part; part = part.parentElement) {
      value *= Number(getComputedStyle(part).opacity);
    }
    return value;
  });
  expect(opacity, "fully drawn at once").toBe(1);
});

/** The longest email the sign-in tests show, which wraps. */
const LONG_EMAIL = "first.middle.lastname.owner@subdomain.example.com";
/** The longest names the server stores, in wide letters with nowhere to break but the space between them. */
const LONGEST_NAMES: Names = { firstName: "W".repeat(NAME_MAX_LENGTH), lastName: "M".repeat(NAME_MAX_LENGTH) };

/** Where the text of `part` is drawn across, which can run out of its box. */
const textSpanOf = (part: Locator) =>
  part.evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const { left, right } = range.getBoundingClientRect();
    return { left, right };
  });

/** Asserts `part` is drawn inside `sheet` and the viewport. */
async function expectInside(part: Locator, sheet: { y: number; height: number }, viewportHeight: number) {
  const box = await boxOf(part);
  expect(box.y, `${part} below the panel's top`).toBeGreaterThanOrEqual(sheet.y);
  expect(box.y + box.height, `${part} above the panel's bottom`).toBeLessThanOrEqual(sheet.y + sheet.height);
  expect(box.y + box.height, `${part} on screen`).toBeLessThanOrEqual(viewportHeight);
}

for (const [device, viewport, touch] of [
  ["desktop", { width: 1280, height: 720 }, false],
  ["short desktop window", { width: 900, height: 600 }, false],
  // As with the developer tools open under the page.
  ["wide, very short window", { width: 1024, height: 240 }, false],
  ["desktop zoomed to 400%", { width: 320, height: 256 }, false],
  ["desktop zoomed to 300%", { width: 455, height: 256 }, false],
  ["phone", { width: 390, height: 844 }, true],
  ["small phone", { width: 320, height: 568 }, true],
  // Narrower than 18rem and its margins, as on a desktop zoomed to 500%.
  ["very narrow phone", { width: 280, height: 653 }, true],
  // An iPhone SE's.
  ["phone on its side", { width: 667, height: 375 }, true],
  ["small phone on its side", { width: 568, height: 320 }, true],
  ["touch tablet", { width: 768, height: 1024 }, true],
] as const) {
  // As MOBILE_MEDIA_QUERY: up to 768px wide, or touch.
  const phoneLayout = touch || viewport.width <= 768;
  test.describe(`on a ${device}`, () => {
    test.use({ viewport, isMobile: touch, hasTouch: touch });

    test(`the Account button sits at the top right in the wordmark's row${phoneLayout ? ", where /sign-in's back button was," : ""} and its panel under it, on screen with a long email, the longest names and a failed Sign out; under forced colors both keep an outline on screen, on Canvas, the person in ButtonText`, async ({
      page,
    }) => {
      let back = { x: 0, y: 0, width: 0, height: 0 };
      await land(page, async () => {
        if (phoneLayout) {
          back = await boxOf(page.locator("[data-closer]"));
        }
      });
      await page.route(`${APP}/api/me`, async (route) => {
        const response = await route.fetch();
        await route.fulfill({ response, json: { ...(await response.json()), email: LONG_EMAIL, ...LONGEST_NAMES } });
      });
      await page.goto(`${APP}/`);
      await expectLanding(page, { email: LONG_EMAIL, ...LONGEST_NAMES }, "Member");
      const button = accountButton(page);
      const [box, mark] = [await boxOf(button), await boxOf(wordmark(page))];
      expect(Math.round(viewport.width - box.x - box.width), "as far from the right as the wordmark from the left").toBe(
        Math.round(mark.x),
      );
      if (phoneLayout) {
        expect(box, "where the back button was").toEqual(back);
        expect(box.height, "a 44px+ target").toBeGreaterThanOrEqual(44);
      } else {
        expect(Math.abs(box.y + box.height / 2 - (mark.y + mark.height / 2)), "centered on the wordmark's line").toBeLessThanOrEqual(1);
      }

      const panel = await openAccount(page);
      const signOut = panel.getByRole("button", { name: "Sign out" });
      let sheet = await boxOf(panel);
      expect(sheet.y, "under the button").toBeGreaterThanOrEqual(box.y + box.height);
      expect(Math.round(sheet.x + sheet.width), "lined up with its right edge").toBe(Math.round(box.x + box.width));
      expect(sheet.x, "on screen").toBeGreaterThanOrEqual(0);
      expect(sheet.y + sheet.height, "on screen").toBeLessThanOrEqual(viewport.height);
      const signOutBox = await boxOf(signOut);
      expect(signOutBox.x + signOutBox.width, "Sign out inside it").toBeLessThanOrEqual(sheet.x + sheet.width);
      if (phoneLayout) {
        expect(signOutBox.height, "a 44px+ target").toBeGreaterThanOrEqual(44);
      }
      const tabs = [accountTab(panel, "Account"), accountTab(panel, "Settings")];
      for (const tab of tabs) {
        const tabBox = await boxOf(tab);
        expect(tabBox.x, `${tab} inside it`).toBeGreaterThanOrEqual(sheet.x);
        expect(tabBox.x + tabBox.width, `${tab} inside it`).toBeLessThanOrEqual(sheet.x + sheet.width);
        expect(tabBox.y, `${tab} below the panel's top`).toBeGreaterThanOrEqual(sheet.y);
        if (phoneLayout) {
          expect(tabBox.height, `${tab}, a 44px+ target`).toBeGreaterThanOrEqual(44);
        }
      }
      // The longest name wraps inside it, as the email does, however far it scrolls.
      for (const text of [fullName(LONGEST_NAMES), LONG_EMAIL]) {
        const span = await textSpanOf(panel.getByText(text, { exact: true }));
        expect(span.left, `${text.slice(0, 12)}… inside it`).toBeGreaterThanOrEqual(sheet.x);
        expect(span.right, `${text.slice(0, 12)}… inside it`).toBeLessThanOrEqual(sheet.x + sheet.width);
      }
      expect(await panel.evaluate((node) => node.scrollWidth - node.clientWidth), "nothing runs out sideways").toBe(0);

      await page.route(`${APP}/api/auth/sign-out`, (route) => route.fulfill({ status: 503, json: {} }));
      await signOut.click();
      const alert = panel.getByRole("alert");
      await expect(alert).toHaveText("Sign-out failed. Try again.");
      sheet = await boxOf(panel);
      expect(sheet.y + sheet.height, "on screen with the failure").toBeLessThanOrEqual(viewport.height);
      await expectInside(signOut, sheet, viewport.height);
      await expectInside(alert, sheet, viewport.height);

      await page.emulateMedia({ forcedColors: "active" });
      const [canvas, buttonText] = [await systemColor(page, "Canvas"), await systemColor(page, "ButtonText")];
      await expect(button).toHaveCSS("background-color", canvas);
      await expect(panel).toHaveCSS("background-color", canvas);
      for (const stroke of [button.locator("circle"), button.locator("path")]) {
        await expect(stroke).toHaveCSS("stroke", buttonText);
      }
      expect(await outlinesOffScreen(page.locator("[data-account-disclosure] button")), "outlines off the screen").toEqual([]);
      await expectOutlineOnFocus(signOut);
      for (const tab of tabs) {
        await expectOutlineOnFocus(tab);
      }
      await expectOutlineOnFocus(button);
    });
  });
}

for (const [side, viewport, insets] of [
  ["upright", { width: 390, height: 844 }, { top: 47, right: 0, bottom: 34, left: 0 }],
  ["on its side", { width: 844, height: 390 }, { top: 0, right: 47, bottom: 21, left: 47 }],
] as const) {
  test.describe(`on a notched phone ${side}`, () => {
    test.use({ viewport, isMobile: true, hasTouch: true });

    test("the Account button sits in /sign-in's back button's row, under the top inset, and 16px inside the right one, as the cards' column, which the top bar's back button doesn't keep", async ({
      page,
    }) => {
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets });
      let back = { x: 0, y: 0, width: 0, height: 0 };
      await land(page, async () => {
        back = await boxOf(page.locator("[data-closer]"));
      });
      const box = await boxOf(accountButton(page));
      expect([box.y, box.height], "in the back button's row").toEqual([back.y, back.height]);
      expect(Math.round(viewport.width - box.x - box.width), "16px inside the right inset").toBe(16 + insets.right);
      expect(Math.round(viewport.width - back.x - back.width), "the back button, 16px from the edge").toBe(16);
    });

    if (side === "on its side") {
      test("the cards' column sits centred between the top and bottom insets", async ({ page }) => {
        const cdp = await page.context().newCDPSession(page);
        await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets });
        await land(page);
        const [heading, sandbox] = [await boxOf(appsHeading(page)), await boxOf(card(page, "Sandbox"))];
        const middle = (heading.y + sandbox.y + sandbox.height) / 2;
        const between = (insets.top + viewport.height - insets.bottom) / 2;
        expect(Math.abs(middle - between), "centred between the insets").toBeLessThanOrEqual(1);
      });
    }
  });
}

test.describe("tapping on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("a tap opens the panel, and a tap outside it closes it", async ({ page }) => {
    await land(page);
    await accountButton(page).tap();
    await expanded(page, true);
    await expect(accountPanel(page)).toBeVisible();
    await page.touchscreen.tap(195, 500);
    await expanded(page, false);
    await expect(await accountPanelOf(page)).toBeHidden();
  });
});
