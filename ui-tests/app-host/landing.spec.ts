import { expect, type Locator, type Page } from "@playwright/test";
import { bottomOf, expectOutlineOnFocus, outlinesOffScreen, readSun, systemColor, waitForSunPhase } from "../helpers";
import { APP, newInvite, newMember, SITE } from "./accounts";
import {
  accountButton,
  appsHeading,
  CHECKING,
  card,
  cards,
  documentLoads,
  expectLanding,
  expectSandbox,
  keep,
  markDocument,
  openAccount,
  readableText,
  register,
  SANDBOX_LINE,
  sameDocument,
  signIn,
  test,
} from "./appHost";

const signInForm = (page: Page) => page.getByRole("dialog", { name: "Sign in" });
const wordmark = (page: Page) => page.getByRole("button", { name: "gahyki" });

/** Where `part` is drawn, and on how many lines its text runs. */
const layoutOf = (part: Locator) =>
  part.evaluate((node) => {
    const range = document.createRange();
    range.selectNodeContents(node);
    const lines = new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size;
    const { left, top, right, bottom, height } = node.getBoundingClientRect();
    return { left, top, right, bottom, height, lines };
  });

/** Asserts the card `link` shows `title`, then `line` under it, each on one line inside the card. */
async function expectCardText(link: Locator, title: string, line: string) {
  const [box, titleBox, lineBox] = await Promise.all(
    [link, link.getByText(title, { exact: true }), link.getByText(line, { exact: true })].map(layoutOf),
  );
  expect([titleBox.lines, lineBox.lines], "the title and the line, one line each").toEqual([1, 1]);
  expect(lineBox.height, "the line drawn at its size").toBeGreaterThanOrEqual(12);
  expect(lineBox.top, "the line under the title").toBeGreaterThanOrEqual(titleBox.bottom);
  for (const part of [titleBox, lineBox]) {
    const inside = part.left >= box.left && part.top >= box.top && part.right <= box.right && part.bottom <= box.bottom;
    expect(inside, "inside the card").toBe(true);
  }
}

async function openVoid(page: Page) {
  await page.goto(`${APP}/void`);
  await waitForSunPhase(page, "formed");
}

test("after the code, the landing takes /void's place in the same page, focused on the Apps heading; Enter, Escape and the wordmark keep it, and Sign out from the Account panel brings back /void's form there", async ({
  page,
}) => {
  const member = await newMember();
  const loads = documentLoads(page);
  await openVoid(page);
  await markDocument(page);
  await signIn(page, member);
  await expectLanding(page, member, "Member");

  // Not a card, so one Enter too many after the code doesn't open an app.
  await expect(appsHeading(page)).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await wordmark(page).click();
  // Nothing moves on by itself: the landing stays, at "/".
  await page.waitForTimeout(1_000);
  await expectLanding(page, member, "Member");
  await waitForSunPhase(page, "formed");

  await (await openAccount(page)).getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(`${APP}/void`);
  await expect(signInForm(page).getByLabel("Password")).toBeFocused();
  await expect(signInForm(page).getByLabel("Email")).toHaveValue(member.email);
  await expect(signInForm(page).getByRole("status")).toHaveText("Signed out.");
  await expect(page.getByRole("navigation", { name: "Sections" })).toBeVisible();
  await expect(cards(page)).toHaveCount(0);
  await expect(accountButton(page)).toHaveCount(0);
  await expect(page).toHaveTitle("Sign in — Jason Kim");
  expect(await sameDocument(page), "the same page").toBe(true);
  expect(loads, "one page load").toEqual([`${APP}/void`]);

  await page.goto(`${APP}/`);
  await expect(page).toHaveURL(`${APP}/void`);
});

