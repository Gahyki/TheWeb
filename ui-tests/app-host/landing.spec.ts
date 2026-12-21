import { expect, type Locator, type Page } from "@playwright/test";
import appContract from "../../contract/app.json" with { type: "json" };
import { ACCOUNT_ROLES, type AccountRole, type MenuItem } from "../../src/contract/registration";
import { bottomOf, expectOutlineOnFocus, outlinesOffScreen, readSun, systemColor, waitForSunPhase } from "../helpers";
import { APP, newInvite, newMember, newPremium, SITE } from "./accounts";
import {
  ARCHIVE,
  ARCHIVE_LINK,
  accountButton,
  appsHeading,
  boxOf,
  CHECKING,
  card,
  cards,
  documentLoads,
  expectArchive,
  expectLanding,
  keep,
  markDocument,
  NO_APPS,
  openAccount,
  readableText,
  REGISTERED_NAMES,
  register,
  sameDocument,
  signIn,
  stubArchive,
  test,
} from "./appHost";

const signInForm = (page: Page) => page.getByRole("dialog", { name: "Sign in" });
const wordmark = (page: Page) => page.getByRole("button", { name: "gahyki" });

/** Where `part` is drawn, on how many lines its text runs, and how much room its text has left on its line. */
const layoutOf = (part: Locator) =>
  part.evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const lines = new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
    const { left, top, right, bottom, height, width } = node.getBoundingClientRect();
    // A card's title shares a row with its arrow: its room is the row's but the arrow's and the gap's.
    const row = node.parentElement;
    const style = row ? getComputedStyle(row) : null;
    const beside = row && style?.display === "flex" && style.flexDirection === "row" ? [...row.children].filter((child) => child !== node) : [];
    const taken = beside.reduce((sum, child) => sum + child.getBoundingClientRect().width + Number.parseFloat(style?.columnGap ?? "0"), 0);
    const room = row && beside.length > 0 ? row.clientWidth - taken : width;
    return { left, top, right, bottom, height, lines, spare: room - range.getBoundingClientRect().width };
  });

/** Asserts the card `link` shows `title`, then `line` under it, each on one line inside the card, with room for a slightly wider font. */
async function expectCardText(link: Locator, title: string, line: string) {
  const [box, titleBox, lineBox] = await Promise.all(
    [link, link.getByText(title, { exact: true }), link.getByText(line, { exact: true })].map(layoutOf),
  );
  expect([titleBox.lines, lineBox.lines], "the title and the line, one line each").toEqual([1, 1]);
  expect(lineBox.height, "the line drawn at its size").toBeGreaterThanOrEqual(12);
  expect(lineBox.top, "the line under the title").toBeGreaterThanOrEqual(titleBox.bottom);
  for (const [name, part] of [["the title", titleBox], ["the line", lineBox]] as const) {
    const inside = part.left >= box.left && part.top >= box.top && part.right <= box.right && part.bottom <= box.bottom;
    expect(inside, `${name} inside the card`).toBe(true);
    expect(part.spare, `${name}, 4px or more to spare`).toBeGreaterThanOrEqual(4);
  }
}

/** Asserts a member's line sits under the Apps heading at its left edge, on one line, on screen and clear of the Account button: beside the black hole, centred on it with the heading, or under it. */
async function expectNoAppsPlaced(page: Page, viewport: { width: number; height: number }, beside: boolean) {
  const none = page.getByText(NO_APPS, { exact: true });
  const [heading, line, button, hole] = [await boxOf(appsHeading(page)), await boxOf(none), await boxOf(accountButton(page)), await readSun(page)];
  expect(line.y, "under the heading").toBeGreaterThan(heading.y + heading.height);
  expect(line.x, "at the column's left edge").toBe(heading.x);
  expect((await layoutOf(none)).lines, "one line").toBe(1);
  const onScreen = line.x >= 0 && line.y >= 0 && line.x + line.width <= viewport.width && line.y + line.height <= viewport.height;
  expect(onScreen, "on screen").toBe(true);
  const apart = line.x >= button.x + button.width || line.x + line.width <= button.x || line.y >= button.y + button.height || line.y + line.height <= button.y;
  expect(apart, "clear of the Account button").toBe(true);
  if (beside) {
    expect(line.x, "right of the black hole").toBeGreaterThan(hole.x + hole.r);
    expect(Math.abs((heading.y + line.y + line.height) / 2 - hole.y), "the heading and the line centred on the black hole").toBeLessThanOrEqual(1);
  } else {
    expect(line.y, "under the black hole").toBeGreaterThan(hole.y + hole.r);
  }
}

/** Asserts the Apps heading stands out: white type at least `px` tall, with a glow, well over a card title's size. */
async function expectProminentHeading(page: Page, px: number) {
  const sizeOf = (part: Locator) => part.evaluate((node) => Number.parseFloat(getComputedStyle(node).fontSize));
  const heading = appsHeading(page);
  const first = cards(page).getByRole("link").first();
  const title = page.locator(`[id="${await first.getAttribute("aria-labelledby")}"]`);
  const [size, titleSize] = [await sizeOf(heading), await sizeOf(title)];
  expect(size, "the heading's type").toBeGreaterThanOrEqual(px);
  expect(size / titleSize, "over a card title's").toBeGreaterThanOrEqual(1.8);
  await expect(heading).toHaveCSS("color", "rgb(255, 255, 255)");
  await expect(heading, "its glow").not.toHaveCSS("text-shadow", "none");
}

