import { expect, type Page } from "@playwright/test";
import { bottomOf, expectOutlineOnFocus, outlinesOffScreen, waitForSunPhase } from "../helpers";
import { APP, newInvite, newMember, SITE } from "./accounts";
import {
  CHECKING,
  documentLoads,
  expectLanding,
  expectSandbox,
  keep,
  markDocument,
  readableText,
  register,
  sameDocument,
  signIn,
  test,
} from "./appHost";

const signInForm = (page: Page) => page.getByRole("dialog", { name: "Sign in" });
const accountPanel = (page: Page) => page.getByRole("dialog", { name: "Account" });
const menu = (page: Page) => page.getByRole("navigation", { name: "Menu" });
const wordmark = (page: Page) => page.getByRole("button", { name: "gahyki" });

async function openVoid(page: Page) {
  await page.goto(`${APP}/void`);
  await waitForSunPhase(page, "formed");
}

test("after the code, the landing takes /void's place in the same page, focused on the account; Enter, Escape and the wordmark keep it, and Sign out brings back /void's form there", async ({
  page,
}) => {
  const member = await newMember();
  const loads = documentLoads(page);
  await openVoid(page);
  await markDocument(page);
  await signIn(page, member);
  await expectLanding(page, member, "Member");
  await expect(menu(page).getByRole("link", { name: "Sandbox" })).toHaveAttribute("href", "/sandbox");

  // Not Sign out, so one Enter too many after the code doesn't sign out.
  await expect(page.locator("[data-account]")).toBeFocused();
  await page.keyboard.press("Enter");
  await page.keyboard.press("Escape");
  await wordmark(page).click();
  // Nothing moves on by itself: the landing stays, at "/".
  await page.waitForTimeout(1_000);
  await expectLanding(page, member, "Member");
  await waitForSunPhase(page, "formed");

  await accountPanel(page).getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(`${APP}/void`);
  await expect(signInForm(page).getByLabel("Email")).toHaveValue(member.email);
  await expect(signInForm(page).getByRole("status")).toHaveText("Signed out.");
  await expect(page.getByRole("navigation", { name: "Sections" })).toBeVisible();
  await expect(menu(page)).toHaveCount(0);
  await expect(page).toHaveTitle("Sign in — Jason Kim");
  expect(await sameDocument(page), "the same page").toBe(true);
  expect(loads, "one page load").toEqual([`${APP}/void`]);

  await page.goto(`${APP}/`);
  await expect(page).toHaveURL(`${APP}/void`);
});

for (const path of ["/", "/void"]) {
  test(`signed in and loaded at ${path}, the page shows neither the form nor the resume's tabs while /api/me answers, then the landing`, async ({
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
    await expect(page.getByRole("navigation", { name: "Sections" })).toHaveCount(0);
    await expect(page.locator("[data-closer]")).toHaveCount(0);
    await expect(page).toHaveURL(`${APP}${path}`);
    if (path === "/") {
      // "/" is the landing's address, which Escape keeps, also while it checks.
      await page.keyboard.press("Escape");
      await expect(signInForm(page), "after Escape").toHaveAttribute("inert", "");
      await expect(page.getByRole("navigation", { name: "Sections" }), "after Escape").toHaveCount(0);
    }

    release();
    await expectLanding(page, member, "Member");
    await expect(accountPanel(page)).not.toHaveAttribute("inert");
    await expect(page.locator("[data-account]")).toBeFocused();
    expect(loads, "one page load").toEqual([`${APP}${path}`]);
    // Past the check's 5 s cap, which the answer called off.
    await page.waitForTimeout(8_000);
    await expectLanding(page, member, "Member");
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
  await expect(menu(page)).toHaveCount(0);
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
  await expect(menu(page)).toHaveCount(0);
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

  await accountPanel(page).getByRole("button", { name: "Sign out" }).click();
  await expect(page).toHaveURL(`${APP}/void`);
  // The entry the landing left ahead is "/", which signed out is /void's sign-in.
  await page.goForward();
  await expect(page).toHaveURL(`${APP}/void`);
  await expect(signInForm(page).getByLabel("Email")).toBeVisible();
  await page.waitForTimeout(1_000);
  await expect(page).toHaveURL(`${APP}/void`);
  expect(await sameDocument(page), "the same page").toBe(true);
});

test("a landing the browser kept checks /api/me again when shown: still signed in, it stays at /; signed out meanwhile, it shows /void's form, hiding the account while it checks", async ({
  page,
}) => {
  const member = await newMember();
  await openVoid(page);
  await signIn(page, member);
  await expectLanding(page, member, "Member");
  await markDocument(page);
  const showAgain = () =>
    page.evaluate(() => window.dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })));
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
  await expect(menu(page)).toHaveCount(0);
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

test("under forced colors, the landing's menu link and wordmark keep a focus outline", async ({ page }) => {
  const member = await newMember();
  await openVoid(page);
  await signIn(page, member);
  await expectLanding(page, member, "Member");
  await page.emulateMedia({ forcedColors: "active" });
  await expectOutlineOnFocus(menu(page).getByRole("link", { name: "Sandbox" }));
  await expectOutlineOnFocus(wordmark(page));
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

test.describe("on a phone", () => {
  test.use({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });

  test("the landing's menu is the bottom bar, with no resume tabs or back button, and its link and wordmark work", async ({ page }) => {
    const member = await newMember();
    await openVoid(page);
    await markDocument(page);
    await signIn(page, member);
    await expectLanding(page, member, "Member");

    const bar = menu(page);
    expect(await bottomOf(bar), "at the bottom").toBeGreaterThanOrEqual(844 - 1);
    const link = bar.getByRole("link", { name: "Sandbox" });
    expect((await link.boundingBox())?.height ?? 0, "a 44px+ target").toBeGreaterThanOrEqual(44);
    const barTop = (await bar.boundingBox())?.y ?? 0;
    await expect
      .poll(() => bottomOf(accountPanel(page).getByRole("button", { name: "Sign out" })), "Sign out above the bar")
      .toBeLessThanOrEqual(barTop);
    await page.emulateMedia({ forcedColors: "active" });
    expect(await outlinesOffScreen(bar.getByRole("link")), "forced-colors outlines off the screen").toEqual([]);
    await expectOutlineOnFocus(wordmark(page));
    await page.emulateMedia({ forcedColors: null });

    await wordmark(page).tap();
    await page.waitForTimeout(1_000);
    await expectLanding(page, member, "Member");
    expect(await sameDocument(page), "the same page").toBe(true);

    await link.tap();
    await expectSandbox(page, member, "Member");
  });
});