for (const path of ["/", "/void"]) {
  test(`signed in and loaded at ${path}, the page shows only the wordmark while /api/me answers, then the Account button and the cards in one frame, which hold still`, async ({
    page,
  }) => {
    const member = await newMember();
    await openVoid(page);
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
    await page.evaluate(() => {
      const boxOf = (selector: string) => document.querySelector(selector)?.getBoundingClientRect().toJSON() ?? null;
      const boxes = () => [boxOf("[data-account-button]"), boxOf('nav a[href="/sandbox"]')];
      const record = () => {
        const frame = boxes();
        if (frame[0]) {
          Object.assign(window, { __firstFrame: frame, __boxes: boxes });
        } else {
          requestAnimationFrame(record);
        }
      };
      requestAnimationFrame(record);
    });
    release();
    await expectLanding(page, member, "Member");
    await expect(page.locator("[data-account-disclosure]")).not.toHaveAttribute("inert");
    await expect(appsHeading(page)).toBeFocused();
    expect(loads, "one page load").toEqual([`${APP}${path}`]);
    const [firstFrame, settled] = await page.evaluate(() => {
      const w = window as unknown as { __firstFrame: unknown; __boxes: () => unknown };
      return [w.__firstFrame, w.__boxes()];
    });
    expect(firstFrame, "the Account button and the card from the first frame, where they stay").toEqual(settled);
    const shownParts = [wordmark(page), accountButton(page), card(page, "Sandbox")];
    const boxes = () => Promise.all(shownParts.map((part) => part.boundingBox()));
    const shown = await boxes();
    expect(shown[0], "the wordmark where the hold had it").toEqual(wordmarkBox);
    // Past the check's 5 s cap, which the answer called off.
    await page.waitForTimeout(8_000);
    await expectLanding(page, member, "Member");
    expect(await boxes(), "the wordmark, the Account button and the card where they first showed").toEqual(shown);
  });
}

test("if the session is gone when the landing checks /api/me, it shows /void's sign-in in its place", async ({ page }) => {
  const member = await newMember();
  await openVoid(page);
  await signIn(page, member);
  await expectLanding(page, member, "Member");

  // The gate still lets the page in; its own check finds the session gone.
  await page.route(`${APP}/api/me`, (route) => route.fulfill({ status: 401, json: { error: "Sign in to continue.", code: "signed_out" } }));
  const loads = documentLoads(page);
  await page.goto(`${APP}/`);
  await expect(page).toHaveURL(`${APP}/void`);
  await waitForSunPhase(page, "formed");
  await expect(signInForm(page).getByLabel("Email")).toBeVisible();
  await expect(page.getByRole("navigation", { name: "Sections" })).toBeVisible();
  await expect(cards(page)).toHaveCount(0);
  await expect(accountButton(page)).toHaveCount(0);
  expect(loads, "one page load").toEqual([`${APP}/`]);
});

test("signed out, / goes to /void, whose wordmark keeps the sign-in", async ({ page }) => {
  await page.goto(`${APP}/`);
  await expect(page).toHaveURL(`${APP}/void`);
  await waitForSunPhase(page, "formed");
  await markDocument(page);
  await wordmark(page).click();
  await page.waitForTimeout(1_000);
  await expect(page).toHaveURL(`${APP}/void`);
  await expect(signInForm(page).getByLabel("Email")).toBeVisible();
  expect(await sameDocument(page), "the same page").toBe(true);
});