async function openSignIn(page: Page) {
  await page.goto(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
}

test("after the code, the landing takes /sign-in's place in the same page, focused on the Apps heading; Enter, Escape and the wordmark keep it, and Sign out from the Account panel brings back /sign-in's form there", async ({
  page,
}) => {
  const premium = await newPremium();
  const loads = documentLoads(page);
  await openSignIn(page);
  await markDocument(page);
  await signIn(page, premium);
  await expectLanding(page, premium, "Premium");

  // Not a card, so one Enter too many after the code doesn't open the Archive.
  await stubArchive(page);
  await expect(appsHeading(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await wordmark(page).click();
  // Nothing moves on by itself: the landing stays, at "/".
  await page.waitForTimeout(1_000);
  await expectLanding(page, premium, "Premium");
  await waitForSunPhase(page, "formed");

  await (await openAccount(page)).getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(`${APP}/sign-in`);
  await expect(signInForm(page).getByLabel("Password")).toBeFocused();
  await expect(signInForm(page).getByLabel("Email")).toHaveValue(premium.email);
  await expect(signInForm(page).getByRole("status")).toHaveText("Signed out.");
  await expect(page.getByRole("navigation", { name: "Sections" })).toBeVisible();
  await expect(appsHeading(page)).toHaveCount(0);
  await expect(accountButton(page)).toHaveCount(0);
  await expect(page).toHaveTitle("Sign in — Jason Kim");
  expect(await sameDocument(page), "the same page").toBe(true);
  expect(loads, "one page load").toEqual([`${APP}/sign-in`]);

  await page.goto(`${APP}/`);
  await expect(page).toHaveURL(`${APP}/sign-in`);
});

for (const path of ["/", "/sign-in"]) {
  test(`signed in and loaded at ${path}, the page shows only the wordmark while /api/me answers, then the Account button and the cards in one frame, which hold still`, async ({
    page,
  }) => {
    const premium = await newPremium();
    await openSignIn(page);
    await signIn(page, premium);
    await expectLanding(page, premium, "Premium");

    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(`${APP}/api/me`, async (route) => {
      await held;
      await route.continue();
    });
    const loads = documentLoads(page);
    await page.goto(`${APP}${path}`);
    await waitForSunPhase(page, "formed");
    await expect(wordmark(page)).toBeVisible();
    await expect(signInForm(page)).toHaveAttribute("inert", "");
    await expect(page.getByRole("navigation")).toHaveCount(0);
    await expect(cards(page)).toHaveCount(0);
    await expect(accountButton(page)).toHaveCount(0);
    await expect(page.locator("[data-closer]")).toHaveCount(0);
    const wordmarkBox = await wordmark(page).boundingBox();
    await expect(page).toHaveURL(`${APP}${path}`);
    if (path === "/") {
      // "/" is the landing's address, which Escape keeps, also while it checks.
      await page.keyboard.press("Escape");
      await expect(signInForm(page), "after Escape").toHaveAttribute("inert", "");
      await expect(page.getByRole("navigation", { name: "Sections" }), "after Escape").toHaveCount(0);
    }

    // Each frame from here until the Account button first shows: where it and the card are in it.
    await page.evaluate((link) => {
      const boxOf = (selector: string) => document.querySelector(selector)?.getBoundingClientRect().toJSON() ?? null;
      const boxes = () => [boxOf("[data-account-button]"), boxOf(link)];
      const record = () => {
        const frame = boxes();
        if (frame[0]) {
          Object.assign(window, { __firstFrame: frame, __boxes: boxes });
        } else {
          requestAnimationFrame(record);
        }
      };
      requestAnimationFrame(record);
    }, ARCHIVE_LINK);
    release();
    await expectLanding(page, premium, "Premium");
    await expect(page.locator("[data-account-disclosure]")).not.toHaveAttribute("inert");
    await expect(appsHeading(page)).toBeFocused();
    expect(loads, "one page load").toEqual([`${APP}${path}`]);
    const [firstFrame, settled] = await page.evaluate(() => {
      const w = window as unknown as { __firstFrame: unknown; __boxes: () => unknown };
      return [w.__firstFrame, w.__boxes()];
    });
    expect(firstFrame, "the Account button and the card from the first frame, where they stay").toEqual(settled);
    const shownParts = [wordmark(page), accountButton(page), card(page, ARCHIVE.label)];
    const boxes = () => Promise.all(shownParts.map((part) => part.boundingBox()));
    const shown = await boxes();
    expect(shown[0], "the wordmark where the hold had it").toEqual(wordmarkBox);
    // Past the check's 5 s cap, which the answer called off.
    await page.waitForTimeout(8_000);
    await expectLanding(page, premium, "Premium");
    expect(await boxes(), "the wordmark, the Account button and the card where they first showed").toEqual(shown);
  });
}

test("if the session is gone when the landing checks /api/me, it shows /sign-in's form in its place", async ({ page }) => {
  const member = await newMember();
  await openSignIn(page);
  await signIn(page, member);
  await expectLanding(page, member, "Member");

  // The gate still lets the page in; its own check finds the session gone.
  await page.route(`${APP}/api/me`, (route) => route.fulfill({ status: 401, json: { error: "Sign in to continue.", code: "signed_out" } }));
  const loads = documentLoads(page);
  await page.goto(`${APP}/`);
  await expect(page).toHaveURL(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
  await expect(signInForm(page).getByLabel("Email")).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Sections" })).toBeVisible();
  await expect(appsHeading(page)).toHaveCount(0);
  await expect(accountButton(page)).toHaveCount(0);
  expect(loads, "one page load").toEqual([`${APP}/`]);
});

test("signed out, / goes to /sign-in, whose wordmark keeps the sign-in", async ({ page }) => {
  await page.goto(`${APP}/`);
  await expect(page).toHaveURL(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
  await markDocument(page);
  await wordmark(page).click();
  await page.waitForTimeout(1_000);
  await expect(page).toHaveURL(`${APP}/sign-in`);
  await expect(signInForm(page).getByLabel("Email")).toBeVisible();
  expect(await sameDocument(page), "the same page").toBe(true);
});

test("signed out at /sign-in, the form and the resume's tabs show once /api/me answers, with the wordmark in place; meanwhile screen readers hear that it checks", async ({
  page,
}) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`${APP}/api/me`, async (route) => {
    await held;
    await route.continue();
  });
  await openSignIn(page);
  await expect(signInForm(page)).toHaveAttribute("inert", "");
  await expect(page.getByRole("navigation", { name: "Sections" })).toHaveCount(0);
  await expect.poll(() => readableText(page), { message: "the hold's status, outside the inert form" }).toContain(CHECKING);
  const wordmarkBox = await wordmark(page).boundingBox();
  await expect(signInForm(page), "still held").toHaveAttribute("inert", "");
  release();
  await expect(signInForm(page)).not.toHaveAttribute("inert");
  await expect(signInForm(page).getByLabel("Email")).toBeFocused();
  await expect(page.getByRole("navigation", { name: "Sections" })).toBeVisible();
  expect(await wordmark(page).boundingBox(), "the wordmark where the hold's chrome had it").toEqual(wordmarkBox);
  expect(await readableText(page)).not.toContain(CHECKING);
  await expect(page).toHaveURL(`${APP}/sign-in`);
  await page.keyboard.press("Escape");
  // The sun re-forms on the app host first (transitions.spec.ts).
  await expect(page).toHaveURL(`${SITE}/system`, { timeout: 30_000 });
});

test("if /api/me doesn't answer in time, /sign-in shows its form and the resume's tabs, and a later answer with an account still goes on to the landing", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const member = await newMember();
  await openSignIn(page);
  await signIn(page, member);
  await expectLanding(page, member, "Member");

  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`${APP}/api/me`, async (route) => {
    await held;
    await route.continue();
  });
  const loads = documentLoads(page);
  await page.goto(`${APP}/sign-in`);
  await expect(signInForm(page)).toHaveAttribute("inert", "");
  // A ceiling: the cap runs on GSAP's clock, which slow frames hold back.
  await expect(signInForm(page).getByLabel("Email")).toBeFocused({ timeout: 90_000 });
  await expect(page.getByRole("navigation", { name: "Sections" })).toBeVisible();
  await expect(appsHeading(page)).toHaveCount(0);
  await expect(page).toHaveURL(`${APP}/sign-in`);

  release();
  await expectLanding(page, member, "Member");
  expect(loads, "one page load").toEqual([`${APP}/sign-in`]);
});

test("an invite link opened while /sign-in's check runs shows its registration with the resume's tabs, and its Sign in shows the form", async ({
  page,
}) => {
  const invite = await newInvite();
  const password = "a long passphrase for the app host";
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`${APP}/api/me`, async (route) => {
    await held;
    // The check that was held ends with its dialog, so its request may be gone.
    await route.continue().catch(() => {});
  });
  await openSignIn(page);
  await expect(signInForm(page)).toHaveAttribute("inert", "");
  await page.evaluate((token) => {
    window.location.hash = `invite=${token}`;
  }, invite.token);
  const dialog = page.getByRole("dialog", { name: "Create account" });
  await expect(dialog.getByLabel("Email")).toHaveValue(invite.email);
  await expect(page.getByRole("navigation", { name: "Sections" })).toBeVisible();
  await expect(page).toHaveURL(`${APP}/sign-in`);
  // Past the 5 s cap of the check the registration ended.
  await page.waitForTimeout(8_000);
  await expect(page).toHaveTitle("Create account — Jason Kim");
  release();

  const key = await register(page, invite, password);
  await dialog.getByRole("button", { name: "Sign in" }).click();
  await expect(signInForm(page)).not.toHaveAttribute("inert");
  await expect(signInForm(page).getByLabel("Email")).toHaveValue(invite.email);
  // signIn takes the setup key the page showed, as nextCode reads either form.
  await signIn(page, { email: invite.email, password, totpURI: key });
  await expectLanding(page, { ...invite, ...REGISTERED_NAMES }, "Member");
});

test("Back and Forward keep the landing at /, past the pages a held registration opened in place, and signed out, / is /sign-in", async ({
  page,
}) => {
  const invite = await newInvite();
  const password = "a long passphrase for the app host";
  await page.goto(`${APP}/sign-in#invite=${invite.token}`);
  await waitForSunPhase(page, "formed");
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(`${APP}/system`);
  await wordmark(page).click();
  await expect(page).toHaveURL(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
  const key = await register(page, invite, password);
  await page.getByRole("dialog", { name: "Create account" }).getByRole("button", { name: "Sign in" }).click();
  await signIn(page, { email: invite.email, password, totpURI: key });
  await expectLanding(page, { ...invite, ...REGISTERED_NAMES }, "Member");
  await markDocument(page);

  await page.goBack();
  await expectLanding(page, { ...invite, ...REGISTERED_NAMES }, "Member");
  await page.goForward();
  await expectLanding(page, { ...invite, ...REGISTERED_NAMES }, "Member");
  await page.goBack();
  await expectLanding(page, { ...invite, ...REGISTERED_NAMES }, "Member");

  await (await openAccount(page)).getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(`${APP}/sign-in`);
  // The entry the landing left ahead is "/", which signed out is /sign-in.
  await page.goForward();
  await expect(page).toHaveURL(`${APP}/sign-in`);
  await expect(signInForm(page).getByLabel("Email")).toBeVisible();
  await page.waitForTimeout(1_000);
  await expect(page).toHaveURL(`${APP}/sign-in`);
  expect(await sameDocument(page), "the same page").toBe(true);
});

test("a landing the browser kept checks /api/me again when shown: still signed in, it stays at / with the Account panel closed; signed out meanwhile, it shows /sign-in's form, hiding the account while it checks", async ({
  page,
}) => {
  const member = await newMember();
  await openSignIn(page);
  await signIn(page, member);
  await expectLanding(page, member, "Member");
  await markDocument(page);
  const showAgain = () =>
    page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
  await openAccount(page);
  await showAgain();
  await page.waitForTimeout(1_000);
  await expectLanding(page, member, "Member");
  await waitForSunPhase(page, "formed");

  // As another tab's Sign out would.
  const signOut = { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" };
  expect(await page.evaluate(async (init) => (await fetch("/api/auth/sign-out", init)).status, signOut)).toBe(200);
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`${APP}/api/me`, async (route) => {
    await held;
    await route.continue();
  });
  await showAgain();
  await expect(page.getByText(member.email, { exact: true })).toHaveCount(0);
  await expect(accountButton(page)).toHaveCount(0);
  await expect(appsHeading(page)).toHaveCount(0);
  await expect(page).toHaveURL(`${APP}/`);
  release();
  await expect(page).toHaveURL(`${APP}/sign-in`);
  await expect(signInForm(page).getByLabel("Email")).toBeFocused();
  await expect(page.getByRole("navigation", { name: "Sections" })).toBeVisible();
  await expect(page).toHaveTitle("Sign in — Jason Kim");
  expect(await sameDocument(page), "the same page").toBe(true);
});

test("Escape while /sign-in's check runs plays the way out, with the resume's chrome back", async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`${APP}/api/me`, async (route) => {
    await held;
    // The check ends with its dialog, so its request may be gone.
    await route.continue().catch(() => {});
  });
  await openSignIn(page);
  await expect(signInForm(page)).toHaveAttribute("inert", "");
  const asked = await keep(page, `${SITE}/system`);
  await page.keyboard.press("Escape");
  await expect.poll(asked, { message: "the app host never went to the site", timeout: 30_000 }).toBe(true);
  await expect(page.getByRole("navigation", { name: "Sections" })).toBeVisible();
  release();
});