test("signed out at /void, the form and the resume's tabs show once /api/me answers, with the wordmark in place; meanwhile screen readers hear that it checks", async ({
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
  await openVoid(page);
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
  await expect(page).toHaveURL(`${APP}/void`);
  await page.keyboard.press("Escape");
  // The sun re-forms on the app host first (transitions.spec.ts).
  await expect(page).toHaveURL(`${SITE}/system`, { timeout: 30_000 });
});

test("if /api/me doesn't answer in time, /void shows its form and the resume's tabs, and a later answer with an account still goes on to the landing", async ({
  page,
}) => {
  test.setTimeout(120_000);
  const member = await newMember();
  await openVoid(page);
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
  await page.goto(`${APP}/void`);
  await expect(signInForm(page)).toHaveAttribute("inert", "");
  // A ceiling: the cap runs on GSAP's clock, which slow frames hold back.
  await expect(signInForm(page).getByLabel("Email")).toBeFocused({ timeout: 90_000 });
  await expect(page.getByRole("navigation", { name: "Sections" })).toBeVisible();
  await expect(cards(page)).toHaveCount(0);
  await expect(page).toHaveURL(`${APP}/void`);

  release();
  await expectLanding(page, member, "Member");
  expect(loads, "one page load").toEqual([`${APP}/void`]);
});

test("an invite link opened while /void's check runs shows its registration with the resume's tabs, and its Sign in shows the form", async ({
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
  await openVoid(page);
  await expect(signInForm(page)).toHaveAttribute("inert", "");
  await page.evaluate((token) => {
    window.location.hash = `invite=${token}`;
  }, invite.token);
  const dialog = page.getByRole("dialog", { name: "Create account" });
  await expect(dialog.getByLabel("Email")).toHaveValue(invite.email);
  await expect(page.getByRole("navigation", { name: "Sections" })).toBeVisible();
  await expect(page).toHaveURL(`${APP}/void`);
  // Past the 5 s cap of the check the registration ended.
  await page.waitForTimeout(8_000);
  await expect(page).toHaveTitle("Create account — Jason Kim");
  release();

  const key = await register(page, invite, password);
  await dialog.getByRole("button", { name: "Sign in" }).click();
  await expect(signInForm(page)).not.toHaveAttribute("inert");
  await expect(signInForm(page).getByLabel("Email")).toHaveValue(invite.email);
  // totpCode reads a setup key too.
  await signIn(page, { email: invite.email, password, totpURI: key });
  await expectLanding(page, invite, "Member");
});

test("Back and Forward keep the landing at /, past the pages a held registration opened in place, and signed out, / is /void", async ({
  page,
}) => {
  const invite = await newInvite();
  const password = "a long passphrase for the app host";
  await page.goto(`${APP}/void#invite=${invite.token}`);
  await waitForSunPhase(page, "formed");
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(`${APP}/system`);
  await wordmark(page).click();
  await expect(page).toHaveURL(`${APP}/void`);
  await waitForSunPhase(page, "formed");
  const key = await register(page, invite, password);
  await page.getByRole("dialog", { name: "Create account" }).getByRole("button", { name: "Sign in" }).click();
  await signIn(page, { email: invite.email, password, totpURI: key });
  await expectLanding(page, invite, "Member");
  await markDocument(page);

  await page.goBack();
  await expectLanding(page, invite, "Member");
  await page.goForward();
  await expectLanding(page, invite, "Member");
  await page.goBack();
  await expectLanding(page, invite, "Member");

  await (await openAccount(page)).getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(`${APP}/void`);
  // The entry the landing left ahead is "/", which signed out is /void's sign-in.
  await page.goForward();
  await expect(page).toHaveURL(`${APP}/void`);
  await expect(signInForm(page).getByLabel("Email")).toBeVisible();
  await page.waitForTimeout(1_000);
  await expect(page).toHaveURL(`${APP}/void`);
  expect(await sameDocument(page), "the same page").toBe(true);
});

test("a landing the browser kept checks /api/me again when shown: still signed in, it stays at / with the Account panel closed; signed out meanwhile, it shows /void's form, hiding the account while it checks", async ({
  page,
}) => {
  const member = await newMember();
  await openVoid(page);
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
  await expect(cards(page)).toHaveCount(0);
  await expect(page).toHaveURL(`${APP}/`);
  release();
  await expect(page).toHaveURL(`${APP}/void`);
  await expect(signInForm(page).getByLabel("Email")).toBeFocused();
  await expect(page.getByRole("navigation", { name: "Sections" })).toBeVisible();
  await expect(page).toHaveTitle("Sign in — Jason Kim");
  expect(await sameDocument(page), "the same page").toBe(true);
});

test("Escape while /void's check runs plays the way out, with the resume's chrome back", async ({ page }) => {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(`${APP}/api/me`, async (route) => {
    await held;
    // The check ends with its dialog, so its request may be gone.
    await route.continue().catch(() => {});
  });
  await openVoid(page);
  await expect(signInForm(page)).toHaveAttribute("inert", "");
  const asked = await keep(page, `${SITE}/system`);
  await page.keyboard.press("Escape");
  await expect.poll(asked, { message: "the app host never went to the site", timeout: 30_000 }).toBe(true);
  await expect(page.getByRole("navigation", { name: "Sections" })).toBeVisible();
  release();
});

test("signed in, back at /void in the same page after Escape during its check, the page holds the form and the resume's tabs again until /api/me answers, then the landing", async ({
  page,
}) => {
  const member = await newMember();
  await openVoid(page);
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
  await openVoid(page);
  await markDocument(page);
  await expect(signInForm(page)).toHaveAttribute("inert", "");
  const asked = await keep(page, `${SITE}/system`);
  await page.keyboard.press("Escape");
  await expect.poll(asked, { message: "the app host never went to the site", timeout: 30_000 }).toBe(true);
  await expect(page.getByRole("navigation", { name: "Sections" })).toBeVisible();
  await wordmark(page).click();
  await waitForSunPhase(page, "formed");
  await expect(page).toHaveURL(`${APP}/void`);
  await expect(signInForm(page)).toHaveAttribute("inert", "");
  await expect(page.getByRole("navigation", { name: "Sections" })).toHaveCount(0);
  await page.waitForTimeout(1_000);
  await expect(signInForm(page), "still held").toHaveAttribute("inert", "");
  await expect(page.getByRole("navigation", { name: "Sections" }), "still no tabs").toHaveCount(0);

  release();
  await expectLanding(page, member, "Member");
  expect(await sameDocument(page), "the same page").toBe(true);
});

test("the cards sit under the Apps heading, clear of the black hole: from the heading, Tab reaches the card and Shift+Tab the Account button, and Enter opens the card's page", async ({
  page,
}) => {
  const member = await newMember();
  await openVoid(page);
  await signIn(page, member);
  await expectLanding(page, member, "Member");
  const heading = appsHeading(page);
  const sandbox = card(page, "Sandbox");
  const [headingBox, cardBox] = [await heading.boundingBox(), await sandbox.boundingBox()];
  expect(cardBox?.x, "lined up with the heading").toBe(headingBox?.x);
  expect(cardBox?.y ?? 0, "under the heading").toBeGreaterThan(await bottomOf(heading));
  expect(cardBox?.width, "a card's width, 15rem, not the column's").toBe(240);
  const hole = await readSun(page);
  expect(cardBox?.x ?? 0, "right of the black hole").toBeGreaterThan(hole.x + hole.r);
  await expectCardText(sandbox, "Sandbox", SANDBOX_LINE);
  // The config's reduced motion: the card doesn't fade on hover or focus.
  await expect(sandbox).toHaveCSS("transition-property", "none");

  await expect(heading).toBeFocused();
  await expect(sandbox, "no focus ring yet").toHaveCSS("box-shadow", "none");
  await page.keyboard.press("Tab");
  await expect(sandbox).toBeFocused();
  await expect(sandbox, "its focus ring").not.toHaveCSS("box-shadow", "none");
  await page.keyboard.press("Shift+Tab");
  await expect(accountButton(page), "the heading is not a Tab stop").toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(wordmark(page)).toBeFocused();
  await sandbox.focus();
  await page.keyboard.press("Enter");
  await expectSandbox(page, member, "Member");
});

test("under forced colors, the landing's card and wordmark keep a focus outline", async ({ page }) => {
  const member = await newMember();
  await openVoid(page);
  await signIn(page, member);
  await expectLanding(page, member, "Member");
  await page.emulateMedia({ forcedColors: "active" });
  const canvas = await systemColor(page, "Canvas");
  await expect(card(page, "Sandbox"), "on Canvas, not see-through").toHaveCSS("background-color", canvas);
  await expectOutlineOnFocus(card(page, "Sandbox"));
  await expectOutlineOnFocus(wordmark(page));
});

/** A menu of two apps, the sandbox first. */
const TWO_APPS = [
  { href: "/sandbox", label: "Sandbox", description: SANDBOX_LINE },
  { href: "/notes", label: "Notes", description: "Short notes." },
];

/** Four apps, more than a phone on its side or a desktop zoomed to 400% shows at once. */
const FOUR_APPS = [
  ...TWO_APPS,
  { href: "/books", label: "Books", description: "Short notes." },
  { href: "/links", label: "Links", description: "Short notes." },
];

/** From now on, /api/me answers with `menu` in place of the account's. */
async function answerMenu(page: Page, menu: unknown) {
  await page.unroute(`${APP}/api/me`);
  await page.route(`${APP}/api/me`, async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), menu } });
  });
}