test("signed in, back at /sign-in in the same page after Escape during its check, the page holds the form and the resume's tabs again until /api/me answers, then the landing", async ({
  page,
}) => {
  const member = await newMember();
  await openSignIn(page);
  await signIn(page, member);
  await expectLanding(page, member, "Member");

  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`${APP}/api/me`, async (route) => {
    await held;
    // The first check ends with its dialog, so its request may be gone.
    await route.continue().catch(() => {});
  });
  await openSignIn(page);
  await markDocument(page);
  await expect(signInForm(page)).toHaveAttribute("inert", "");
  const asked = await keep(page, `${SITE}/system`);
  await page.keyboard.press("Escape");
  await expect.poll(asked, { message: "the app host never went to the site", timeout: 30_000 }).toBe(true);
  await expect(page.getByRole("navigation", { name: "Sections" })).toBeVisible();
  await wordmark(page).click();
  await waitForSunPhase(page, "formed");
  await expect(page).toHaveURL(`${APP}/sign-in`);
  await expect(signInForm(page)).toHaveAttribute("inert", "");
  await expect(page.getByRole("navigation", { name: "Sections" })).toHaveCount(0);
  await page.waitForTimeout(1_000);
  await expect(signInForm(page), "still held").toHaveAttribute("inert", "");
  await expect(page.getByRole("navigation", { name: "Sections" }), "still no tabs").toHaveCount(0);

  release();
  await expectLanding(page, member, "Member");
  expect(await sameDocument(page), "the same page").toBe(true);
});

test("the card sits under the Apps heading, clear of the black hole: from the heading, Tab reaches the card and Shift+Tab the Account button, and Enter opens the Archive's sign-in in this tab", async ({
  page,
}) => {
  const premium = await newPremium();
  await openSignIn(page);
  await signIn(page, premium);
  await expectLanding(page, premium, "Premium");
  const heading = appsHeading(page);
  const archive = card(page, ARCHIVE.label);
  const [headingBox, cardBox] = [await heading.boundingBox(), await archive.boundingBox()];
  expect([cardBox?.x, cardBox?.width], "a lone card as wide as the column, the heading's").toEqual([headingBox?.x, headingBox?.width]);
  expect(cardBox?.y ?? 0, "under the heading").toBeGreaterThan(await bottomOf(heading));
  const hole = await readSun(page);
  expect(cardBox?.x ?? 0, "right of the black hole").toBeGreaterThan(hole.x + hole.r);
  await expectCardText(archive, ARCHIVE.label, ARCHIVE.description);
  await expectProminentHeading(page, 36);
  // The config's reduced motion: the card doesn't fade on hover or focus.
  await expect(archive).toHaveCSS("transition-property", "none");

  await expect(heading).toBeFocused();
  await expect(archive, "no focus ring yet").toHaveCSS("box-shadow", "none");
  await page.keyboard.press("Tab");
  await expect(archive).toBeFocused();
  await expect(archive, "its focus ring").not.toHaveCSS("box-shadow", "none");
  await page.keyboard.press("Shift+Tab");
  await expect(accountButton(page), "the heading is not a Tab stop").toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(wordmark(page)).toBeFocused();
  await stubArchive(page);
  const pages = page.context().pages().length;
  await archive.focus();
  await page.keyboard.press("Enter");
  await expectArchive(page);
  expect(page.context().pages(), "no new tab").toHaveLength(pages);
});