test("the cards follow /api/me's menu: on a desktop two keep a card's width and share a row, and a menu in the old shape shows no Apps", async ({
  page,
}) => {
  const member = await newMember();
  await openVoid(page);
  await signIn(page, member);
  await expectLanding(page, member, "Member");

  await answerMenu(page, TWO_APPS);
  await page.goto(`${APP}/`);
  await expect(cards(page).getByRole("link")).toHaveCount(2);
  const [first, second] = [await card(page, "Sandbox").boundingBox(), await card(page, "Notes").boundingBox()];
  expect([first?.width, second?.width], "a card's width each").toEqual([240, 240]);
  expect([second?.x, second?.y], "in one row, 12px apart").toEqual([(first?.x ?? 0) + 252, first?.y]);

  // What an API from before the cards sends, as after a rollback: with no heading, focus starts on the Account button.
  await answerMenu(page, [{ path: "/sandbox", label: "Sandbox" }]);
  await page.goto(`${APP}/`);
  await expect(accountButton(page)).toBeFocused();
  const panel = await openAccount(page);
  await expect(panel.getByText(member.email, { exact: true })).toBeVisible();
  await expect(panel.getByRole("button", { name: "Sign out" })).toBeVisible();
  await expect(appsHeading(page)).toHaveCount(0);
  await expect(page.getByRole("navigation")).toHaveCount(0);
});