test("a member, whose role opens no app, sees one plain line under the Apps heading in place of cards, which describes the heading, where focus starts and Tab passes", async ({
  page,
}) => {
  const member = await newMember();
  await openSignIn(page);
  await signIn(page, member);
  await expectLanding(page, member, "Member");
  const [heading, none] = [appsHeading(page), page.getByText(NO_APPS, { exact: true })];
  await expect(heading).toBeFocused();
  await expect(heading).toHaveAccessibleDescription(NO_APPS);
  await expect(page.getByRole("link")).toHaveCount(0);
  expect(await none.evaluate((node) => node.tagName), "plain text, not a control").toBe("P");
  await page.keyboard.press("Shift+Tab");
  await expect(accountButton(page)).toBeFocused();
  await page.keyboard.press("Tab");
  expect(await page.evaluate(() => document.activeElement === document.body), "past the line, off the page").toBe(true);
});

test("under forced colors, the landing's card and wordmark keep a focus outline", async ({ page }) => {
  const premium = await newPremium();
  await openSignIn(page);
  await signIn(page, premium);
  await expectLanding(page, premium, "Premium");
  await page.emulateMedia({ forcedColors: "active" });
  const canvas = await systemColor(page, "Canvas");
  await expect(card(page, ARCHIVE.label), "on Canvas, not see-through").toHaveCSS("background-color", canvas);
  await expectOutlineOnFocus(card(page, ARCHIVE.label));
  await expectOutlineOnFocus(wordmark(page));
});

/** An app whose title and line have as many characters as contract/app.json's pages may have (backend AppPagesTest): 16 and 32. */
const LONGEST_APP = { href: "/journals", label: "Reading Journals", description: "Notes, lists and drafts to keep." };

/** A menu of two apps, the Archive first. */
const TWO_APPS = [ARCHIVE, LONGEST_APP];

/** Four apps, more than a phone on its side or a desktop zoomed to 400% shows at once. */
const FOUR_APPS = [
  ...TWO_APPS,
  { href: "/books", label: "Books", description: "Short notes." },
  { href: "/links", label: "Links", description: "Short notes." },
];

/** The pages in contract/app.json `role` may open, in order, as /api/me sends them. */
function menuFor(role: AccountRole): MenuItem[] {
  const rank = (name: string) => ACCOUNT_ROLES.indexOf(name as AccountRole);
  return appContract.appPages
    .filter((page) => rank(role) >= rank(page.minimumRole))
    .map(({ href, label, description }) => ({ href, label, description }));
}

/** Every page's card, from the owner's menu, then FOUR_APPS' made-up ones. */
const EVERY_APP = [...menuFor("owner"), ...FOUR_APPS.filter((made) => !appContract.appPages.some((page) => page.href === made.href))];

/** Asserts each card shows its title and its line on one line each. */
async function expectCardsText(page: Page, menu: readonly { label: string; description: string }[]) {
  for (const { label, description } of menu) {
    await expectCardText(card(page, label), label, description);
  }
}

/** From now on, /api/me answers with `menu` in place of the account's. */
async function answerMenu(page: Page, menu: unknown) {
  await page.unroute(`${APP}/api/me`);
  await page.route(`${APP}/api/me`, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), menu } });
  });
}