test("with a registration held on a resume page, the app host's wordmark reopens it at /void, not the site, with the resume's tabs", async ({
  page,
}) => {
  const invite = await newInvite();
  await page.goto(`${APP}/void#invite=${invite.token}`);
  await waitForSunPhase(page, "formed");
  await page.keyboard.press("Escape");
  await expect(page).toHaveURL(`${APP}/system`);
  await wordmark(page).click();
  await expect(page).toHaveURL(`${APP}/void`);
  await waitForSunPhase(page, "formed");
  await expect(page.getByRole("dialog", { name: "Create account" }).getByLabel("Email")).toHaveValue(invite.email);
  await expect(page.getByRole("navigation", { name: "Sections" })).toBeVisible();
});

for (const [device, viewport, beside] of [
  ["phone", { width: 390, height: 844 }, false],
  // An iPhone SE's.
  ["phone on its side", { width: 667, height: 375 }, true],
  ["touch tablet", { width: 768, height: 1024 }, false],
] as const) {
  test.describe(`on a ${device}`, () => {
    test.use({ viewport, isMobile: true, hasTouch: true });

    test(`the cards sit ${beside ? "beside the black hole, centred on it," : "under the black hole,"} as wide as the column, with no bottom bar, resume tabs or back button, and the card and wordmark work`, async ({
      page,
    }) => {
      const member = await newMember();
      await openVoid(page);
      await markDocument(page);
      await signIn(page, member);
      await expectLanding(page, member, "Member");

      const heading = appsHeading(page);
      const sandbox = card(page, "Sandbox");
      const [headingBox, cardBox] = [await heading.boundingBox(), await sandbox.boundingBox()];
      expect(cardBox?.height ?? 0, "a 44px+ target").toBeGreaterThanOrEqual(44);
      expect([cardBox?.x, cardBox?.width], "as wide as the column").toEqual([headingBox?.x, headingBox?.width]);
      expect(cardBox?.y ?? 0, "under the heading").toBeGreaterThan(await bottomOf(heading));
      expect(await bottomOf(sandbox), "on screen").toBeLessThanOrEqual(viewport.height);
      const hole = await readSun(page);
      if (beside) {
        expect(cardBox?.x ?? 0, "right of the black hole").toBeGreaterThan(hole.x + hole.r);
        const right = (cardBox?.x ?? 0) + (cardBox?.width ?? 0);
        expect(viewport.width - right, "no room kept for a back button").toBeLessThan(56);
        const middle = ((headingBox?.y ?? 0) + (await bottomOf(sandbox))) / 2;
        expect(Math.abs(middle - hole.y), "the heading and the card centred on the black hole").toBeLessThanOrEqual(1);
      } else {
        expect(viewport.height - (await bottomOf(sandbox)), "no room kept for a bottom bar").toBeLessThan(56);
        expect(cardBox?.y ?? 0, "under the black hole").toBeGreaterThan(hole.y + hole.r);
      }
      await expectCardText(sandbox, "Sandbox", SANDBOX_LINE);
      await page.emulateMedia({ forcedColors: "active" });
      expect(await outlinesOffScreen(cards(page).getByRole("link")), "forced-colors outlines off the screen").toEqual([]);
      await expectOutlineOnFocus(wordmark(page));
      await page.emulateMedia({ forcedColors: null });

      await wordmark(page).tap();
      await page.waitForTimeout(1_000);
      await expectLanding(page, member, "Member");
      expect(await sameDocument(page), "the same page").toBe(true);

      await sandbox.tap();
      await expectSandbox(page, member, "Member");
    });

    const inARow = device === "touch tablet";
    test(`two cards ${inARow ? "share a row, half the column each" : "stack, each as wide as the column"}`, async ({
      page,
    }) => {
      const member = await newMember();
      await openVoid(page);
      await signIn(page, member);
      await expectLanding(page, member, "Member");
      await answerMenu(page, TWO_APPS);
      await page.goto(`${APP}/`);
      await expect(cards(page).getByRole("link")).toHaveCount(2);
      const column = await appsHeading(page).boundingBox();
      const [first, second] = [await card(page, "Sandbox").boundingBox(), await card(page, "Notes").boundingBox()];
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
        expect(second?.y ?? 0, "the second under the first").toBeGreaterThan(await bottomOf(card(page, "Sandbox")));
      }
    });
  });
}