test("the cards follow /api/me's menu, in its order, and a menu in the old shape shows the line for no apps", async ({ page }) => {
  const member = await newMember();
  await openSignIn(page);
  await signIn(page, member);
  await expectLanding(page, member, "Member");

  await answerMenu(page, TWO_APPS);
  await page.goto(`${APP}/`);
  const links = cards(page).getByRole("link");
  await expect(links).toHaveCount(2);
  for (const [index, { href, label, description }] of TWO_APPS.entries()) {
    await expect(links.nth(index)).toHaveAccessibleName(label);
    await expect(links.nth(index)).toHaveAccessibleDescription(description);
    await expect(links.nth(index)).toHaveAttribute("href", href);
  }

  // What an API from before the cards sends, as after a rollback.
  await answerMenu(page, [{ path: "/notes", label: "Notes" }]);
  await page.goto(`${APP}/`);
  await expect(appsHeading(page)).toBeFocused();
  await expect(page.getByText(NO_APPS, { exact: true })).toBeVisible();
  await expect(page.getByRole("navigation")).toHaveCount(0);
  const panel = await openAccount(page);
  await expect(panel.getByText(member.email, { exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Sign out" })).toBeVisible();
});

test("with a registration held on a resume page, the app host's wordmark reopens it at /sign-in, not the site, with the resume's tabs", async ({
  page,
}) => {
  const invite = await newInvite();
  await page.goto(`${APP}/sign-in#invite=${invite.token}`);
  await waitForSunPhase(page, "formed");
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(`${APP}/system`);
  await wordmark(page).click();
  await expect(page).toHaveURL(`${APP}/sign-in`);
  await waitForSunPhase(page, "formed");
  await expect(page.getByRole("dialog", { name: "Create account" }).getByLabel("Email")).toHaveValue(invite.email);
  await expect(page.getByRole("navigation", { name: "Sections" })).toBeVisible();
});

for (const [device, viewport, beside, headingPx] of [
  ["phone", { width: 390, height: 844 }, false, 30],
  ["small phone", { width: 320, height: 568 }, false, 30],
  // An iPhone SE's.
  ["phone on its side", { width: 667, height: 375 }, true, 24],
  ["touch tablet", { width: 768, height: 1024 }, false, 30],
] as const) {
  test.describe(`on a ${device}`, () => {
    test.use({ viewport, isMobile: true, hasTouch: true });

    test(`the cards sit ${beside ? "beside the black hole, centred on it," : "under the black hole,"} as wide as the column, with no bottom bar, resume tabs or back button, and the card and wordmark work`, async ({
      page,
    }) => {
      const premium = await newPremium();
      await openSignIn(page);
      await markDocument(page);
      await signIn(page, premium);
      await expectLanding(page, premium, "Premium");

      const heading = appsHeading(page);
      const archive = card(page, ARCHIVE.label);
      const [headingBox, cardBox] = [await heading.boundingBox(), await archive.boundingBox()];
      expect(cardBox?.height ?? 0, "a 44px+ target").toBeGreaterThanOrEqual(44);
      expect([cardBox?.x, cardBox?.width], "as wide as the column").toEqual([headingBox?.x, headingBox?.width]);
      expect(cardBox?.y ?? 0, "under the heading").toBeGreaterThan(await bottomOf(heading));
      expect(await bottomOf(archive), "on screen").toBeLessThanOrEqual(viewport.height);
      const hole = await readSun(page);
      if (beside) {
        expect(cardBox?.x ?? 0, "right of the black hole").toBeGreaterThan(hole.x + hole.r);
        const right = (cardBox?.x ?? 0) + (cardBox?.width ?? 0);
        expect(viewport.width - right, "no room kept for a back button").toBeLessThan(56);
        const middle = ((headingBox?.y ?? 0) + (await bottomOf(archive))) / 2;
        expect(Math.abs(middle - hole.y), "the heading and the card centred on the black hole").toBeLessThanOrEqual(1);
      } else {
        expect(headingBox?.width, "the screen but 20px each side, up to 42rem").toBe(Math.min(672, viewport.width - 40));
        expect(viewport.height - (await bottomOf(archive)), "no room kept for a bottom bar").toBeLessThan(56);
        expect(cardBox?.y ?? 0, "under the black hole").toBeGreaterThan(hole.y + hole.r);
      }
      await expectCardText(archive, ARCHIVE.label, ARCHIVE.description);
      await expectProminentHeading(page, headingPx);
      await page.emulateMedia({ forcedColors: "active" });
      expect(await outlinesOffScreen(cards(page).getByRole("link")), "forced-colors outlines off the screen").toEqual([]);
      await expectOutlineOnFocus(wordmark(page));
      await page.emulateMedia({ forcedColors: null });

      await wordmark(page).tap();
      await page.waitForTimeout(1_000);
      await expectLanding(page, premium, "Premium");
      expect(await sameDocument(page), "the same page").toBe(true);

      await stubArchive(page);
      await archive.tap();
      await expectArchive(page);
    });

    const inARow = device === "touch tablet";
    test(`a member's line sits ${beside ? "beside the black hole" : "under the black hole"}; the first two cards ${inARow ? "share a row, half the column each" : "stack, each as wide as the column"}, and every page's title and line, and ones with as many characters as they may have, take one line each`, async ({
      page,
    }) => {
      const member = await newMember();
      await openSignIn(page);
      await signIn(page, member);
      await expectLanding(page, member, "Member");
      await expectNoAppsPlaced(page, viewport, beside);
      await answerMenu(page, EVERY_APP);
      await page.goto(`${APP}/`);
      await expect(cards(page).getByRole("link")).toHaveCount(EVERY_APP.length);
      const column = await appsHeading(page).boundingBox();
      const [first, second] = [await card(page, EVERY_APP[0].label).boundingBox(), await card(page, EVERY_APP[1].label).boundingBox()];
      await expectCardsText(page, EVERY_APP);
      if (inARow) {
        const half = ((column?.width ?? 0) - 12) / 2;
        expect([first?.x, first?.width, second?.width], "half the column each").toEqual([column?.x, half, half]);
        expect([second?.x, second?.y], "in one row, 12px apart").toEqual([(first?.x ?? 0) + half + 12, first?.y]);
      } else {
        const full = [column?.x, column?.width];
        expect([first?.x, first?.width, second?.x, second?.width], "as wide as the column").toEqual([
          ...full,
          ...full,
        ]);
        expect(second?.y ?? 0, "the second under the first").toBeGreaterThan(await bottomOf(card(page, EVERY_APP[0].label)));
      }
    });
  });
}

for (const [size, viewport, columns] of [
  // A window on half of a 1600px screen.
  ["narrow desktop window", { width: 800, height: 600 }, 1],
  ["desktop", { width: 1280, height: 720 }, 1],
  ["larger desktop", { width: 1440, height: 900 }, 2],
  ["full HD desktop", { width: 1920, height: 1080 }, 2],
  ["short desktop window", { width: 1280, height: 400 }, 1],
] as const) {
  test.describe(`on a ${size} ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    test("a member's line sits beside the black hole, centred on it with the heading, and never under the Account button", async ({ page }) => {
      const member = await newMember();
      await openSignIn(page);
      await signIn(page, member);
      await expectLanding(page, member, "Member");
      await expectNoAppsPlaced(page, viewport, true);
    });

    for (const menu of [TWO_APPS.slice(0, 1), FOUR_APPS]) {
      const fits = !(menu.length > 1 && viewport.height < 500);
      test(`${menu.length === 1 ? "the card fills" : `four cards in ${columns === 1 ? "one column" : "two columns"} fill`} the right half beside the black hole, under a heading that stands out, ${fits ? "centred on the hole" : "and scroll on screen by keyboard"}, and none is ever under the Account button`, async ({
        page,
      }) => {
        const premium = await newPremium();
        await openSignIn(page);
        await signIn(page, premium);
        await expectLanding(page, premium, "Premium");
        if (menu.length > 1) {
          await answerMenu(page, menu);
          await page.goto(`${APP}/`);
        }
        const links = cards(page).getByRole("link");
        await expect(links).toHaveCount(menu.length);
        await expect(appsHeading(page)).toBeFocused();
        await expectProminentHeading(page, 36);
        await expectCardsText(page, menu);

        const [hole, column, button] = [await readSun(page), await boxOf(appsHeading(page)), await boxOf(accountButton(page))];
        const half = viewport.width / 2;
        expect(column.x, "in the right half, clear of the black hole").toBeGreaterThanOrEqual(Math.max(half, hole.x + hole.r));
        expect(column.width, "the right half but a gutter and the Account button's 80px, or 46rem").toBeGreaterThanOrEqual(Math.min(736, half - 128));
        expect(column.width, "46rem at most").toBeLessThanOrEqual(736);
        expect(Math.abs(column.x + column.width / 2 - (half + viewport.width) / 2), "about its middle").toBeLessThanOrEqual(32);
        expect(column.x + column.width, "16px or more left of the Account button").toBeLessThanOrEqual(button.x - 16);

        const boxes = await Promise.all(menu.map((app) => boxOf(card(page, app.label))));
        // A lone card fills the column.
        const across = Math.min(columns, menu.length);
        const width = (column.width - 16 * (across - 1)) / across;
        for (const [index, box] of boxes.entries()) {
          const [row, place] = [Math.floor(index / across), index % across];
          expect([box.x, box.width], `${menu[index].label}, in its column`).toEqual([column.x + place * (width + 16), width]);
          const above = row === 0 ? column.y + column.height + 32 : boxes[index - across].y + boxes[index - across].height + 16;
          expect(box.y, `${menu[index].label}, in its row`).toBe(above);
        }
        expect(boxes.map((box) => box.height), "one height").toEqual(boxes.map(() => boxes[0].height));
        const bottom = await bottomOf(links.last());
        if (fits) {
          expect(Math.abs((column.y + bottom) / 2 - hole.y), "the heading and the cards centred on the black hole").toBeLessThanOrEqual(1);
          return;
        }
        expect(bottom, "taller than the window").toBeGreaterThan(viewport.height);
        expect(column.y, "starting on screen").toBeGreaterThanOrEqual(0);
        const onScreen = async (app: (typeof menu)[number]) => {
          const box = await boxOf(card(page, app.label));
          return box.y >= 0 && box.y + box.height <= viewport.height;
        };
        for (const app of menu) {
          await page.keyboard.press("Tab");
          await expect(card(page, app.label)).toBeFocused();
          expect(await onScreen(app), `${app.label}, focused, on screen`).toBe(true);
        }
        for (const app of menu.slice(0, -1).reverse()) {
          await page.keyboard.press("Shift+Tab");
          await expect(card(page, app.label)).toBeFocused();
          expect(await onScreen(app), `${app.label}, focused, on screen`).toBe(true);
        }
      });
    }
  });
}

test("at each desktop width where the cards are narrowest, from 769px, every page's title and line, and ones with as many characters as they may have, take one line each, and the cards one height", async ({
  page,
}) => {
  const member = await newMember();
  await openSignIn(page);
  await signIn(page, member);
  await expectLanding(page, member, "Member");
  await answerMenu(page, EVERY_APP);
  await page.goto(`${APP}/`);
  const links = cards(page).getByRole("link");
  await expect(links).toHaveCount(EVERY_APP.length);
  const setWidth = (width: number) => page.setViewportSize({ width, height: 900 });
  const twoColumns = async () => (await boxOf(links.nth(1))).y === (await boxOf(links.nth(0))).y;
  // The narrowest width with two columns, by halving between one column at 769px and two at 2560px.
  let [one, two] = [769, 2560];
  await setWidth(one);
  expect(await twoColumns(), `one column at ${one}px`).toBe(false);
  await setWidth(two);
  expect(await twoColumns(), `two columns at ${two}px`).toBe(true);
  while (two - one > 1) {
    const middle = Math.floor((one + two) / 2);
    await setWidth(middle);
    if (await twoColumns()) {
      two = middle;
    } else {
      one = middle;
    }
  }
  // Each edge: the cards' type grows at 1024px, and from `two` they take two columns, their narrowest.
  for (const width of [769, 1023, 1024, one, two, 2560]) {
    await setWidth(width);
    await expectCardsText(page, EVERY_APP);
    const heights = await links.evaluateAll((all) => all.map((link) => link.getBoundingClientRect().height));
    expect(heights, `${width}px wide, one height`).toEqual(heights.map(() => heights[0]));
  }
});

test.describe("on a full HD desktop 1920x1080", () => {
  test.use({ viewport: { width: 1920, height: 1080 } });

  test("signed out, /sign-in's form keeps its own column, not the landing's: 576px wide at the right edge", async ({ page }) => {
    await openSignIn(page);
    const form = signInForm(page);
    await expect(form).not.toHaveAttribute("inert");
    await expect(form.getByLabel("Email")).toBeFocused();
    const [box, email] = [await boxOf(form), await boxOf(form.getByLabel("Email"))];
    expect([box.x, box.width], "36rem wide, at the right edge").toEqual([1920 - 576, 576]);
    expect([email.x, email.width], "the Email field inside its 40px each side").toEqual([1920 - 576 + 40, 576 - 80]);
  });
});

for (const [device, viewport, touch] of [
  ["phone on its side", { width: 667, height: 375 }, true],
  // Stacked under the black hole.
  ["desktop zoomed to 400%", { width: 320, height: 256 }, false],
] as const) {
  test.describe(`on a ${device}`, () => {
    test.use({ viewport, isMobile: touch, hasTouch: touch });

    test("a member's line sits on screen, clear of the Account button; four cards, taller than the window, start below the Account button, and by keyboard scroll back up to below it, never under it", async ({
      page,
    }) => {
      const member = await newMember();
      await openSignIn(page);
      await signIn(page, member);
      await expectLanding(page, member, "Member");
      await expectNoAppsPlaced(page, viewport, device === "phone on its side");
      await answerMenu(page, FOUR_APPS);
      await page.goto(`${APP}/`);
      const links = cards(page).getByRole("link");
      await expect(links).toHaveCount(4);
      await expect(appsHeading(page)).toBeFocused();
      const buttonBottom = await bottomOf(accountButton(page));
      const top = async (part: Locator) => (await part.boundingBox())?.y ?? 0;
      expect(await bottomOf(links.last()), "taller than the window").toBeGreaterThan(viewport.height);
      expect(await top(links.first()), "the first card below the Account button").toBeGreaterThan(buttonBottom);
      for (const app of FOUR_APPS) {
        await page.keyboard.press("Tab");
        await expect(card(page, app.label)).toBeFocused();
      }
      for (const app of FOUR_APPS.slice(0, -1).reverse()) {
        await page.keyboard.press("Shift+Tab");
        await expect(card(page, app.label)).toBeFocused();
        expect(await top(card(page, app.label)), `${app.label}, focused, below it`).toBeGreaterThan(buttonBottom);
      }
    });
  });
}

test.describe("full motion", () => {
  test.use({ reducedMotion: "no-preference", viewport: { width: 960, height: 600 } });

  test("when a kept landing's check answers with focus on the wordmark, the cards fade in after the Account button, never ahead of it", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const premium = await newPremium();
    await openSignIn(page);
    await signIn(page, premium);
    await expectLanding(page, premium, "Premium");

    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    await page.route(`${APP}/api/me`, async (route) => {
      await held;
      await route.continue();
    });
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    await expect(cards(page)).toHaveCount(0);
    // As after a Tab while it checks, so the panel takes no focus when it shows, which would read its style first.
    await wordmark(page).focus();
    // Each frame from the one the Account button first shows in: how opaque it and the card are drawn.
    await page.evaluate((link) => {
      const opacityOf = (selector: string) => {
        const part = document.querySelector(selector);
        let opacity = part ? 1 : 0;
        for (let node = part; node; node = node.parentElement) {
          opacity *= Number(getComputedStyle(node).opacity);
        }
        return opacity;
      };
      const frames: number[][] = [];
      const record = () => {
        if (document.querySelector("[data-account-button]")) {
          frames.push([opacityOf("[data-account-button]"), opacityOf(link)]);
        }
        if (frames.at(-1)?.[1] !== 1) {
          requestAnimationFrame(record);
        }
      };
      Object.assign(window, { __frames: frames });
      requestAnimationFrame(record);
    }, ARCHIVE_LINK);
    release();
    await expectLanding(page, premium, "Premium");
    const frames = await page.evaluate(() => (window as unknown as { __frames: number[][] }).__frames);
    expect(frames[0]?.[1], "the card hidden in the Account button's first frame").toBe(0);
    expect(frames[0]?.[0], "the button fading in too").toBeLessThan(1);
    expect(
      frames.filter(([button, archive]) => archive > button),
      "no frame with the card more opaque than the Account button",
    ).toEqual([]);
    expect(frames.some(([button, archive]) => button > archive), "the button ahead of the card").toBe(true);
  });

  test("loaded at / with /api/me answering while the hole still forms, the Account button takes neither focus nor a click until the cards show", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const premium = await newPremium();
    await openSignIn(page);
    await signIn(page, premium);
    await expectLanding(page, premium, "Premium");

    // Each frame of the next load with the Account button there and the cards not yet shown: whether it took focus or a click.
    await page.addInitScript((link) => {
      const early: { focused: boolean; hit: boolean }[] = [];
      Object.assign(window, { __early: early });
      const record = () => {
        const archive = document.querySelector(link);
        if (archive && !archive.closest("[inert]")) {
          return;
        }
        const button = document.querySelector<HTMLElement>("[data-account-button]");
        if (button) {
          button.focus({ preventScroll: true });
          const focused = document.activeElement === button;
          if (focused) {
            button.blur();
          }
          const { left, top, width, height } = button.getBoundingClientRect();
          const hit = Boolean(document.elementFromPoint(left + width / 2, top + height / 2)?.closest("[data-account-button]"));
          early.push({ focused, hit });
        }
        requestAnimationFrame(record);
      };
      requestAnimationFrame(record);
    }, ARCHIVE_LINK);
    await page.goto(`${APP}/`);
    await expectLanding(page, premium, "Premium");
    const early = await page.evaluate(() => (window as unknown as { __early: { focused: boolean; hit: boolean }[] }).__early);
    expect(early.length, "frames with /api/me answered and the hole still forming").toBeGreaterThan(0);
    expect(
      early.filter(({ focused, hit }) => focused || hit),
      "frames where the hidden button took focus or a click",
    ).toEqual([]);
  });
});