for (const [device, viewport, touch] of [
  ["phone on its side", { width: 667, height: 375 }, true],
  // Stacked under the black hole.
  ["desktop zoomed to 400%", { width: 320, height: 256 }, false],
] as const) {
  test.describe(`on a ${device}`, () => {
    test.use({ viewport, isMobile: touch, hasTouch: touch });

    test("four cards, taller than the window, start below the Account button, and by keyboard scroll back up to below it, never under it", async ({
      page,
    }) => {
      const member = await newMember();
      await openVoid(page);
      await signIn(page, member);
      await expectLanding(page, member, "Member");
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
    const member = await newMember();
    await openVoid(page);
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
    await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
    await expect(cards(page)).toHaveCount(0);
    // As after a Tab while it checks, so the panel takes no focus when it shows, which would read its style first.
    await wordmark(page).focus();
    // Each frame from the one the Account button first shows in: how opaque it and the card are drawn.
    await page.evaluate(() => {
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
          frames.push([opacityOf("[data-account-button]"), opacityOf('nav a[href="/sandbox"]')]);
        }
        if (frames.at(-1)?.[1] !== 1) {
          requestAnimationFrame(record);
        }
      };
      Object.assign(window, { __frames: frames });
      requestAnimationFrame(record);
    });
    release();
    await expectLanding(page, member, "Member");
    const frames = await page.evaluate(() => (window as unknown as { __frames: number[][] }).__frames);
    expect(frames[0]?.[1], "the card hidden in the Account button's first frame").toBe(0);
    expect(frames[0]?.[0], "the button fading in too").toBeLessThan(1);
    expect(
      frames.filter(([button, sandbox]) => sandbox > button),
      "no frame with the card more opaque than the Account button",
    ).toEqual([]);
    expect(frames.some(([button, sandbox]) => button > sandbox), "the button ahead of the card").toBe(true);
  });

  test("loaded at / with /api/me answering while the hole still forms, the Account button takes neither focus nor a click until the cards show", async ({
    page,
  }) => {
    test.setTimeout(120_000);
    const member = await newMember();
    await openVoid(page);
    await signIn(page, member);
    await expectLanding(page, member, "Member");

    // Each frame of the next load with the Account button there and the cards not yet shown: whether it took focus or a click.
    await page.addInitScript(() => {
      const early: { focused: boolean; hit: boolean }[] = [];
      Object.assign(window, { __early: early });
      const record = () => {
        const sandbox = document.querySelector('nav a[href="/sandbox"]');
        if (sandbox && !sandbox.closest("[inert]")) {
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
    });
    await page.goto(`${APP}/`);
    await expectLanding(page, member, "Member");
    const early = await page.evaluate(() => (window as unknown as { __early: { focused: boolean; hit: boolean }[] }).__early);
    expect(early.length, "frames with /api/me answered and the hole still forming").toBeGreaterThan(0);
    expect(
      early.filter(({ focused, hit }) => focused || hit),
      "frames where the hidden button took focus or a click",
    ).toEqual([]);
  });
});
